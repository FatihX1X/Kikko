import { StrKey, xdr } from "@stellar/stellar-sdk";
import { fromHex, toHex, verifyDocumentProof, type DocumentAttestation, type DocumentProof } from "@kikko/sdk";
import { PINNED, relayer } from "./config";
import { readContract, type ChainTarget } from "./chainRead";

/* ------------------------------------------------------------------ */
/* Routes and links                                                    */
/* ------------------------------------------------------------------ */

/** The URL hash of the public verification page. */
export const VERIFY_HASH = "#/verify";

export interface VerifyRoute {
  /** Lowercase hex SHA-256 from the link, or null when the link has none. */
  hex: string | null;
  /** True when the link has something after `#/verify/` that is not a SHA-256 hash. */
  invalid: boolean;
}

/** True for a 64-character hex SHA-256 hash (either case). */
export function isDocumentHex(s: string): boolean {
  return /^[0-9a-fA-F]{64}$/.test(s);
}

/**
 * Reads `#/verify` or `#/verify/<64 hex chars>`. Returns null for any other
 * hash, so the rest of the app can ignore it.
 */
export function parseVerifyHash(hash: string): VerifyRoute | null {
  const h = hash.startsWith("#") ? hash.slice(1) : hash;
  const m = /^\/verify(?:\/([^/]*))?\/?$/.exec(h);
  if (!m) return null;
  const part = (m[1] ?? "").trim();
  if (!part) return { hex: null, invalid: false };
  return isDocumentHex(part) ? { hex: part.toLowerCase(), invalid: false } : { hex: null, invalid: true };
}

/** The hash part for the verification page, with or without a document. */
export function verifyHashFor(hex?: string | null): string {
  return hex ? `${VERIFY_HASH}/${hex.toLowerCase()}` : VERIFY_HASH;
}

/** A shareable link that opens the verification page for one document hash. */
export function verifyLink(base: { origin: string; pathname: string }, hex: string): string {
  return `${base.origin}${base.pathname}${verifyHashFor(hex)}`;
}

/** Explorer page of an account: contracts (vaults, treasuries) and classic accounts differ. */
export function explorerAccountUrl(explorer: string, address: string): string {
  return `${explorer}/${address.startsWith("G") ? "account" : "contract"}/${address}`;
}

/** The sample file served with the app (app/public/samples). */
export const SAMPLE_FILE = {
  name: "kikko-sample-agreement.txt",
  path: "samples/kikko-sample-agreement.txt",
} as const;

/* ------------------------------------------------------------------ */
/* Dropped files                                                       */
/* ------------------------------------------------------------------ */

/** Proof files are small JSON files; anything bigger is a document. */
export const MAX_PROOF_BYTES = 100_000;

type NamedBlob = Blob & { name: string };

/** Parses a Kikko proof file. Null for anything that is not one. */
export function parseProofFile(text: string): DocumentProof | null {
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" && (v as { kind?: unknown }).kind === "kikko-document-proof"
      ? (v as DocumentProof)
      : null;
  } catch {
    return null;
  }
}

export interface DroppedFiles<F extends NamedBlob> {
  /** The file to check. Only the first document of a drop is used. */
  document: F | null;
  /** The first proof file of the drop, already parsed. */
  proof: { name: string; proof: DocumentProof } | null;
  /** Further documents or proofs that were left out. */
  ignored: F[];
  /** Files named like proof files that could not be read as one. */
  broken: F[];
}

/**
 * Sorts dropped files: a small JSON file with kind "kikko-document-proof" is a
 * proof file, anything else is the document.
 */
export async function classifyFiles<F extends NamedBlob>(files: F[]): Promise<DroppedFiles<F>> {
  const out: DroppedFiles<F> = { document: null, proof: null, ignored: [], broken: [] };
  for (const f of files) {
    let proof: DocumentProof | null = null;
    if (f.size <= MAX_PROOF_BYTES) {
      try {
        proof = parseProofFile(await f.text());
      } catch {
        proof = null;
      }
    }
    if (proof) {
      if (out.proof) out.ignored.push(f);
      else out.proof = { name: f.name, proof };
    } else if (/\.kikko-proof\.json$/i.test(f.name)) {
      out.broken.push(f);
    } else if (out.document) {
      out.ignored.push(f);
    } else {
      out.document = f;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Verdict and display                                                 */
/* ------------------------------------------------------------------ */

export type VerdictKind = "signed" | "unsigned" | "withdrawn";

export interface Verdict {
  kind: VerdictKind;
  /** Alert style for the verdict. */
  tone: "success" | "error" | "warn";
  /** Signatures that still stand. */
  active: number;
  withdrawn: number;
  title: string;
  detail: string;
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** What a list of on-chain records says about a document, in one line and a short note. */
export function verdictOf(list: DocumentAttestation[]): Verdict {
  const active = list.filter((a) => a.revokedLedger === 0).length;
  const withdrawn = list.length - active;
  if (active > 0) {
    return {
      kind: "signed",
      tone: "success",
      active,
      withdrawn,
      title: `Signed by ${active} Kikko ${plural(active, "account", "accounts")}`,
      detail:
        withdrawn > 0
          ? `Recorded on Stellar. ${withdrawn} more ${plural(withdrawn, "signature was", "signatures were")} withdrawn.`
          : `Recorded on Stellar. ${plural(active, "The signature below", "Each signature below")} is tied to this exact file.`,
    };
  }
  if (withdrawn > 0) {
    return {
      kind: "withdrawn",
      tone: "warn",
      active,
      withdrawn,
      title: "All signatures were withdrawn",
      detail: `This file was signed on Kikko, but ${plural(withdrawn, "the signer", "every signer")} later withdrew ${plural(withdrawn, "the signature", "their signature")}.`,
    };
  }
  return {
    kind: "unsigned",
    tone: "error",
    active: 0,
    withdrawn: 0,
    title: "Not signed on Kikko",
    detail:
      "No Kikko account has signed a file with this fingerprint. Even a one-character change gives a completely different fingerprint, so make sure this is the original file.",
  };
}

/** N-of-M rule of a treasury, read from its contract. */
export interface TreasuryPolicy {
  threshold: number;
  signers: number;
}

/** "Vault · one post-quantum key" or "Treasury · 2 of 3 keys". */
export function signerKindLabel(a: Pick<DocumentAttestation, "keyHash">, policy?: TreasuryPolicy | null): string {
  if (a.keyHash) return "Vault · one post-quantum key";
  if (policy) return `Treasury · ${policy.threshold} of ${policy.signers} ${plural(policy.signers, "key", "keys")}`;
  return "Treasury · several keys";
}

/** A date in UTC, to the second: `2026-12-15 14:05:09 UTC`. */
export function formatUtc(d: Date): string {
  const iso = d.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;
}

/** Treasury signers in a list of records, each once. */
export function treasurySigners(list: DocumentAttestation[]): string[] {
  return [...new Set(list.filter((a) => !a.keyHash).map((a) => a.signer))];
}

export interface ProofCheck {
  /** The proof's signature is valid and it is for this document. */
  valid: boolean;
  /** The vault record on Stellar made with the proof's key, if any (a standing one first). */
  onChain: DocumentAttestation | null;
}

/** Checks a proof file against a document hash and links it to the on-chain records. */
export function checkProof(proof: DocumentProof, documentHash: Uint8Array, list: DocumentAttestation[]): ProofCheck {
  const valid = verifyDocumentProof(proof, documentHash);
  if (!valid) return { valid, onChain: null };
  const key = String(proof.keyHash).toLowerCase();
  const same = list.filter((a) => a.keyHash !== null && a.keyHash.toLowerCase() === key);
  return { valid, onChain: same.find((a) => a.revokedLedger === 0) ?? same[0] ?? null };
}

/* ------------------------------------------------------------------ */
/* Records contract replies                                            */
/* ------------------------------------------------------------------ */

const BAD_REPLY = "The records contract sent an unexpected reply";

function whole(v: unknown): number {
  if (typeof v === "bigint" && v >= 0n && v <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(v);
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return v;
  throw new Error(BAD_REPLY);
}

function accountAddress(v: unknown): string {
  if (typeof v === "string" && (StrKey.isValidContract(v) || StrKey.isValidEd25519PublicKey(v))) return v;
  throw new Error(BAD_REPLY);
}

/**
 * One `Attestation` from the records contract, as decoded by `scValToNative`
 * (`{ signer, ledger, timestamp, key_hash, revoked_ledger }`).
 */
export function toAttestation(raw: unknown): DocumentAttestation {
  if (!raw || typeof raw !== "object") throw new Error(BAD_REPLY);
  const r = raw as Record<string, unknown>;
  let keyHash: string | null = null;
  if (r.key_hash instanceof Uint8Array) {
    if (r.key_hash.length !== 32) throw new Error(BAD_REPLY);
    keyHash = toHex(r.key_hash);
  } else if (r.key_hash !== null && r.key_hash !== undefined) {
    throw new Error(BAD_REPLY);
  }
  return {
    signer: accountAddress(r.signer),
    ledger: whole(r.ledger),
    timestamp: whole(r.timestamp),
    keyHash,
    revokedLedger: whole(r.revoked_ledger),
  };
}

/** The decoded result of `attestations(document)`. */
export function toAttestations(raw: unknown): DocumentAttestation[] {
  if (!Array.isArray(raw)) throw new Error(BAD_REPLY);
  return raw.map(toAttestation);
}

/** Checks the shape of records that came from the Kikko service. */
export function checkServiceAttestations(raw: unknown): DocumentAttestation[] {
  if (!Array.isArray(raw)) throw new Error("The Kikko service sent an unexpected reply");
  return raw.map((x) => {
    const r = (x ?? {}) as Record<string, unknown>;
    const keyHash = r.keyHash;
    if (keyHash !== null && !(typeof keyHash === "string" && isDocumentHex(keyHash))) {
      throw new Error("The Kikko service sent an unexpected reply");
    }
    return {
      signer: accountAddress(r.signer),
      ledger: whole(r.ledger),
      timestamp: whole(r.timestamp),
      keyHash: keyHash === null ? null : keyHash.toLowerCase(),
      revokedLedger: whole(r.revokedLedger),
    };
  });
}

/* ------------------------------------------------------------------ */
/* Reading from Stellar                                                */
/* ------------------------------------------------------------------ */

export const RECORDS_UNAVAILABLE = "Signed records are not available on this deployment";

/** Where the records were read from. */
export type RecordsSource = "chain" | "service";

export interface DocumentLookup {
  /** Lowercase hex SHA-256 the records are for. */
  document: string;
  attestations: DocumentAttestation[];
  source: RecordsSource;
  /** N-of-M rule per treasury signer; null when it could not be read. */
  treasuries: Record<string, TreasuryPolicy | null>;
}

const READ_TIMEOUT_MS = 12_000;

/** The pinned network, never what a service reports. */
const CHAIN: ChainTarget = {
  rpcUrl: PINNED.rpcUrl,
  networkPassphrase: PINNED.networkPassphrase,
  relayer: PINNED.relayer,
};

function withTimeout<T>(p: Promise<T>, ms = READ_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("The network took too long to answer")), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/** `attestations(document)` read straight from the records contract by simulation. */
export async function readAttestationsDirect(records: string, hex: string): Promise<DocumentAttestation[]> {
  const raw = await readContract(CHAIN, records, "attestations", xdr.ScVal.scvBytes(fromHex(hex)));
  return toAttestations(raw);
}

/** A treasury's `threshold()` and number of `signers()`, read straight from its contract. */
export async function readTreasuryPolicy(address: string): Promise<TreasuryPolicy> {
  const [threshold, signers] = await Promise.all([
    readContract(CHAIN, address, "threshold"),
    readContract(CHAIN, address, "signers"),
  ]);
  if (!Array.isArray(signers)) throw new Error("The treasury sent an unexpected reply");
  return { threshold: whole(threshold), signers: signers.length };
}

/**
 * Who signed `hex` and when. Reads the records contract directly on Stellar,
 * so the visitor does not have to trust Kikko; only if that fails does it ask
 * the Kikko service. Treasury rules are always read directly.
 */
export async function lookupDocument(hex: string): Promise<DocumentLookup> {
  const records = PINNED.records;
  if (!records) throw new Error(RECORDS_UNAVAILABLE);
  if (!isDocumentHex(hex)) throw new Error("This is not a valid file fingerprint");
  const document = hex.toLowerCase();

  let attestations: DocumentAttestation[];
  let source: RecordsSource;
  try {
    attestations = await withTimeout(readAttestationsDirect(records, document));
    source = "chain";
  } catch {
    try {
      const res = await withTimeout(relayer.documentRecords(document));
      if (typeof res.document === "string" && res.document.toLowerCase() !== document) {
        throw new Error("The Kikko service answered for a different file");
      }
      attestations = checkServiceAttestations(res.attestations);
      source = "service";
    } catch {
      throw new Error(
        "Could not read the records from Stellar or from the Kikko service. Check your connection and try again.",
      );
    }
  }

  // If Stellar could not be read directly a moment ago, do not hold the answer up for long.
  const policyTimeout = source === "chain" ? READ_TIMEOUT_MS : 5_000;
  const treasuries: Record<string, TreasuryPolicy | null> = {};
  await Promise.all(
    treasurySigners(attestations).map(async (t) => {
      treasuries[t] = await withTimeout(readTreasuryPolicy(t), policyTimeout).catch(() => null);
    }),
  );
  return { document, attestations, source, treasuries };
}
