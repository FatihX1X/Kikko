import { randomUUID } from "node:crypto";
import type { ActivityItem } from "@kikko/sdk";
import { FACTORY_CURSOR } from "./activity.js";
import type { Db } from "./db.js";
import { MAX_DRAFTS_PER_TREASURY, MAX_OPEN_PER_TREASURY, newProposalId, STALE_RUN_ERROR, STALE_RUN_MS } from "./proposals.js";
import {
  MemoryLimiter,
  type ActivityRepo,
  type NewProposal,
  type PaymentRecord,
  type PaymentRepo,
  type ProposalRepo,
  type Shared,
  type StoredApproval,
  type StoredProposal,
  type Stores,
} from "./store.js";

/*
 * The stores on Postgres (see db/schema.sql). Every write is one statement,
 * so two relayer copies acting on the same row at once cannot lose an update.
 */

const MAX_TREASURIES_PER_KEY = 50;
const json = (v: unknown) => JSON.stringify(v);

export class PgActivity implements ActivityRepo {
  /** Vaults this copy already wrote, so repeated views do not write again. */
  private readonly known = new Set<string>();

  constructor(
    private readonly db: Db,
    private readonly factory: string,
  ) {}

  async list(address: string, limit: number) {
    const n = Math.max(1, Math.min(Number.isFinite(limit) ? limit : 25, 100));
    const rows = await this.db.query<{ item: ActivityItem }>(
      "select item from kikko.activity where address = $1 order by ledger desc, at desc limit $2",
      [address, n],
    );
    return rows.map((r) => r.item);
  }

  add(address: string, item: ActivityItem) {
    return this.addMany([[address, item]]);
  }

  async addMany(rows: [string, ActivityItem][]) {
    if (!rows.length) return;
    const payload = rows.map(([address, item]) => ({ address, id: item.id, ledger: item.ledger, at: item.time, item }));
    await this.db.query("select kikko.add_activity($1::text::jsonb)", [json(payload)]);
  }

  async addVault(address: string) {
    if (this.known.has(address)) return;
    await this.db.query("insert into kikko.vaults (address) values ($1) on conflict (address) do nothing", [address]);
    this.known.add(address);
  }

  async vaultsAmong(addresses: string[]) {
    if (!addresses.length) return new Set<string>();
    const rows = await this.db.query<{ address: string }>(
      "select address from kikko.vaults where address in (select jsonb_array_elements_text($1::text::jsonb))",
      [json(addresses)],
    );
    return new Set(rows.map((r) => r.address));
  }

  async vaultList(limit: number) {
    const rows = await this.db.query<{ address: string }>(
      "select address from kikko.vaults order by added_at desc limit $1",
      [limit],
    );
    return rows.map((r) => r.address);
  }

  async setPlans(vault: string, hasPlans: boolean) {
    await this.db.query(
      `insert into kikko.vaults (address, has_plans) values ($1, $2)
       on conflict (address) do update set has_plans = excluded.has_plans
       where kikko.vaults.has_plans is distinct from excluded.has_plans`,
      [vault, hasPlans],
    );
  }

  async planVaults() {
    const rows = await this.db.query<{ address: string }>("select address from kikko.vaults where has_plans");
    return rows.map((r) => r.address);
  }

  async setMember(treasury: string, keyHash: string, added: boolean) {
    if (!added) {
      await this.db.query("delete from kikko.treasury_members where key_hash = $1 and treasury = $2", [keyHash, treasury]);
      return;
    }
    await this.db.query(
      `insert into kikko.treasury_members (key_hash, treasury) values ($1, $2)
       on conflict (key_hash, treasury) do update set joined_at = now()`,
      [keyHash, treasury],
    );
    await this.db.query(
      `delete from kikko.treasury_members where key_hash = $1 and treasury in (
         select treasury from kikko.treasury_members where key_hash = $1 order by joined_at desc offset $2)`,
      [keyHash, MAX_TREASURIES_PER_KEY],
    );
  }

  async treasuriesOf(keyHash: string) {
    const rows = await this.db.query<{ treasury: string }>(
      "select treasury from kikko.treasury_members where key_hash = $1 order by joined_at desc limit $2",
      [keyHash, MAX_TREASURIES_PER_KEY],
    );
    return rows.map((r) => r.treasury);
  }

  /** The factory cursor belongs to one factory: a new deployment starts over. */
  private key(key: string) {
    return key === FACTORY_CURSOR ? `${key}:${this.factory}` : key;
  }

  async getState(key: string) {
    const rows = await this.db.query<{ value: string }>("select value #>> '{}' as value from kikko.state where key = $1", [
      this.key(key),
    ]);
    return rows[0]?.value ?? null;
  }

  async setState(key: string, value: string | null) {
    if (value === null) {
      await this.db.query("delete from kikko.state where key = $1", [this.key(key)]);
      return;
    }
    await this.db.query(
      `insert into kikko.state (key, value) values ($1, to_jsonb($2::text))
       on conflict (key) do update set value = excluded.value, updated_at = now()`,
      [this.key(key), value],
    );
  }

  flush() {}
}

/** A run still marked executing after the process stopped is shown as failed. */
function settled(p: StoredProposal): StoredProposal {
  if (p.status === "executing" && Date.now() - Date.parse(p.updatedAt) > STALE_RUN_MS) {
    return { ...p, status: "failed", error: STALE_RUN_ERROR };
  }
  return p;
}

export class PgProposals implements ProposalRepo {
  constructor(private readonly db: Db) {}

  async get(id: string) {
    if (typeof id !== "string" || !/^[0-9a-f]{24}$/.test(id)) return undefined;
    const rows = await this.db.query<{ data: StoredProposal }>("select data from kikko.proposals where id = $1", [id]);
    return rows[0] ? settled(rows[0].data) : undefined;
  }

  async list(treasury: string) {
    const rows = await this.db.query<{ data: StoredProposal }>(
      "select data from kikko.proposals where treasury = $1 and approvals > 0 order by created_at desc limit 200",
      [treasury],
    );
    return rows.map((r) => settled(r.data));
  }

  async hasRoom(treasury: string) {
    const [row] = await this.db.query<{ open: number }>(
      "select count(*)::int as open from kikko.proposals where treasury = $1 and status = 'open' and approvals > 0",
      [treasury],
    );
    return (row?.open ?? 0) < MAX_OPEN_PER_TREASURY;
  }

  async create(fields: NewProposal) {
    const now = new Date().toISOString();
    const p: StoredProposal = { ...fields, id: newProposalId(), approvals: [], status: "open", createdAt: now, updatedAt: now };
    await this.db.query(
      `insert into kikko.proposals (id, treasury, status, approvals, valid_until_ledger, created_at, updated_at, data)
       values ($1, $2, 'open', 0, $3, $4::timestamptz, $4::timestamptz, $5::text::jsonb)`,
      [p.id, p.treasury, p.validUntilLedger, now, json(p)],
    );
    // Too many drafts: the oldest are closed, and kept.
    await this.db.query(
      `update kikko.proposals
       set status = 'expired', updated_at = now(), data = data || jsonb_build_object('status', 'expired', 'updatedAt', $2::text)
       where status = 'open' and approvals = 0 and id in (
         select id from kikko.proposals where treasury = $1 and status = 'open' and approvals = 0
         order by (id = $4) desc, created_at desc offset $3)`,
      [p.treasury, now, MAX_DRAFTS_PER_TREASURY, p.id],
    );
    return p;
  }

  async addApproval(id: string, approval: StoredApproval, threshold?: number) {
    const now = new Date().toISOString();
    const rows = await this.db.query<{ data: StoredProposal }>(
      `update kikko.proposals
       set data = jsonb_set(data, '{approvals}', coalesce(data->'approvals', '[]'::jsonb) || jsonb_build_array($2::text::jsonb))
                  || jsonb_build_object('updatedAt', $3::text)
                  || case when $5::int is null then '{}'::jsonb else jsonb_build_object('threshold', $5::int) end,
           approvals = approvals + 1,
           updated_at = now()
       where id = $1 and status in ('open', 'failed')
         and not exists (select 1 from jsonb_array_elements(data->'approvals') a where a->>'signer' = $4)
       returning data`,
      [id, json(approval), now, approval.signer, threshold ?? null],
    );
    return rows[0] ? settled(rows[0].data) : this.get(id);
  }

  async claim(id: string) {
    const now = new Date().toISOString();
    const rows = await this.db.query<{ data: StoredProposal }>(
      `update kikko.proposals
       set status = 'executing', updated_at = now(),
           data = data || jsonb_build_object('status', 'executing', 'updatedAt', $2::text)
       where id = $1 and (status in ('open', 'failed')
         or (status = 'executing' and updated_at < now() - make_interval(secs => $3::int)))
       returning data`,
      [id, now, STALE_RUN_MS / 1000],
    );
    return rows[0]?.data ?? null;
  }

  async save(p: StoredProposal) {
    // Approvals only ever change through addApproval; keep the stored ones.
    const data = { ...p, updatedAt: new Date().toISOString() };
    await this.db.query(
      `update kikko.proposals
       set status = $2, valid_until_ledger = $3, updated_at = now(),
           data = $4::text::jsonb || jsonb_build_object('approvals', coalesce(data->'approvals', '[]'::jsonb))
       where id = $1`,
      [p.id, p.status, p.validUntilLedger, json(data)],
    );
  }

  async prune(latestLedger: number) {
    const now = new Date().toISOString();
    await this.db.query(
      `update kikko.proposals
       set status = 'expired', updated_at = now(), data = data || jsonb_build_object('status', 'expired', 'updatedAt', $2::text)
       where status in ('open', 'failed') and valid_until_ledger <= $1`,
      [latestLedger, now],
    );
    // A draft nobody signed within 30 minutes is closed, and kept.
    await this.db.query(
      `update kikko.proposals
       set status = 'expired', updated_at = now(), data = data || jsonb_build_object('status', 'expired', 'updatedAt', $1::text)
       where status = 'open' and approvals = 0 and created_at < now() - interval '30 minutes'`,
      [now],
    );
    await this.db.query(
      `update kikko.proposals
       set status = 'failed', updated_at = now(),
           data = data || jsonb_build_object('status', 'failed', 'error', $2::text, 'updatedAt', $1::text)
       where status = 'executing' and updated_at < now() - make_interval(secs => $3::int)`,
      [now, STALE_RUN_ERROR, STALE_RUN_MS / 1000],
    );
  }

  flush() {}
}

export class PgPayments implements PaymentRepo {
  constructor(private readonly db: Db) {}

  async begin(rec: Omit<PaymentRecord, "status">): Promise<PaymentRecord | null> {
    const started = await this.db.query(
      `insert into kikko.x402_payments as p (id, payer, pay_to, asset, amount, status)
       values ($1, $2, $3, $4, $5, 'settling')
       on conflict (id) do update set status = 'settling', error = null, updated_at = now()
       where p.status = 'failed'
          or (p.status = 'settling' and p.tx_hash is null and p.updated_at < now() - interval '3 minutes')
       returning id`,
      [rec.id, rec.payer, rec.payTo, rec.asset, rec.amount],
    );
    if (started.length) return null;
    const [row] = await this.db.query<{
      id: string;
      payer: string;
      pay_to: string;
      asset: string;
      amount: string;
      status: PaymentRecord["status"];
      tx_hash: string | null;
      error: string | null;
    }>("select id, payer, pay_to, asset, amount, status, tx_hash, error from kikko.x402_payments where id = $1", [rec.id]);
    if (!row) return null;
    return {
      id: row.id,
      payer: row.payer,
      payTo: row.pay_to,
      asset: row.asset,
      amount: row.amount,
      status: row.status,
      txHash: row.tx_hash,
      error: row.error,
    };
  }

  async finish(id: string, result: { status: PaymentRecord["status"]; txHash?: string; error?: string }) {
    await this.db.query(
      "update kikko.x402_payments set status = $2, tx_hash = $3, error = $4, updated_at = now() where id = $1",
      [id, result.status, result.txHash ?? null, result.error?.slice(0, 500) ?? null],
    );
  }
}

/**
 * Leases and request counters in Postgres, shared by every relayer copy. If
 * the database cannot be reached, request counting falls back to this copy's
 * memory so the API keeps answering.
 */
export class PgShared implements Shared {
  readonly kind = "postgres";
  private readonly holder = randomUUID();
  private readonly fallback = new MemoryLimiter();

  constructor(private readonly db: Db) {}

  async lease(name: string, seconds: number) {
    const [row] = await this.db.query<{ ok: boolean }>("select kikko.take_lease($1, $2, $3) as ok", [name, this.holder, seconds]);
    return row?.ok === true;
  }

  async release(name: string) {
    await this.db.query("delete from kikko.leases where name = $1 and holder = $2", [name, this.holder]);
  }

  async every(name: string, seconds: number) {
    const [row] = await this.db.query<{ ok: boolean }>("select kikko.take_lease($1, $2, $3) as ok", [name, randomUUID(), seconds]);
    return row?.ok === true;
  }

  async hit(key: string, max: number, windowMs: number) {
    try {
      const [row] = await this.db.query<{ ok: boolean }>("select kikko.hit($1, $2, $3) as ok", [key, max, windowMs]);
      return row?.ok !== false;
    } catch (e) {
      console.error(`[db] request counter unavailable: ${(e as Error).message}`);
      return this.fallback.take(key, max, windowMs);
    }
  }

  async ping() {
    try {
      await this.db.query("select 1");
      return true;
    } catch {
      return false;
    }
  }
}

/** All the stores on one database. */
export function pgStores(db: Db, factory: string): Stores {
  return {
    activity: new PgActivity(db, factory),
    proposals: new PgProposals(db),
    payments: new PgPayments(db),
    shared: new PgShared(db),
    close: () => db.end(),
  };
}
