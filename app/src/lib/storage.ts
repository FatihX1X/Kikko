import type { EncryptedKeystore, RelayerInfo } from "@kikko/sdk";
import { INFO_STORAGE_KEY, VAULT_STORAGE_KEY } from "./config";
import type { PasskeyUnlock } from "./passkey";

const RECOVERY_STORAGE_KEY = "kikko.recovery.v1";

/** What lives in the browser: the encrypted phrase and the public account address. */
export interface StoredVault {
  address: string;
  keystore: EncryptedKeystore;
  /** Set only while a key rotation is in flight: the keystore for the new key. */
  pendingKeystore?: EncryptedKeystore;
  /** Hex sha256 of the new public key that goes with `pendingKeystore`. */
  pendingKeyHash?: string;
  /** When the rotation was started (ms since epoch). */
  pendingAt?: number;
  /** Set when a passkey can unlock this vault on this device. */
  passkey?: PasskeyUnlock;
  /**
   * Made with the quick passkey setup: there is no password, the keystore is
   * locked with a secret only the passkey gives out.
   */
  passkeyOnly?: boolean;
}

export function loadVault(): StoredVault | null {
  try {
    const raw = localStorage.getItem(VAULT_STORAGE_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<StoredVault>;
    if (!v || typeof v.address !== "string" || !v.keystore || v.keystore.version !== 1) return null;
    const out: StoredVault = { address: v.address, keystore: v.keystore };
    if (v.passkey && typeof v.passkey.credentialId === "string" && typeof v.passkey.sealed === "string") {
      out.passkey = { credentialId: v.passkey.credentialId, sealed: v.passkey.sealed };
      if (v.passkeyOnly === true) out.passkeyOnly = true;
    }
    // Older stored objects have no pending fields; ignore malformed ones.
    if (v.pendingKeystore && v.pendingKeystore.version === 1 && typeof v.pendingKeyHash === "string") {
      out.pendingKeystore = v.pendingKeystore;
      out.pendingKeyHash = v.pendingKeyHash;
      if (typeof v.pendingAt === "number") out.pendingAt = v.pendingAt;
    }
    return out;
  } catch {
    return null;
  }
}

/** Returns false when the browser refuses to store (private mode, quota, blocked storage). */
export function saveVault(vault: StoredVault): boolean {
  try {
    localStorage.setItem(VAULT_STORAGE_KEY, JSON.stringify(vault));
    return true;
  } catch {
    return false;
  }
}

export function clearVault(): void {
  try {
    localStorage.removeItem(VAULT_STORAGE_KEY);
  } catch {
    /* storage unavailable */
  }
}

/**
 * A recovery in progress on this device: the vault being recovered and the
 * new phrase (encrypted) that trusted people are asked to approve.
 */
export interface StoredRecovery {
  vault: string;
  keystore: EncryptedKeystore;
  /** Hex sha256 of the new public key. */
  keyHash: string;
}

export function loadRecovery(): StoredRecovery | null {
  try {
    const raw = localStorage.getItem(RECOVERY_STORAGE_KEY);
    if (!raw) return null;
    const r = JSON.parse(raw) as Partial<StoredRecovery>;
    if (!r || typeof r.vault !== "string" || typeof r.keyHash !== "string" || r.keystore?.version !== 1) return null;
    return { vault: r.vault, keystore: r.keystore, keyHash: r.keyHash };
  } catch {
    return null;
  }
}

export function saveRecovery(r: StoredRecovery): boolean {
  try {
    localStorage.setItem(RECOVERY_STORAGE_KEY, JSON.stringify(r));
    return true;
  } catch {
    return false;
  }
}

export function clearRecovery(): void {
  try {
    localStorage.removeItem(RECOVERY_STORAGE_KEY);
  } catch {
    /* storage unavailable */
  }
}

export function loadCachedInfo(): RelayerInfo | null {
  try {
    const raw = localStorage.getItem(INFO_STORAGE_KEY);
    if (!raw) return null;
    const i = JSON.parse(raw) as Partial<RelayerInfo>;
    if (
      !i ||
      typeof i.rpcUrl !== "string" ||
      typeof i.networkPassphrase !== "string" ||
      typeof i.factory !== "string" ||
      typeof i.relayer !== "string" ||
      typeof i.explorer !== "string" ||
      !i.tokens ||
      typeof i.tokens.XLM !== "string" ||
      typeof i.tokens.USDC !== "string"
    ) {
      return null;
    }
    return i as RelayerInfo;
  } catch {
    return null;
  }
}

export function saveCachedInfo(info: RelayerInfo): void {
  try {
    localStorage.setItem(INFO_STORAGE_KEY, JSON.stringify(info));
  } catch {
    /* storage unavailable */
  }
}
