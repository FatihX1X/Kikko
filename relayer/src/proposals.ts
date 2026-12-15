import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Action, Proposal, ProposalStatus } from "@kikko/sdk";

/** About 7 days of ledgers: how long signers have to approve a proposal. */
export const PROPOSAL_LEDGERS = 120_960;
/** Open proposals with at least one approval, per treasury. */
export const MAX_OPEN_PER_TREASURY = 20;
/** Proposals nobody has approved yet, per treasury; they are dropped after a while. */
export const MAX_DRAFTS_PER_TREASURY = 20;
const DRAFT_LIFETIME_MS = 30 * 60_000;
const MAX_PROPOSALS = 5_000;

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

/** What the API shows: approvals without their signatures. */
export function publicProposal(p: StoredProposal): Proposal {
  return { ...p, approvals: p.approvals.map(({ signer, at }) => ({ signer, at })) };
}

/**
 * Treasury proposals waiting for approvals, kept in a JSON file. The store is
 * only a meeting point: the treasury contract checks every approval again
 * when the action runs.
 */
export class ProposalStore {
  private byId = new Map<string, StoredProposal>();
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(private readonly file: string | null) {
    if (file && existsSync(file)) {
      try {
        const list = JSON.parse(readFileSync(file, "utf8")) as StoredProposal[];
        for (const p of list) {
          // A run cut short by a restart may or may not have landed.
          if (p.status === "executing") {
            p.status = "failed";
            p.error = "The relayer restarted while running this; check the treasury's activity before retrying";
          }
          this.byId.set(p.id, p);
        }
      } catch (e) {
        console.error(`[proposals] ignoring unreadable ${file}: ${(e as Error).message}`);
      }
    }
  }

  get(id: string): StoredProposal | undefined {
    return this.byId.get(id);
  }

  /** Newest first. */
  list(treasury: string): StoredProposal[] {
    return [...this.byId.values()]
      .filter((p) => p.treasury === treasury && p.approvals.length > 0)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Room for one more proposal for `treasury`? */
  hasRoom(treasury: string): boolean {
    let open = 0;
    let drafts = 0;
    for (const p of this.byId.values()) {
      if (p.treasury !== treasury || p.status !== "open") continue;
      if (p.approvals.length) open++;
      else drafts++;
    }
    return open < MAX_OPEN_PER_TREASURY && drafts < MAX_DRAFTS_PER_TREASURY;
  }

  create(fields: Omit<StoredProposal, "id" | "approvals" | "status" | "createdAt" | "updatedAt">): StoredProposal {
    const now = new Date().toISOString();
    const p: StoredProposal = {
      ...fields,
      id: randomBytes(12).toString("hex"),
      approvals: [],
      status: "open",
      createdAt: now,
      updatedAt: now,
    };
    this.byId.set(p.id, p);
    this.trim();
    this.touch(p);
    return p;
  }

  touch(p: StoredProposal) {
    p.updatedAt = new Date().toISOString();
    this.scheduleSave();
  }

  /**
   * Marks proposals past their signature window as expired and drops drafts
   * nobody approved.
   */
  prune(latestLedger: number) {
    const now = Date.now();
    let changed = false;
    for (const p of this.byId.values()) {
      if ((p.status === "open" || p.status === "failed") && p.validUntilLedger <= latestLedger) {
        p.status = "expired";
        p.updatedAt = new Date().toISOString();
        changed = true;
      } else if (p.status === "open" && p.approvals.length === 0 && now - Date.parse(p.createdAt) > DRAFT_LIFETIME_MS) {
        this.byId.delete(p.id);
        changed = true;
      }
    }
    if (changed) this.scheduleSave();
  }

  /** Keeps the store bounded: drops the oldest finished proposals first. */
  private trim() {
    if (this.byId.size <= MAX_PROPOSALS) return;
    const finished = [...this.byId.values()]
      .filter((p) => p.status !== "open" && p.status !== "executing")
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    for (const p of finished) {
      if (this.byId.size <= MAX_PROPOSALS) break;
      this.byId.delete(p.id);
    }
  }

  private scheduleSave() {
    if (!this.file || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveNow();
    }, 300);
  }

  saveNow() {
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(`${this.file}.tmp`, JSON.stringify([...this.byId.values()]));
      renameSync(`${this.file}.tmp`, this.file);
    } catch (e) {
      console.error(`[proposals] could not save: ${(e as Error).message}`);
    }
  }
}
