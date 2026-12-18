import { sha256 } from "@noble/hashes/sha2.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import { entropyToMnemonic, mnemonicToEntropy } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { normalizeMnemonic, validateMnemonic } from "./keys.js";

/**
 * Passkey protection for the recovery phrase.
 *
 * A passkey's PRF extension turns a fixed input into 32 secret bytes that only
 * that passkey can produce (after a fingerprint, face or device PIN), and the
 * same bytes on every device the passkey syncs to. Kikko derives an
 * AES-256-GCM key from them and seals the phrase's 32 bytes of entropy with
 * it. The sealed phrase is kept on this device to unlock without a password,
 * and can be stored on the vault itself so the passkey alone restores it on a
 * new device. AES-256 and the PRF's HMAC-SHA-256 stay secure against quantum
 * computers.
 */

/** The PRF input every Kikko passkey is asked for. */
export const PASSKEY_PRF_SALT = sha256(utf8ToBytes("kikko:passkey-prf:v1"));

const VERSION = 1;
const IV_LEN = 12;
const HKDF_INFO = utf8ToBytes("kikko:passkey-seal:v1");

async function sealKey(prfOutput: Uint8Array): Promise<CryptoKey> {
  if (prfOutput.length < 32) throw new Error("The passkey did not return a secret");
  const base = await crypto.subtle.importKey("raw", prfOutput as BufferSource, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: HKDF_INFO },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** Seals a 24-word phrase with a passkey secret: version, IV, then ciphertext (61 bytes). */
export async function sealPhrase(mnemonic: string, prfOutput: Uint8Array): Promise<Uint8Array> {
  const words = normalizeMnemonic(mnemonic);
  if (!validateMnemonic(words)) throw new Error("Invalid recovery phrase");
  const entropy = mnemonicToEntropy(words, wordlist);
  const iv = crypto.getRandomValues(new Uint8Array(IV_LEN));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new Uint8Array([VERSION]) }, await sealKey(prfOutput), entropy as BufferSource),
  );
  const out = new Uint8Array(1 + IV_LEN + ct.length);
  out[0] = VERSION;
  out.set(iv, 1);
  out.set(ct, 1 + IV_LEN);
  entropy.fill(0);
  return out;
}

/** Opens a sealed phrase. Throws if it was sealed with another passkey or changed. */
export async function openPhrase(sealed: Uint8Array, prfOutput: Uint8Array): Promise<string> {
  if (sealed.length < 1 + IV_LEN + 16 || sealed[0] !== VERSION) throw new Error("Unknown passkey backup format");
  let entropy: Uint8Array;
  try {
    entropy = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: sealed.slice(1, 1 + IV_LEN), additionalData: new Uint8Array([VERSION]) },
        await sealKey(prfOutput),
        sealed.slice(1 + IV_LEN) as BufferSource,
      ),
    );
  } catch {
    throw new Error("This passkey cannot open this vault's backup");
  }
  const words = entropyToMnemonic(entropy, wordlist);
  entropy.fill(0);
  return words;
}
