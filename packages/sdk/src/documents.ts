import { sha256 } from "@noble/hashes/sha2.js";
import {
  DOCUMENT_CONTEXT,
  fromBase64,
  fromHex,
  keyHash,
  signPayload,
  toBase64,
  toHex,
  verifyPayload,
  type PqKeypair,
} from "./keys.js";

/** SHA-256 of a document, the value signed records store. */
export function hashDocument(data: Uint8Array): Uint8Array {
  return sha256(data);
}

/**
 * A detached ML-DSA signature of a document hash. Anyone can check it with
 * the file alone, without the chain; the on-chain record shows when and by
 * which vault it was signed.
 */
export interface DocumentProof {
  kind: "kikko-document-proof";
  version: 1;
  /** Hex SHA-256 of the document. */
  document: string;
  /** Base64 ML-DSA-65 public key of the signer. */
  publicKey: string;
  /** Hex sha256 of the public key (the vault's key hash). */
  keyHash: string;
  /** Base64 ML-DSA-65 signature of the hash, with the document context. */
  signature: string;
  /** The Kikko vault that holds the key, if known. */
  signer?: string;
  createdAt: string;
}

export function signDocument(documentHash: Uint8Array, keypair: PqKeypair, signer?: string): DocumentProof {
  if (documentHash.length !== 32) throw new Error("Document hash must be 32 bytes");
  return {
    kind: "kikko-document-proof",
    version: 1,
    document: toHex(documentHash),
    publicKey: toBase64(keypair.publicKey),
    keyHash: toHex(keyHash(keypair.publicKey)),
    signature: toBase64(signPayload(documentHash, keypair.secretKey, DOCUMENT_CONTEXT)),
    ...(signer ? { signer } : {}),
    createdAt: new Date().toISOString(),
  };
}

/**
 * True if the proof's signature is valid for its public key and, when
 * `documentHash` is given, the proof is for that document.
 */
export function verifyDocumentProof(proof: DocumentProof, documentHash?: Uint8Array): boolean {
  try {
    if (proof?.kind !== "kikko-document-proof" || proof.version !== 1) return false;
    if (documentHash && toHex(documentHash) !== proof.document.toLowerCase()) return false;
    const publicKey = fromBase64(proof.publicKey);
    if (toHex(keyHash(publicKey)) !== proof.keyHash.toLowerCase()) return false;
    return verifyPayload(fromBase64(proof.signature), fromHex(proof.document), publicKey, DOCUMENT_CONTEXT);
  } catch {
    return false;
  }
}
