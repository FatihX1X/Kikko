import { hashDocument, signDocument, toHex, type DocumentAttestation, type DocumentProof, type PqKeypair } from "@kikko/sdk";

export interface HashedFile {
  name: string;
  hex: string;
  bytes: Uint8Array;
}

/** Hashes a file in the browser. The file itself never leaves the device. */
export async function hashFile(file: Blob & { name?: string }): Promise<HashedFile> {
  const hash = hashDocument(new Uint8Array(await file.arrayBuffer()));
  return { name: file.name ?? "file", hex: toHex(hash), bytes: hash };
}

export function proofFileName(name: string): string {
  const base = name.replace(/[\\/:*?"<>|]+/g, "_").slice(0, 80) || "document";
  return `${base}.kikko-proof.json`;
}

export function makeProofJson(hash: Uint8Array, keypair: PqKeypair, signer: string): string {
  return JSON.stringify(signDocument(hash, keypair, signer), null, 2);
}

/** Parses a proof file; returns null when it is not JSON at all. */
export function parseProof(text: string): DocumentProof | null {
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" ? (v as DocumentProof) : null;
  } catch {
    return null;
  }
}

/** The signature of this vault on the document that still stands, if any. */
export function ownActiveAttestation(list: DocumentAttestation[], me: string): DocumentAttestation | undefined {
  return list.find((a) => a.signer === me && a.revokedLedger === 0);
}

/** Date from a timestamp in seconds. */
export function attestationDate(a: Pick<DocumentAttestation, "timestamp">): Date {
  return new Date(a.timestamp * 1000);
}
