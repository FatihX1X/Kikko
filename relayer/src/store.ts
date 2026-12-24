import type { ActivityItem, Action, ProposalStatus } from "@kikko/sdk";

/*
 * Where the relayer keeps what must outlive a request. Two kinds of backing
 * implement these: files and memory for one long-running process (local
 * development, tests), and Postgres (pg.ts) for the hosted service, where
 * several short-lived copies run at once and must see the same state.
 */

/** Activity history, the vaults the chain follower watches, and treasury membership. */
export interface ActivityRepo {
  /** Newest first. */
  list(address: string, limit: number): Promise<ActivityItem[]>;
  add(address: string, item: ActivityItem): Promise<void>;
  addMany(rows: [address: string, item: ActivityItem][]): Promise<void>;
  addVault(address: string): Promise<void>;
  /** Which of `addresses` are known vaults or treasuries. */
  vaultsAmong(addresses: string[]): Promise<Set<string>>;
  /** Known vaults and treasuries, most recently seen first. */
  vaultList(limit: number): Promise<string[]>;
  /** Marks whether a vault has repeating payments or orders, for the keeper. */
  setPlans(vault: string, hasPlans: boolean): Promise<void>;
  planVaults(): Promise<string[]>;
  setMember(treasury: string, keyHash: string, added: boolean): Promise<void>;
  treasuriesOf(keyHash: string): Promise<string[]>;
  /** Small named values (the chain follower's cursors). */
  getState(key: string): Promise<string | null>;
  setState(key: string, value: string | null): Promise<void>;
  /** Writes anything pending (files only). */
  flush(): void;
}

export interface StoredApproval {
  signer: string;
  signatures: string[];
  at: string;
}

export interface StoredProposal {
  id: string;
  treasury: string;
  action: Action;
  authEntries: string[];
  validUntilLedger: number;
  threshold: number;
  approvals: StoredApproval[];
  status: ProposalStatus;
  hash?: string;
  pending?: boolean;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export type NewProposal = Omit<StoredProposal, "id" | "approvals" | "status" | "createdAt" | "updatedAt">;

/**
 * Treasury proposals waiting for approvals. The store is only a meeting
 * point: the treasury contract checks every approval again when the action
 * runs. Every read returns a copy; changes go back with `save`.
 */
export interface ProposalRepo {
  get(id: string): Promise<StoredProposal | undefined>;
  /** Proposals with at least one approval, newest first. */
  list(treasury: string): Promise<StoredProposal[]>;
  /**
   * Room for one more proposal for `treasury`? Counts those a signer has
   * approved: anyone can start a draft, so drafts never fill it up.
   */
  hasRoom(treasury: string): Promise<boolean>;
  /** Starts a draft; when a treasury has too many, its oldest draft is closed. */
  create(fields: NewProposal): Promise<StoredProposal>;
  /**
   * Adds an approval unless that signer already approved or the proposal is
   * no longer open, and records the treasury's current threshold; returns the
   * proposal as it is afterwards.
   */
  addApproval(id: string, approval: StoredApproval, threshold?: number): Promise<StoredProposal | undefined>;
  /**
   * Marks an open or failed proposal as executing, so only one caller runs
   * it; null when it is not open or failed (or someone else got it first).
   */
  claim(id: string): Promise<StoredProposal | null>;
  /** Writes back a claimed proposal. Approvals are kept as stored. */
  save(p: StoredProposal): Promise<void>;
  /** Expires proposals past their signature window and drops stale drafts. */
  prune(latestLedger: number): Promise<void>;
  flush(): void;
}

/** One x402 payment the relayer settles as facilitator. */
export interface PaymentRecord {
  id: string;
  payer: string;
  payTo: string;
  asset: string;
  amount: string;
  status: "settling" | "settled" | "failed";
  txHash?: string | null;
  error?: string | null;
}

export interface PaymentRepo {
  /**
   * Starts settling `rec`. Returns null when this caller may go ahead, or the
   * record as it stands when the payment is settled, already sent to the
   * network, or being settled right now by another caller. A failed payment
   * may be tried again, and one whose caller stopped before sending it.
   */
  begin(rec: Omit<PaymentRecord, "status">): Promise<PaymentRecord | null>;
  finish(id: string, result: { status: PaymentRecord["status"]; txHash?: string; error?: string }): Promise<void>;
}

/** Coordination between relayer copies. */
export interface Shared {
  readonly kind: "postgres" | "local";
  /** Takes or renews a lease for `seconds`; true while this copy holds it. */
  lease(name: string, seconds: number): Promise<boolean>;
  release(name: string): Promise<void>;
  /** True at most once every `seconds` across all copies, for jobs that run now and then. */
  every(name: string, seconds: number): Promise<boolean>;
  /** Counts one request for `key`; false once it is over `max` in the window. */
  hit(key: string, max: number, windowMs: number): Promise<boolean>;
  /** True when the backing store answers. */
  ping(): Promise<boolean>;
}

export interface Stores {
  activity: ActivityRepo;
  proposals: ProposalRepo;
  payments: PaymentRepo;
  shared: Shared;
  /** Closes connections (Postgres only). */
  close?(): Promise<void>;
}

/** Fixed-window counters in memory, swept every minute. */
export class MemoryLimiter {
  private hits = new Map<string, { count: number; reset: number }>();
  private nextSweep = 0;

  take(key: string, max: number, windowMs: number): boolean {
    const now = Date.now();
    if (now > this.nextSweep) {
      for (const [k, v] of this.hits) if (v.reset <= now) this.hits.delete(k);
      this.nextSweep = now + 60_000;
    }
    const h = this.hits.get(key);
    if (!h || h.reset <= now) {
      this.hits.set(key, { count: 1, reset: now + windowMs });
      return true;
    }
    return ++h.count <= max;
  }
}

/** Leases and counters for a single process: it is always the one running the jobs. */
export class LocalShared implements Shared {
  readonly kind = "local";
  private readonly due = new Map<string, number>();
  private readonly limiter = new MemoryLimiter();

  async lease() {
    return true;
  }

  async release() {}

  async every(name: string, seconds: number) {
    if ((this.due.get(name) ?? 0) > Date.now()) return false;
    this.due.set(name, Date.now() + seconds * 1000);
    return true;
  }

  async hit(key: string, max: number, windowMs: number) {
    return this.limiter.take(key, max, windowMs);
  }

  async ping() {
    return true;
  }
}

/** x402 payments in memory. */
export class MemoryPayments implements PaymentRepo {
  private readonly byId = new Map<string, PaymentRecord & { at: number }>();

  async begin(rec: Omit<PaymentRecord, "status">): Promise<PaymentRecord | null> {
    const old = this.byId.get(rec.id);
    // A payment already sent (it has a hash) is looked up, never started again.
    if (old && (old.status === "settled" || (old.status === "settling" && (old.txHash || Date.now() - old.at < 180_000)))) {
      return { ...old };
    }
    this.byId.set(rec.id, { ...rec, status: "settling", at: Date.now() });
    if (this.byId.size > 10_000) this.byId.delete(this.byId.keys().next().value!);
    return null;
  }

  async finish(id: string, result: { status: PaymentRecord["status"]; txHash?: string; error?: string }) {
    const rec = this.byId.get(id);
    if (rec) Object.assign(rec, { status: result.status, txHash: result.txHash ?? null, error: result.error ?? null, at: Date.now() });
  }
}
