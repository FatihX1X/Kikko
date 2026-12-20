import { fromBase64, PASSKEY_PRF_SALT, toBase64 } from "@kikko/sdk";

/**
 * Passkeys (fingerprint, face, device PIN, a phone or a security key) through
 * WebAuthn. Kikko never uses the passkey as a login: it only asks it, with
 * the PRF extension, for a secret that seals the recovery phrase. See
 * `sealPhrase` in the SDK.
 */

/** What this device keeps to unlock with a passkey. */
export interface PasskeyUnlock {
  /** Base64 credential id. */
  credentialId: string;
  /** Base64 phrase sealed with the passkey's secret. */
  sealed: string;
}

export class PasskeyError extends Error {}

const enc = new TextEncoder();

function buffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer as ArrayBuffer;
}

/** True when this browser can use passkeys at all. Whether one can unlock Kikko is only known after trying. */
export function passkeysAvailable(): boolean {
  return typeof window !== "undefined" && typeof window.PublicKeyCredential === "function" && !!navigator.credentials;
}

interface PrfResults {
  prf?: { enabled?: boolean; results?: { first?: ArrayBuffer | ArrayBufferView } };
}

function prfOutput(cred: PublicKeyCredential): Uint8Array | null {
  const first = (cred.getClientExtensionResults() as PrfResults).prf?.results?.first;
  if (!first) return null;
  return first instanceof ArrayBuffer ? new Uint8Array(first) : new Uint8Array(first.buffer, first.byteOffset, first.byteLength);
}

/** Turns a WebAuthn failure into something a person can act on. */
function passkeyMessage(e: unknown): string {
  const name = e instanceof DOMException ? e.name : "";
  if (name === "NotAllowedError" || name === "AbortError") return "The passkey request was cancelled or timed out.";
  if (name === "InvalidStateError") return "This device already has a Kikko passkey for this vault.";
  if (name === "SecurityError") return "Passkeys only work on the Kikko site itself (https or localhost).";
  if (name === "NotSupportedError") return "This device or browser does not support passkeys.";
  return e instanceof Error ? e.message : "The passkey did not respond.";
}

const UNSUPPORTED =
  "This passkey cannot protect a Kikko vault: it does not offer the secret Kikko needs (the PRF extension). Try another passkey, such as your phone, a password manager or a security key.";

/** Asks a passkey for its Kikko secret. Without `credentialId` the person picks any Kikko passkey. */
export async function passkeySecret(credentialId?: string): Promise<{ secret: Uint8Array; credentialId: string; userHandle: string | null }> {
  if (!passkeysAvailable()) throw new PasskeyError("This browser does not support passkeys.");
  let cred: PublicKeyCredential | null;
  try {
    cred = (await navigator.credentials.get({
      publicKey: {
        challenge: buffer(crypto.getRandomValues(new Uint8Array(32))),
        allowCredentials: credentialId ? [{ type: "public-key", id: buffer(fromBase64(credentialId)) }] : [],
        userVerification: "required",
        timeout: 120_000,
        extensions: { prf: { eval: { first: buffer(PASSKEY_PRF_SALT) } } } as AuthenticationExtensionsClientInputs,
      },
    })) as PublicKeyCredential | null;
  } catch (e) {
    throw new PasskeyError(passkeyMessage(e));
  }
  if (!cred) throw new PasskeyError("No passkey was chosen.");
  const secret = prfOutput(cred);
  if (!secret) throw new PasskeyError(UNSUPPORTED);
  const handle = (cred.response as AuthenticatorAssertionResponse).userHandle;
  return {
    secret,
    credentialId: toBase64(new Uint8Array(cred.rawId)),
    userHandle: handle && handle.byteLength > 0 ? new TextDecoder().decode(handle) : null,
  };
}

/**
 * Creates a passkey for `vault` and returns its Kikko secret. The vault
 * address is the passkey's user handle, so the passkey alone later says
 * which vault it belongs to.
 */
export async function createPasskey(vault: string): Promise<{ secret: Uint8Array; credentialId: string }> {
  if (!passkeysAvailable()) throw new PasskeyError("This browser does not support passkeys.");
  let cred: PublicKeyCredential | null;
  try {
    cred = (await navigator.credentials.create({
      publicKey: {
        rp: { name: "Kikko" },
        user: {
          id: buffer(enc.encode(vault)),
          name: `Kikko vault ${vault.slice(0, 4)}…${vault.slice(-4)}`,
          displayName: `Kikko vault ${vault.slice(0, 4)}…${vault.slice(-4)}`,
        },
        challenge: buffer(crypto.getRandomValues(new Uint8Array(32))),
        pubKeyCredParams: [
          { type: "public-key", alg: -7 },
          { type: "public-key", alg: -257 },
        ],
        authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
        timeout: 120_000,
        extensions: { prf: { eval: { first: buffer(PASSKEY_PRF_SALT) } } } as AuthenticationExtensionsClientInputs,
      },
    })) as PublicKeyCredential | null;
  } catch (e) {
    throw new PasskeyError(passkeyMessage(e));
  }
  if (!cred) throw new PasskeyError("No passkey was created.");
  const credentialId = toBase64(new Uint8Array(cred.rawId));
  const results = cred.getClientExtensionResults() as PrfResults;
  if (results.prf?.enabled === false) throw new PasskeyError(UNSUPPORTED);
  // Some passkeys hand the secret out at creation, others only when used.
  const secret = prfOutput(cred) ?? (await passkeySecret(credentialId)).secret;
  return { secret, credentialId };
}

/**
 * The keystore password of a vault made with the quick passkey setup, derived
 * from the passkey's secret (HKDF-SHA256). Only that passkey can give it.
 */
export async function passwordFromSecret(secret: Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey("raw", buffer(secret), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: buffer(enc.encode("kikko")), info: buffer(enc.encode("kikko keystore password v1")) },
    key,
    256,
  );
  return toBase64(new Uint8Array(bits));
}
