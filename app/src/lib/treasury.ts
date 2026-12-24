import {
  entryMatchesAction,
  fromBase64,
  keyHash,
  PUBLIC_KEY_LEN,
  toBase64,
  toHex,
  toStroops,
  type Action,
  type ActionContext,
  type Proposal,
  type TokenSymbol,
} from "@kikko/sdk";
import { normalizeAmount } from "./format";
import { isStellarAddress } from "./signing";

export const MAX_SIGNERS = 10;
/** A proposal's approvals may be valid for this many ledgers at most (about 7.5 days). */
export const MAX_VALIDITY_AHEAD = 130_000;

/** The signer id (hex sha256) of a base64 public key. */
export function signerIdOf(publicKeyB64: string): string {
  return toHex(keyHash(fromBase64(publicKeyB64)));
}

/** Decodes one pasted key. Throws a readable error if it is not an ML-DSA-65 public key. */
export function decodePublicKey(text: string): Uint8Array {
  const t = text.trim();
  let bytes: Uint8Array;
  try {
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(t)) throw new Error("bad");
    bytes = fromBase64(t);
  } catch {
    throw new Error("That is not a valid key. Paste the signer key exactly as it was shared.");
  }
  if (bytes.length !== PUBLIC_KEY_LEN) throw new Error("That is not a Kikko signer key (wrong length).");
  return bytes;
}

/** Own key first, then the pasted keys (one per line). */
export function parseSignerKeys(
  text: string,
  own: Uint8Array,
): { keys: Uint8Array[]; error: string | null } {
  const ownB64 = toBase64(own);
  const keys: Uint8Array[] = [own];
  const seen = new Set<string>([ownB64]);
  const items = text.split(/\s+/).filter(Boolean);
  for (let i = 0; i < items.length; i++) {
    let k: Uint8Array;
    try {
      k = decodePublicKey(items[i]);
    } catch (e) {
      return { keys: [], error: `Key ${i + 1}: ${e instanceof Error ? e.message : "invalid"}` };
    }
    const b64 = toBase64(k);
    // Your own key is always included; pasting it too is fine.
    if (b64 === ownB64) continue;
    if (seen.has(b64)) return { keys: [], error: `Key ${i + 1} is listed twice` };
    seen.add(b64);
    keys.push(k);
  }
  if (keys.length > MAX_SIGNERS) return { keys: [], error: `At most ${MAX_SIGNERS} signers in total` };
  return { keys, error: null };
}

export type ProposalInput =
  | { kind: "send"; treasury: string; token: TokenSymbol; to: string; amount: string }
  | { kind: "addSigner"; treasury: string; publicKey: string; currentSigners: string[] }
  | { kind: "removeSigner"; treasury: string; signer: string; currentSigners: string[]; threshold: number }
  | { kind: "setThreshold"; treasury: string; threshold: number; signerCount: number };

/** Validates the form values and builds the action to propose. Throws a readable error. */
export function buildProposalAction(i: ProposalInput): Action {
  switch (i.kind) {
    case "send": {
      const to = i.to.trim();
      if (!isStellarAddress(to)) throw new Error("Enter a valid Stellar address (starts with G or C)");
      if (to === i.treasury) throw new Error("You cannot send to the treasury itself");
      let stroops: string;
      try {
        stroops = toStroops(normalizeAmount(i.amount));
      } catch (e) {
        throw new Error(e instanceof Error ? e.message : "Invalid amount");
      }
      if (BigInt(stroops) <= 0n) throw new Error("Amount must be greater than zero");
      return { type: "transfer", token: i.token, from: i.treasury, to, amount: stroops };
    }
    case "addSigner": {
      const key = decodePublicKey(i.publicKey);
      if (i.currentSigners.includes(toHex(keyHash(key)))) throw new Error("This key is already a signer");
      if (i.currentSigners.length >= MAX_SIGNERS) throw new Error(`A treasury can have at most ${MAX_SIGNERS} signers`);
      return { type: "addSigner", treasury: i.treasury, publicKey: toBase64(key) };
    }
    case "removeSigner": {
      if (!i.currentSigners.includes(i.signer)) throw new Error("Pick a signer to remove");
      if (i.currentSigners.length - 1 < i.threshold) {
        throw new Error("Lower the approvals needed first. Removing this signer would leave too few.");
      }
      if (i.currentSigners.length <= 1) throw new Error("A treasury needs at least one signer");
      return { type: "removeSigner", treasury: i.treasury, signer: i.signer };
    }
    case "setThreshold": {
      if (!Number.isInteger(i.threshold) || i.threshold < 1 || i.threshold > i.signerCount) {
        throw new Error(`Choose a number from 1 to ${i.signerCount}`);
      }
      return { type: "setThreshold", treasury: i.treasury, threshold: i.threshold };
    }
  }
}

function canonical(v: unknown): string {
  return JSON.stringify(v, (_k, x) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)))
      : x,
  );
}

export function sameAction(a: Action, b: Action): boolean {
  return canonical(a) === canonical(b);
}

export interface ProposalCheck {
  treasury: string;
  ctx: ActionContext;
  /** What the user asked for; the relayer's proposal must be exactly this. */
  expected?: Action;
  /** A recent ledger number, to bound how long approvals stay valid. */
  latestLedger?: number;
}

/**
 * Throws unless the proposal is for this treasury, is the action the user
 * expects, every entry is exactly that action's call, and the approval window
 * is reasonable. Run before signing any approval.
 */
export function assertProposalSafe(p: Proposal, c: ProposalCheck): void {
  if (p.treasury !== c.treasury) throw new Error("This proposal is for a different treasury. Nothing was signed.");
  if (c.expected && !sameAction(p.action, c.expected)) {
    throw new Error("The proposal is not what you asked for. Nothing was signed.");
  }
  if (!Array.isArray(p.authEntries) || p.authEntries.length === 0) throw new Error("The proposal has nothing to sign");
  // One entry is one run of the action; a second would be a second approval.
  if (p.authEntries.length > 1 || !entryMatchesAction(p.authEntries[0], p.action, c.ctx)) {
    throw new Error("What the relayer asked you to sign does not match this proposal. Nothing was signed.");
  }
  if (!Number.isInteger(p.validUntilLedger) || p.validUntilLedger <= 0) throw new Error("The proposal has no valid expiry");
  if (c.latestLedger !== undefined && p.validUntilLedger - c.latestLedger > MAX_VALIDITY_AHEAD) {
    throw new Error("The proposal stays valid for too long. Nothing was signed.");
  }
}

export function hasApproved(p: Proposal, myId: string): boolean {
  return p.approvals.some((a) => a.signer.toLowerCase() === myId.toLowerCase());
}

/** The user may approve while the proposal is open or failed, is a signer and has not approved yet. */
export function canApprove(p: Proposal, myId: string, signers: string[]): boolean {
  return (
    (p.status === "open" || p.status === "failed") &&
    signers.some((s) => s.toLowerCase() === myId.toLowerCase()) &&
    !hasApproved(p, myId)
  );
}

export function canRetry(p: Proposal): boolean {
  return p.status === "failed" && p.approvals.length >= p.threshold;
}

export const STATUS_TEXT: Record<Proposal["status"], string> = {
  open: "Waiting for approvals",
  executing: "Running",
  executed: "Done",
  failed: "Failed",
  expired: "Expired",
};
