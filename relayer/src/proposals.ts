import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Proposal } from "@kikko/sdk";
import type { NewProposal, ProposalRepo, StoredApproval, StoredProposal } from "./store.js";

export type { StoredApproval, StoredProposal } from "./store.js";

/** About 7 days of ledgers: how long signers have to approve a proposal. */
export const PROPOSAL_LEDGERS = 120_960;
/** Open proposals with at least one approval, per treasury. */
export const MAX_OPEN_PER_TREASURY = 20;
/** Proposals nobody has approved yet, per treasury: anyone can start one, so past this the oldest is closed. */
export const MAX_DRAFTS_PER_TREASURY = 20;
export const DRAFT_LIFETIME_MS = 30 * 60_000;
export const MAX_PROPOSALS = 5_000;
/** A run that has not finished after this long was cut short (the process stopped). */
export const STALE_RUN_MS = 5 * 60_000;
export const STALE_RUN_ERROR =
  "The relayer stopped while running this; check the treasury's activity before retrying";

/** What the API shows: approvals without their signatures. */
export function publicProposal(p: StoredProposal): Proposal {
  return { ...p, approvals: p.approvals.map(({ signer, at }) => ({ signer, at })) };
}

export function newProposalId() {
  return randomBytes(12).toString("hex");
}

const copy = (p: StoredProposal): StoredProposal => structuredClone(p);

/** Treasury proposals in memory, kept in a JSON file when given one. */
export class ProposalStore implements ProposalRepo {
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
            p.error = STALE_RUN_ERROR;
          }
          this.byId.set(p.id, p);
        }
      } catch (e) {
        console.error(`[proposals] ignoring unreadable ${file}: ${(e as Error).message}`);
      }
    }
  }

  async get(id: string) {
    const p = this.byId.get(id);
    return p ? copy(p) : undefined;
  }

  async list(treasury: string) {
    return [...this.byId.values()]
      .filter((p) => p.treasury === treasury && p.approvals.length > 0)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(copy);
  }

  async hasRoom(treasury: string) {
    let open = 0;
    for (const p of this.byId.values()) {
      if (p.treasury === treasury && p.status === "open" && p.approvals.length > 0) open++;
    }
    return open < MAX_OPEN_PER_TREASURY;
  }

  async create(fields: NewProposal) {
    const now = new Date().toISOString();
    const p: StoredProposal = {
      ...fields,
      id: newProposalId(),
      approvals: [],
      status: "open",
      createdAt: now,
      updatedAt: now,
    };
    // Too many drafts: the oldest are closed (the map keeps the order they came in).
    const drafts = [...this.byId.values()].filter((d) => d.treasury === p.treasury && d.status === "open" && d.approvals.length === 0);
    for (const old of drafts.slice(0, Math.max(0, drafts.length + 1 - MAX_DRAFTS_PER_TREASURY))) {
      old.status = "expired";
      old.updatedAt = now;
    }
    this.byId.set(p.id, p);
    this.trim();
    this.scheduleSave();
    return copy(p);
  }

  async addApproval(id: string, approval: StoredApproval, threshold?: number) {
    const p = this.byId.get(id);
    if (!p) return undefined;
    if ((p.status === "open" || p.status === "failed") && !p.approvals.some((a) => a.signer === approval.signer)) {
      p.approvals.push(approval);
      if (threshold !== undefined) p.threshold = threshold;
      p.updatedAt = new Date().toISOString();
      this.scheduleSave();
    }
    return copy(p);
  }

  async claim(id: string) {
    const p = this.byId.get(id);
    if (!p || (p.status !== "open" && p.status !== "failed")) return null;
    p.status = "executing";
    p.updatedAt = new Date().toISOString();
    this.scheduleSave();
    return copy(p);
  }

  async save(p: StoredProposal) {
    const stored = this.byId.get(p.id);
    if (!stored) return;
    this.byId.set(p.id, { ...copy(p), approvals: stored.approvals, updatedAt: new Date().toISOString() });
    this.scheduleSave();
  }

  async prune(latestLedger: number) {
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
      this.flush();
    }, 300);
  }

  flush() {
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
