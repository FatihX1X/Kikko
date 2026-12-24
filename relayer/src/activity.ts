import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import type { ActivityItem, TokenSymbol } from "@kikko/sdk";
import { Chain, sleep } from "./stellar.js";
import type { ActivityRepo, Shared } from "./store.js";

const MAX_ITEMS_PER_ADDRESS = 100;
const MAX_ADDRESSES = 20_000;
const MAX_TREASURIES_PER_KEY = 50;
const POLL_MS = 6_000;
const PAGE = 500;
/** A vault's transfers are looked up at most this often. */
const SYNC_EVERY_MS = 4_000;
/** Event pages per lookup; what is left waits for the next one. */
const SYNC_PAGES = 3;
/** How far back a vault's first lookup goes: about a day and a half, which those pages cover. */
const FIRST_LOOK_LEDGERS = 28_000;
/** A lookup that found nothing saves its place only after this many ledgers. */
const SAVE_EVERY_LEDGERS = 500;

const cursorLedger = (cursor: string) => Number(BigInt(cursor.split("-")[0]) >> 32n);

function caughtUp(res: { events: unknown[]; cursor: string; latestLedger: number }) {
  return res.events.length < PAGE && cursorLedger(res.cursor) >= res.latestLedger - 1;
}

interface Persisted {
  /** The factory this history belongs to; a new deployment starts fresh. */
  factory: string;
  cursor: string | null;
  /** Kikko vaults and treasuries whose incoming and outgoing transfers are recorded. */
  vaults?: string[];
  /** Hex key hash -> treasuries that key is a signer of. */
  members?: Record<string, string[]>;
  /** Vaults with repeating payments or orders. */
  planVaults?: string[];
  /** Other small named values. */
  state?: Record<string, string>;
  byAddress: Record<string, ActivityItem[]>;
}

/**
 * Activity per address. The relayer records what it submits itself
 * (transfers, rotations, deployments) and follows the factory's events for
 * what users submit with their own wallets (migrations, deployments). Kept in
 * a JSON file so a restart does not lose history.
 */
export class ActivityStore {
  private data: Persisted;
  private saveTimer: NodeJS.Timeout | null = null;
  private vaultSet = new Set<string>();

  constructor(
    private readonly file: string | null,
    factory: string,
  ) {
    this.data = { factory, cursor: null, byAddress: {} };
    if (file && existsSync(file)) {
      try {
        const loaded = JSON.parse(readFileSync(file, "utf8")) as Persisted;
        if (loaded.factory === factory) this.data = loaded;
        this.vaultSet = new Set(this.data.vaults ?? []);
      } catch (e) {
        console.error(`[activity] ignoring unreadable ${file}: ${(e as Error).message}`);
      }
    }
  }

  get cursor() {
    return this.data.cursor;
  }

  set cursor(c: string | null) {
    this.data.cursor = c;
    this.scheduleSave();
  }

  /** Every known vault and treasury. */
  vaultList(): string[] {
    return [...this.vaultSet];
  }

  isVault(address: string) {
    return this.vaultSet.has(address);
  }

  addVault(address: string) {
    if (this.vaultSet.has(address)) return;
    this.vaultSet.add(address);
    this.data.vaults = [...this.vaultSet];
    this.scheduleSave();
  }

  add(address: string, item: ActivityItem) {
    if (!this.data.byAddress[address] && Object.keys(this.data.byAddress).length >= MAX_ADDRESSES) {
      this.evictOldest();
    }
    const list = (this.data.byAddress[address] ??= []);
    if (list.some((i) => i.id === item.id)) return;
    list.push(item);
    list.sort((a, b) => b.ledger - a.ledger || b.time.localeCompare(a.time));
    if (list.length > MAX_ITEMS_PER_ADDRESS) list.length = MAX_ITEMS_PER_ADDRESS;
    this.scheduleSave();
  }

  /** Drops the address whose latest activity is oldest. */
  private evictOldest() {
    let oldest: string | null = null;
    let oldestLedger = Infinity;
    for (const [addr, items] of Object.entries(this.data.byAddress)) {
      const latest = items[0]?.ledger ?? 0;
      if (latest < oldestLedger) {
        oldestLedger = latest;
        oldest = addr;
      }
    }
    if (oldest) delete this.data.byAddress[oldest];
  }

  /** Records that `keyHash` joined or left `treasury`. */
  setMember(treasury: string, keyHash: string, added: boolean) {
    const members = (this.data.members ??= {});
    const list = members[keyHash] ?? [];
    const next = list.filter((t) => t !== treasury);
    if (added) next.unshift(treasury);
    if (next.length > MAX_TREASURIES_PER_KEY) next.length = MAX_TREASURIES_PER_KEY;
    if (next.length) members[keyHash] = next;
    else delete members[keyHash];
    this.scheduleSave();
  }

  treasuriesOf(keyHash: string): string[] {
    return [...(this.data.members?.[keyHash] ?? [])];
  }

  setPlans(vault: string, hasPlans: boolean) {
    const set = new Set(this.data.planVaults ?? []);
    if (hasPlans === set.has(vault)) return;
    if (hasPlans) set.add(vault);
    else set.delete(vault);
    this.data.planVaults = [...set];
    this.scheduleSave();
  }

  planVaults(): string[] {
    return [...(this.data.planVaults ?? [])];
  }

  getState(key: string): string | null {
    return this.data.state?.[key] ?? null;
  }

  setState(key: string, value: string | null) {
    const state = (this.data.state ??= {});
    if (value === null) delete state[key];
    else state[key] = value;
    this.scheduleSave();
  }

  list(address: string, limit: number): ActivityItem[] {
    return (this.data.byAddress[address] ?? []).slice(0, Math.max(1, Math.min(limit, MAX_ITEMS_PER_ADDRESS)));
  }

  private scheduleSave() {
    if (!this.file || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveNow();
    }, 500);
  }

  saveNow() {
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      // Write then rename, so a crash never leaves a half-written file.
      writeFileSync(`${this.file}.tmp`, JSON.stringify(this.data));
      renameSync(`${this.file}.tmp`, this.file);
    } catch (e) {
      console.error(`[activity] could not save: ${(e as Error).message}`);
    }
  }
}

/** The file store behind the ActivityRepo interface, for one long-running process. */
export class FileActivity implements ActivityRepo {
  constructor(readonly store: ActivityStore) {}

  async list(address: string, limit: number) {
    return this.store.list(address, limit);
  }

  async add(address: string, item: ActivityItem) {
    this.store.add(address, item);
  }

  async addMany(rows: [string, ActivityItem][]) {
    for (const [address, item] of rows) this.store.add(address, item);
  }

  async addVault(address: string) {
    this.store.addVault(address);
  }

  async vaultsAmong(addresses: string[]) {
    return new Set(addresses.filter((a) => this.store.isVault(a)));
  }

  async vaultList(limit: number) {
    return this.store.vaultList().slice(-limit).reverse();
  }

  async setPlans(vault: string, hasPlans: boolean) {
    this.store.setPlans(vault, hasPlans);
  }

  async planVaults() {
    return this.store.planVaults();
  }

  async setMember(treasury: string, keyHash: string, added: boolean) {
    this.store.setMember(treasury, keyHash, added);
  }

  async treasuriesOf(keyHash: string) {
    return this.store.treasuriesOf(keyHash);
  }

  async getState(key: string) {
    if (key === FACTORY_CURSOR) return this.store.cursor;
    return this.store.getState(key);
  }

  async setState(key: string, value: string | null) {
    if (key === FACTORY_CURSOR) this.store.cursor = value;
    else this.store.setState(key, value);
  }

  flush() {
    this.store.saveNow();
  }
}

export function activityId(hash: string, kind: ActivityItem["kind"], token: string | null) {
  return `${hash}:${kind}:${token ?? ""}`;
}

/** Where the follower is in the factory's events (per factory: a new deployment starts over). */
export const FACTORY_CURSOR = "follower:factory";
/** Up to where a vault's token transfers have been looked up. */
export const transferCursor = (vault: string) => `transfers:${vault}`;
/** The oldest ledger the RPC still has events for. */
export const OLDEST_LEDGER = "follower:oldest";
/** How long one relayer copy holds the follower before another may take over. */
const FOLLOWER_LEASE_SECONDS = 30;

type ChainEvent = {
  id: string;
  txHash: string;
  ledger: number;
  ledgerClosedAt: string;
  contractId?: { toString(): string };
  topic: xdr.ScVal[];
  value: xdr.ScVal;
};

/**
 * Follows the chain and records Kikko history: the factory's events (new
 * vaults, migrations) from the start of the RPC's retention window. When
 * several relayer copies run, only the one holding the lease polls. A vault's
 * token transfers are looked up when someone asks for its history.
 */
export class FactoryFollower {
  private stopped = false;
  private readonly lookups = new Map<string, { at: number; done: Promise<void> }>();
  oldestLedger = 0;

  constructor(
    private readonly chain: Chain,
    private readonly store: ActivityRepo,
    private readonly shared: Shared,
    private readonly factory: string,
    private readonly tokens: Record<TokenSymbol, string>,
  ) {}

  stop() {
    this.stopped = true;
  }

  async run() {
    while (!this.stopped) {
      let leader = false;
      try {
        leader = await this.shared.lease("follower", FOLLOWER_LEASE_SECONDS);
      } catch (e) {
        console.error(`[activity] lease: ${(e as Error).message}`);
      }
      if (!leader) {
        await sleep(POLL_MS * 2);
        continue;
      }
      let factoryDone = true;
      try {
        factoryDone = await this.pollFactory();
      } catch (e) {
        await this.recover(e, FACTORY_CURSOR);
      }
      await sleep(factoryDone ? POLL_MS : 500);
    }
  }

  private async recover(e: unknown, which: string) {
    const msg = (e as Error)?.message ?? String(e);
    console.error(`[activity] ${msg}`);
    // A cursor older than the RPC's retention window cannot be resumed.
    if (/cursor|startLedger must be|out of range/i.test(msg)) {
      await this.store.setState(which, null).catch(() => undefined);
    }
  }

  /** One page of factory events. Returns true once it has reached the latest ledger. */
  async pollFactory(): Promise<boolean> {
    const filters = [{ type: "contract" as const, contractIds: [this.factory] }];
    const cursor = await this.store.getState(FACTORY_CURSOR);
    let res;
    if (cursor) {
      res = await this.chain.server.getEvents({ cursor, filters, limit: PAGE });
    } else {
      const health = await this.chain.server.getHealth();
      res = await this.chain.server.getEvents({ startLedger: health.oldestLedger, filters, limit: PAGE });
    }
    if (res.oldestLedger !== this.oldestLedger) {
      this.oldestLedger = res.oldestLedger;
      await this.store.setState(OLDEST_LEDGER, String(res.oldestLedger));
    }
    for (const e of res.events as ChainEvent[]) {
      try {
        await this.recordFactory(e);
      } catch (err) {
        // One odd event must not stall the follower.
        console.error(`[activity] skipped event ${e.id}: ${(err as Error).message}`);
      }
    }
    await this.store.setState(FACTORY_CURSOR, res.cursor);
    return caughtUp(res);
  }

  /**
   * Records a known vault's XLM, USDC and EURC transfers since the last
   * lookup. The tokens are everyone's: a hosted copy that sleeps between
   * requests could never keep up with all of their transfers, but one vault's
   * take a single quick question.
   */
  syncTransfers(vault: string): Promise<void> {
    const last = this.lookups.get(vault);
    if (last && Date.now() - last.at < SYNC_EVERY_MS) return last.done;
    const done = this.readTransfers(vault).catch((e) => this.recover(e, transferCursor(vault)));
    if (this.lookups.size > 1_000) this.lookups.clear();
    this.lookups.set(vault, { at: Date.now(), done });
    return done;
  }

  private async readTransfers(vault: string) {
    if (!(await this.store.vaultsAmong([vault])).has(vault)) return;
    const topic = xdr.ScVal.scvSymbol("transfer").toXdr("base64");
    const me = nativeToScVal(vault, { type: "address" }).toXdr("base64");
    const filters = [
      {
        type: "contract" as const,
        contractIds: Object.values(this.tokens),
        topics: [
          [topic, me, "*", "**"],
          [topic, "*", me, "**"],
        ],
      },
    ];
    let cursor = await this.store.getState(transferCursor(vault));
    for (let page = 0; page < SYNC_PAGES; page++) {
      let res;
      if (cursor) {
        res = await this.chain.server.getEvents({ cursor, filters, limit: PAGE });
      } else {
        const { oldestLedger, latestLedger } = await this.chain.server.getHealth();
        const startLedger = Math.max(oldestLedger, latestLedger - FIRST_LOOK_LEDGERS);
        res = await this.chain.server.getEvents({ startLedger, filters, limit: PAGE });
      }
      const rows: [string, ActivityItem][] = [];
      for (const e of res.events as ChainEvent[]) {
        try {
          const t = this.decodeTransfer(e);
          if (!t) continue;
          const base = { hash: e.txHash, ledger: e.ledger, time: new Date(e.ledgerClosedAt).toISOString(), token: t.token, amount: t.amount.toString() };
          if (t.to === vault) rows.push([vault, { ...base, id: activityId(e.txHash, "in", t.token), kind: "in", counterparty: t.from }]);
          if (t.from === vault) rows.push([vault, { ...base, id: activityId(e.txHash, "out", t.token), kind: "out", counterparty: t.to }]);
        } catch (err) {
          console.error(`[activity] skipped event ${e.id}: ${(err as Error).message}`);
        }
      }
      if (rows.length) await this.store.addMany(rows);
      if (rows.length || !cursor || cursorLedger(res.cursor) - cursorLedger(cursor) >= SAVE_EVERY_LEDGERS) {
        await this.store.setState(transferCursor(vault), res.cursor);
      }
      cursor = res.cursor;
      if (caughtUp(res)) return;
    }
  }

  private decodeTransfer(e: ChainEvent) {
    const token = this.symbolOf(String(e.contractId));
    if (!token || e.topic.length < 3) return null;
    const from = String(scValToNative(e.topic[1]));
    const to = String(scValToNative(e.topic[2]));
    // The amount is an i128, or a map with an `amount` field for muxed destinations.
    const raw = scValToNative(e.value) as bigint | { amount: bigint };
    const amount = BigInt(typeof raw === "object" && raw !== null && "amount" in raw ? raw.amount : raw);
    if (amount <= 0n) return null;
    return { token, from, to, amount };
  }

  private symbolOf(contract: string): TokenSymbol | null {
    const hit = (Object.entries(this.tokens) as [TokenSymbol, string][]).find(([, id]) => id === contract);
    return hit ? hit[0] : null;
  }

  private async recordFactory(e: ChainEvent) {
    const name = String(scValToNative(e.topic[0]));
    const base = { hash: e.txHash, ledger: e.ledger, time: new Date(e.ledgerClosedAt).toISOString() };
    const created = { ...base, id: activityId(e.txHash, "created", null), kind: "created" as const, token: null, amount: null, counterparty: null };
    if (name === "account_created") {
      const account = String(scValToNative(e.topic[1]));
      await this.store.addVault(account);
      await this.store.add(account, created);
    } else if (name === "treasury_created") {
      const treasury = String(scValToNative(e.topic[1]));
      const data = scValToNative(e.value) as { signers: Uint8Array[] };
      await this.store.addVault(treasury);
      for (const signer of data.signers ?? []) await this.store.setMember(treasury, hex(signer), true);
      await this.store.add(treasury, created);
    } else if (name === "treasury_member") {
      const treasury = String(scValToNative(e.topic[1]));
      const signer = hex(scValToNative(e.topic[2]) as Uint8Array);
      const data = scValToNative(e.value) as { added: boolean };
      await this.store.setMember(treasury, signer, data.added === true);
      await this.store.add(treasury, {
        ...base,
        id: activityId(e.txHash, "treasury", signer),
        kind: "treasury",
        token: null,
        amount: null,
        counterparty: null,
      });
    } else if (name === "migrated") {
      const from = String(scValToNative(e.topic[1]));
      const to = String(scValToNative(e.topic[2]));
      const data = scValToNative(e.value) as { tokens: string[]; amounts: bigint[] };
      const rows: [string, ActivityItem][] = [];
      data.tokens.forEach((tokenId, i) => {
        const amount = BigInt(data.amounts[i]);
        if (amount <= 0n) return;
        const token = this.symbolOf(String(tokenId));
        // migrate() accepts any token contract; only real XLM/USDC moves are history.
        if (!token) return;
        const leg = { ...base, token, amount: amount.toString() };
        rows.push([to, { ...leg, id: activityId(e.txHash, "in", token), kind: "in", counterparty: from }]);
        rows.push([from, { ...leg, id: activityId(e.txHash, "out", token), kind: "out", counterparty: to }]);
      });
      if (rows.length) await this.store.addMany(rows);
    }
  }
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}
