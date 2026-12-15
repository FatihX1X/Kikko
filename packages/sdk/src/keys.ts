import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import {
  generateMnemonic as bip39Generate,
  mnemonicToSeedSync,
  validateMnemonic as bip39Validate,
} from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";

/** Encoded ML-DSA-65 public key size (FIPS 204). */
export const PUBLIC_KEY_LEN = 1952;
/** Encoded ML-DSA-65 signature size (FIPS 204). */
export const SIGNATURE_LEN = 3309;
/** FIPS 204 context string the Kikko account verifies owner signatures with. */
export const AUTH_CONTEXT = utf8ToBytes("kikko:auth:v1");
/** Context string agent keys sign vault authorizations with. */
export const AGENT_CONTEXT = utf8ToBytes("kikko:agent:v1");
/** Context string treasury approvals are signed with. */
export const TREASURY_CONTEXT = utf8ToBytes("kikko:treasury:v1");
/** Context string for detached document signatures (offline proofs). */
export const DOCUMENT_CONTEXT = utf8ToBytes("kikko:document:v1");

// Domain label for deriving the ML-DSA seed from the BIP-39 seed. Changing it
// changes every key, so it is versioned.
const KEY_INFO = utf8ToBytes("kikko:ml-dsa-65:v1");

export interface PqKeypair {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

/** A new 24-word recovery phrase (256 bits of entropy). */
export function generateMnemonic(): string {
  return bip39Generate(wordlist, 256);
}

export function normalizeMnemonic(mnemonic: string): string {
  return mnemonic.trim().toLowerCase().split(/\s+/).join(" ");
}

export function validateMnemonic(mnemonic: string): boolean {
  const words = normalizeMnemonic(mnemonic);
  return words.split(" ").length === 24 && bip39Validate(words, wordlist);
}

/**
 * Derives the ML-DSA-65 keypair for a recovery phrase. The same phrase always
 * gives the same key, which is what makes recovery possible.
 */
export function keypairFromMnemonic(mnemonic: string): PqKeypair {
  const words = normalizeMnemonic(mnemonic);
  if (!validateMnemonic(words)) throw new Error("Invalid recovery phrase");
  const seed = hkdf(sha256, mnemonicToSeedSync(words), undefined, KEY_INFO, 32);
  return ml_dsa65.keygen(seed);
}

/**
 * Signs a 32-byte Soroban authorization payload the way the contracts expect.
 * The context string says what the signature is for (vault owner by default).
 */
export function signPayload(
  payload: Uint8Array,
  secretKey: Uint8Array,
  context: Uint8Array = AUTH_CONTEXT,
): Uint8Array {
  return ml_dsa65.sign(payload, secretKey, { context });
}

export function verifyPayload(
  signature: Uint8Array,
  payload: Uint8Array,
  publicKey: Uint8Array,
  context: Uint8Array = AUTH_CONTEXT,
): boolean {
  try {
    return ml_dsa65.verify(signature, payload, publicKey, { context });
  } catch {
    return false;
  }
}

/** A keypair from 32 bytes of seed, e.g. for an agent key. */
export function keypairFromSeed(seed: Uint8Array): PqKeypair {
  if (seed.length !== 32) throw new Error("Seed must be 32 bytes");
  return ml_dsa65.keygen(seed);
}

/** The hash the factory indexes accounts by. */
export function keyHash(publicKey: Uint8Array): Uint8Array {
  return sha256(publicKey);
}

/** Short human-readable fingerprint of a public key. */
export function keyFingerprint(publicKey: Uint8Array): string {
  const hex = toHex(keyHash(publicKey));
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`.toUpperCase();
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function fromHex(hex: string): Uint8Array {
  if (!/^(?:[0-9a-fA-F]{2})*$/.test(hex)) throw new Error("Invalid hex");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

export function fromBase64(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
