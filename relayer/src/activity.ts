import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { scValToNative, xdr } from "@stellar/stellar-sdk";
import type { ActivityItem, TokenSymbol } from "@kikko/sdk";
import { Chain, sleep } from "./stellar.js";

const MAX_ITEMS_PER_ADDRESS = 100;
const MAX_ADDRESSES = 20_000;
const MAX_TREASURIES_PER_KEY = 50;
const POLL_MS = 6_000;
const PAGE = 500;

function caughtUp(res: { events: unknown[]; cursor: string; latestLedger: number }) {
  const cursorLedger = Number(BigInt(res.cursor.split("-")[0]) >> 32n);
  return res.events.length < PAGE && cursorLedger >= res.latestLedger - 1;
}

interface Persisted {
  /** The factory this history belongs to; a new deployment starts fresh. */
  factory: string;
  cursor: string | null;
  /** Where the token transfer follower is; it starts at the ledger it first ran. */
  transferCursor?: string | null;
  /** Kikko vaults and treasuries whose incoming and outgoing transfers are recorded. */
  vaults?: string[];
  /** Hex key hash -> treasuries that key is a signer of. */
  members?: Record<string, string[]>;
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

  get transferCursor() {
    return this.data.transferCursor ?? null;
  }

  set transferCursor(c: string | null) {
    this.data.transferCursor = c;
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

export function activityId(hash: string, kind: ActivityItem["kind"], token: string | null) {
  return `${hash}:${kind}:${token ?? ""}`;
}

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
 * vaults, migrations) from the start of the RPC's retention window, and every
 * XLM/USDC transfer that touches a known vault from the moment it first ran.
 */
export class FactoryFollower {
  private stopped = false;
  oldestLedger = 0;

  constructor(
    private readonly chain: Chain,
    private readonly store: ActivityStore,
    private readonly factory: string,
    private readonly tokens: Record<TokenSymbol, string>,
  ) {}

  stop() {
    this.stopped = true;
  }

  async run() {
    while (!this.stopped) {
      let factoryDone = true;
      let transfersDone = true;
      try {
        factoryDone = await this.pollFactory();
      } catch (e) {
        this.recover(e, "cursor");
      }
      try {
        transfersDone = await this.pollTransfers();
      } catch (e) {
        this.recover(e, "transferCursor");
      }
      await sleep(factoryDone && transfersDone ? POLL_MS : 500);
    }
  }

  private recover(e: unknown, which: "cursor" | "transferCursor") {
    const msg = (e as Error)?.message ?? String(e);
    console.error(`[activity] ${msg}`);
    // A cursor older than the RPC's retention window cannot be resumed.
    if (this.store[which] && /cursor|startLedger must be|out of range/i.test(msg)) this.store[which] = null;
  }

  /** One page of factory events. Returns true once it has reached the latest ledger. */
  async pollFactory(): Promise<boolean> {
    const filters = [{ type: "contract" as const, contractIds: [this.factory] }];
    let res;
    if (this.store.cursor) {
      res = await this.chain.server.getEvents({ cursor: this.store.cursor, filters, limit: PAGE });
    } else {
      const health = await this.chain.server.getHealth();
      res = await this.chain.server.getEvents({ startLedger: health.oldestLedger, filters, limit: PAGE });
    }
    this.oldestLedger = res.oldestLedger;
    this.each(res.events, (e) => this.recordFactory(e));
    this.store.cursor = res.cursor;
    return caughtUp(res);
  }

  /** One page of XLM/USDC transfer events. */
  async pollTransfers(): Promise<boolean> {
    const topic = xdr.ScVal.scvSymbol("transfer").toXdr("base64");
    const filters = [
      { type: "contract" as const, contractIds: Object.values(this.tokens), topics: [[topic, "*", "*", "**"]] },
    ];
    let res;
    if (this.store.transferCursor) {
      res = await this.chain.server.getEvents({ cursor: this.store.transferCursor, filters, limit: PAGE });
    } else {
      const latest = await this.chain.server.getLatestLedger();
      res = await this.chain.server.getEvents({ startLedger: latest.sequence, filters, limit: PAGE });
    }
    this.each(res.events, (e) => this.recordTransfer(e));
    this.store.transferCursor = res.cursor;
    return caughtUp(res);
  }

  private each(events: ChainEvent[], fn: (e: ChainEvent) => void) {
    for (const e of events) {
      try {
        fn(e);
      } catch (err) {
        // One odd event must not stall the follower.
        console.error(`[activity] skipped event ${e.id}: ${(err as Error).message}`);
      }
    }
  }

  private recordTransfer(e: ChainEvent) {
    const token = this.symbolOf(String(e.contractId));
    if (!token || e.topic.length < 3) return;
    const from = String(scValToNative(e.topic[1]));
    const to = String(scValToNative(e.topic[2]));
    if (!this.store.isVault(from) && !this.store.isVault(to)) return;
    // The amount is an i128, or a map with an `amount` field for muxed destinations.
    const raw = scValToNative(e.value) as bigint | { amount: bigint };
    const amount = BigInt(typeof raw === "object" && raw !== null && "amount" in raw ? raw.amount : raw);
    if (amount <= 0n) return;
    const base = { hash: e.txHash, ledger: e.ledger, time: new Date(e.ledgerClosedAt).toISOString(), token, amount: amount.toString() };
    if (this.store.isVault(to)) {
      this.store.add(to, { ...base, id: activityId(e.txHash, "in", token), kind: "in", counterparty: from });
    }
    if (this.store.isVault(from)) {
      this.store.add(from, { ...base, id: activityId(e.txHash, "out", token), kind: "out", counterparty: to });
    }
  }

  private symbolOf(contract: string): TokenSymbol | null {
    const hit = (Object.entries(this.tokens) as [TokenSymbol, string][]).find(([, id]) => id === contract);
    return hit ? hit[0] : null;
  }

  private recordFactory(e: ChainEvent) {
    const name = String(scValToNative(e.topic[0]));
    const base = { hash: e.txHash, ledger: e.ledger, time: new Date(e.ledgerClosedAt).toISOString() };
    if (name === "account_created") {
      const account = String(scValToNative(e.topic[1]));
      this.store.addVault(account);
      this.store.add(account, {
        ...base,
        id: activityId(e.txHash, "created", null),
        kind: "created",
        token: null,
        amount: null,
        counterparty: null,
      });
    } else if (name === "treasury_created") {
      const treasury = String(scValToNative(e.topic[1]));
      const data = scValToNative(e.value) as { signers: Uint8Array[] };
      this.store.addVault(treasury);
      for (const signer of data.signers ?? []) this.store.setMember(treasury, hex(signer), true);
      this.store.add(treasury, {
        ...base,
        id: activityId(e.txHash, "created", null),
        kind: "created",
        token: null,
        amount: null,
        counterparty: null,
      });
    } else if (name === "treasury_member") {
      const treasury = String(scValToNative(e.topic[1]));
      const signer = hex(scValToNative(e.topic[2]) as Uint8Array);
      const data = scValToNative(e.value) as { added: boolean };
      this.store.setMember(treasury, signer, data.added === true);
      this.store.add(treasury, {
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
      data.tokens.forEach((tokenId, i) => {
        const amount = BigInt(data.amounts[i]);
        if (amount <= 0n) return;
        const token = this.symbolOf(String(tokenId));
        // migrate() accepts any token contract; only real XLM/USDC moves are history.
        if (!token) return;
        this.store.add(to, {
          ...base,
          id: activityId(e.txHash, "in", token),
          kind: "in",
          token,
          amount: amount.toString(),
          counterparty: from,
        });
        this.store.add(from, {
          ...base,
          id: activityId(e.txHash, "out", token),
          kind: "out",
          token,
          amount: amount.toString(),
          counterparty: to,
        });
      });
    }
  }
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}
