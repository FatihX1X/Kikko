import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  decryptSecret,
  encryptSecret,
  fromBase64,
  generateMnemonic,
  keyHash,
  keypairFromMnemonic,
  openPhrase,
  sealPhrase,
  assertEntriesMatch,
  prepareSignatures,
  toBase64,
  toHex,
  type HealthResponse,
  type PqKeypair,
  type RelayerInfo,
} from "@kikko/sdk";
import { infoDisagrees, offlineInfo, pinInfo, relayer } from "./lib/config";
import { isCurrentVault, offeredVaultCode, readOnChainKeyHash, verifyVaultOnChain } from "./lib/chainRead";
import { actionContext, signOwnerAction } from "./lib/signing";
import { parseVerifyHash, VERIFY_HASH } from "./lib/verify";
import { parsePayHash, type PayRequest, type PayRoute } from "./lib/payment";
import { parseRecoverHash, type RecoverRoute } from "./lib/security";
import { createPasskey, passkeySecret, passwordFromSecret, PasskeyError, type PasskeyUnlock } from "./lib/passkey";
import { watchIdle } from "./lib/idle";
import { forgetApps, waitingApp } from "./lib/apps";
import { errorMessage, isAmbiguousSubmitError, isNetworkError, nextPaint, sleep, withRetry } from "./lib/format";
import {
  clearVault,
  loadCachedInfo,
  loadVault,
  saveCachedInfo,
  saveVault,
  type StoredVault,
} from "./lib/storage";

export type Screen =
  | "home"
  | "send"
  | "receive"
  | "deposit"
  | "migrate"
  | "settings"
  | "treasury"
  | "records"
  | "swap"
  | "create"
  /** Quick setup: a vault protected by a passkey, no phrase to write down. */
  | "quick"
  | "restore"
  /** Public page that explains Kikko, in a simple and a detailed version. Opened by `#/how`. */
  | "how"
  /** Public page: use the vault from Claude through an agent key. Opened by `#/claude`. */
  | "claude"
  /** Public page: pay for a web page with x402. Opened by `#/x402`. */
  | "x402"
  /** Another web app asks for something, in the window it opened; on its own, a page about it. Opened by `#/apps`. */
  | "apps"
  /** Claude asks to connect: the Allow screen, opened by `#/connect?req=…` from the sign-in. */
  | "connect"
  /** Public page: check who signed a file. Opened by `#/verify` or `#/verify/<hash>`. */
  | "verify"
  /** A payment request opened from a `#/pay/<address>?…` link. */
  | "pay"
  /** Repeating payments and price orders. */
  | "plans"
  /** Withdraw without the Kikko service, paying the network fee yourself. */
  | "direct"
  /** Waiting period, trusted people, passkey and vault updates. */
  | "security"
  /** Lost recovery phrase: get the vault back through trusted people. */
  | "recover"
  /** A trusted person approves a recovery, opened from a `#/recover/<vault>/<key>` link. */
  | "approve";

/** True when the address bar points at the verification page. */
function onVerifyHash(): boolean {
  return typeof window !== "undefined" && parseVerifyHash(window.location.hash) !== null;
}

/** The payment request in the address bar, if any. */
function payRoute(): PayRoute | null {
  return typeof window === "undefined" ? null : parsePayHash(window.location.hash);
}

/** The recovery approval request in the address bar, if any. */
function recoverRoute(): RecoverRoute | null {
  return typeof window === "undefined" ? null : parseRecoverHash(window.location.hash);
}

/** The sealed sign-in request in a `#/connect?req=…` link, if any. */
export function connectRequest(): string | null {
  if (typeof window === "undefined" || !window.location.hash.startsWith("#/connect?")) return null;
  return new URLSearchParams(window.location.hash.slice("#/connect?".length)).get("req");
}

const PENDING_CONNECT = "kikko.connect";
const PENDING_CONNECT_MS = 15 * 60_000;

/** Keeps a Claude sign-in request across making or opening a vault in this tab. */
export function rememberConnect(req: string | null) {
  try {
    if (req) sessionStorage.setItem(PENDING_CONNECT, JSON.stringify({ req, at: Date.now() }));
    else sessionStorage.removeItem(PENDING_CONNECT);
  } catch {
    // Private mode: the person can start again from Claude.
  }
}
function pendingConnect(): string | null {
  try {
    const raw = sessionStorage.getItem(PENDING_CONNECT);
    if (!raw) return null;
    const { req, at } = JSON.parse(raw) as { req: string; at: number };
    return Date.now() - at < PENDING_CONNECT_MS ? req : null;
  } catch {
    return null;
  }
}

const PENDING_RETURN = "kikko.return";

/** The page to come back to once a vault is made or restored in this tab. */
export function rememberReturn(screen: "x402") {
  try {
    sessionStorage.setItem(PENDING_RETURN, screen);
  } catch {
    // Private mode: home links there too.
  }
}
function takeReturn(): Screen | null {
  try {
    const screen = sessionStorage.getItem(PENDING_RETURN);
    sessionStorage.removeItem(PENDING_RETURN);
    return screen === "x402" ? screen : null;
  } catch {
    return null;
  }
}

/** Public pages with their own address. */
const PAGE_HASHES: Partial<Record<Screen, string>> = { how: "#/how", claude: "#/claude", x402: "#/x402", apps: "#/apps" };

/** The address bar's page, without what follows a `?`. */
const hashPage = () => window.location.hash.split("?")[0];

/** The page a link opens, from the address bar. */
function linkedScreen(): Screen | null {
  if (onVerifyHash()) return "verify";
  if (connectRequest()) return "connect";
  if (typeof window !== "undefined") {
    const page = (Object.entries(PAGE_HASHES) as [Screen, string][]).find(([, h]) => h === hashPage());
    if (page) return page[0];
  }
  if (payRoute()) return "pay";
  if (recoverRoute()) return "approve";
  return null;
}

/** The unlocked account. The keypair lives in memory only and is never persisted. */
export interface Session {
  address: string;
  keypair: PqKeypair;
}

/** How a key rotation ended. */
export type RotateResult =
  /** Confirmed: the new key is active and saved on this device. */
  | { status: "done" }
  /** Sent but not confirmed yet. Never sign it again. */
  | { status: "pending"; hash: string }
  /** The reply was lost after sending. The rotation may or may not have happened. */
  | { status: "unknown" };

/** A rotation that is still unconfirmed after this long is treated as failed when the chain shows the old key. */
const PENDING_GRACE_MS = 10 * 60_000;

/**
 * Settles a rotation that was started but never finished on this device, by
 * asking the network which key the vault has now. Keeps the matching keystore.
 */
async function resolveRotation(
  info: RelayerInfo,
  v: StoredVault,
  password: string,
): Promise<{ vault: StoredVault; mnemonic: string; stillPending: boolean }> {
  if (!v.pendingKeystore || !v.pendingKeyHash) {
    return { vault: v, mnemonic: await decryptSecret(v.keystore, password), stillPending: false };
  }
  let chainHash: string;
  try {
    chainHash = await readOnChainKeyHash(info, v.address);
  } catch {
    throw new Error("Could not check your vault's key on Stellar. Try again in a moment.");
  }
  if (chainHash === v.pendingKeyHash) {
    const mnemonic = await decryptSecret(v.pendingKeystore, password);
    const done: StoredVault = { address: v.address, keystore: v.pendingKeystore };
    saveVault(done);
    return { vault: done, mnemonic, stillPending: false };
  }
  const mnemonic = await decryptSecret(v.keystore, password);
  const old = keypairFromMnemonic(mnemonic);
  const oldHash = toHex(keyHash(old.publicKey));
  old.secretKey.fill(0);
  if (chainHash !== oldHash) {
    throw new Error(
      "The key on Stellar matches neither recovery phrase saved on this device. Use Restore with your recovery phrase.",
    );
  }
  // The chain still has the old key. A rotation that was just sent may still land, so wait before dropping it.
  if (v.pendingAt && Date.now() - v.pendingAt < PENDING_GRACE_MS) {
    return { vault: v, mnemonic, stillPending: true };
  }
  // The old key stays, so a passkey that unlocks it still can.
  const cleared: StoredVault = {
    address: v.address,
    keystore: v.keystore,
    ...(v.passkey ? { passkey: v.passkey } : {}),
    ...(v.passkeyOnly ? { passkeyOnly: true } : {}),
  };
  saveVault(cleared);
  return { vault: cleared, mnemonic, stillPending: false };
}

export const NETWORK_MISMATCH_TEXT =
  "This Kikko service points to a different network than this app. Sending and moving funds are turned off.";

export type VaultStage = "derive" | "encrypt" | "deploy" | "passkey" | "save" | "backup";

export const vaultStageLabel: Record<VaultStage, string> = {
  derive: "Deriving your post-quantum key…",
  encrypt: "Encrypting the recovery phrase on this device…",
  deploy: "Creating your post-quantum vault on Stellar…",
  passkey: "Waiting for your passkey…",
  save: "Finishing up…",
  backup: "Storing a sealed copy on your vault…",
};

interface AppState {
  /** Relayer info with the chain settings replaced by the ones pinned at build time. */
  info: RelayerInfo | null;
  /** True when the relayer reports a different network or factory than this app was built for. */
  networkMismatch: boolean;
  infoError: string | null;
  reloadInfo: () => void;
  /** True when the relayer cannot be reached and cached info is in use (read-only mode). */
  offline: boolean;
  /** Latest /api/health reply, or null when unknown (older relayer, offline). */
  health: HealthResponse | null;

  vault: StoredVault | null;
  session: Session | null;

  screen: Screen;
  go: (screen: Screen) => void;

  /** The payment request opened from a link: null when none, `invalid` when the link is broken. */
  payRoute: PayRoute | null;
  /** Filled into the Send screen once, when paying a request from the vault. */
  sendPrefill: PayRequest | null;
  /** Opens Send filled in with `req`. */
  payFromVault: (req: PayRequest) => void;
  /** Called by Send once it has used the prefill. */
  clearSendPrefill: () => void;
  /** The recovery approval request opened from a link, if any. */
  recoverRoute: RecoverRoute | null;

  /** Decrypts the keystore and keeps the keypair in memory. */
  unlock: (password: string) => Promise<void>;
  /** Unlocks with the passkey set up on this device. */
  unlockWithPasskey: () => Promise<void>;
  /** Checks the password, creates a passkey and lets it unlock this vault on this device. */
  enablePasskey: (password: string) => Promise<void>;
  /** Stops unlocking with a passkey on this device. */
  disablePasskey: () => void;
  /**
   * Asks for any Kikko passkey, reads its vault's on-chain backup and opens
   * it. The caller then saves it with `createVault` and a new password.
   */
  openPasskeyBackup: () => Promise<{ address: string; mnemonic: string; passkey: PasskeyUnlock }>;
  lock: () => void;
  /** Removes the keystore from this browser. */
  forget: () => void;
  /**
   * Derives the key from `mnemonic`, deploys the vault (unless `knownAddress`
   * is given, e.g. after a lookup), stores the encrypted phrase and unlocks.
   */
  createVault: (
    mnemonic: string,
    password: string,
    opts?: { knownAddress?: string; onStage?: (s: VaultStage) => void; passkey?: PasskeyUnlock; passkeyOnly?: boolean },
  ) => Promise<string>;
  /**
   * Quick setup: makes a phrase, deploys the vault, creates a passkey for it
   * and locks everything with that passkey, no password. Then stores the
   * sealed phrase on the vault so the passkey can restore it elsewhere.
   */
  quickCreateVault: (onStage?: (s: VaultStage) => void) => Promise<{ address: string; backedUp: boolean }>;
  /**
   * After Kikko was redeployed: opens the vault this key has in the current
   * deployment and uses it on this device from now on.
   */
  moveToCurrentVault: () => Promise<string>;
  /** Opens the recovery phrase with the passkey set up on this device. */
  revealWithPasskey: () => Promise<string>;
  /** Passkey-only vault: adds a password, after which it works like any vault. */
  addPassword: (password: string) => Promise<void>;
  /** Re-checks the password, rotates the on-chain key and swaps the keystore. */
  rotateKey: (newMnemonic: string, password: string, onStage?: (s: string) => void) => Promise<RotateResult>;
}

const Ctx = createContext<AppState | null>(null);

export function useApp(): AppState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useApp must be used inside AppProvider");
  return v;
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [info, setInfo] = useState<RelayerInfo | null>(null);
  const [networkMismatch, setNetworkMismatch] = useState(false);
  const [infoError, setInfoError] = useState<string | null>(null);
  const [infoNonce, setInfoNonce] = useState(0);
  const [offline, setOffline] = useState(false);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [vault, setVault] = useState<StoredVault | null>(() => loadVault());
  const [session, setSessionState] = useState<Session | null>(null);
  const [screen, setScreen] = useState<Screen>(() => linkedScreen() ?? "home");
  const [pay, setPay] = useState<PayRoute | null>(() => payRoute());
  const [sendPrefill, setSendPrefill] = useState<PayRequest | null>(null);
  const [recover, setRecover] = useState<RecoverRoute | null>(() => recoverRoute());
  const sessionRef = useRef<Session | null>(null);
  const offlineRef = useRef(false);
  const busyRef = useRef(false);

  /** Replaces the unlocked session and wipes the old secret key from memory. */
  const setSession = useCallback((next: Session | null) => {
    const old = sessionRef.current;
    sessionRef.current = next;
    if (old && old !== next) old.keypair.secretKey.fill(0);
    setSessionState(next);
  }, []);

  const markOffline = useCallback((v: boolean) => {
    offlineRef.current = v;
    setOffline(v);
  }, []);

  /** Stores what the relayer says, but only ever uses the pinned chain settings. */
  const applyInfo = useCallback((i: RelayerInfo) => {
    setNetworkMismatch(infoDisagrees(i));
    setInfo(pinInfo(i));
  }, []);

  useEffect(() => {
    let cancelled = false;
    setInfoError(null);
    withRetry(() => relayer.info())
      .then((i) => {
        if (cancelled) return;
        saveCachedInfo(i);
        applyInfo(i);
        markOffline(false);
      })
      .catch((e) => {
        if (cancelled) return;
        // Without the service we can still show balances if we remember its settings.
        const cached = loadCachedInfo() ?? (loadVault() ? offlineInfo() : null);
        if (cached) {
          applyInfo(cached);
          markOffline(true);
        } else {
          setInfoError(errorMessage(e));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [infoNonce, markOffline, applyInfo]);

  // Service health: testnet reset, paused sponsorship, and coming back online.
  useEffect(() => {
    if (!info) return;
    let cancelled = false;
    const tick = async () => {
      if (document.visibilityState !== "visible") return;
      try {
        const h = await relayer.health();
        if (cancelled) return;
        setHealth(h);
        if (offlineRef.current) {
          try {
            const fresh = await relayer.info();
            if (cancelled) return;
            saveCachedInfo(fresh);
            applyInfo(fresh);
          } catch {
            /* keep the cached info */
          }
          markOffline(false);
        }
      } catch (e) {
        if (cancelled) return;
        if (isNetworkError(e)) {
          markOffline(true);
          setHealth(null);
        }
        // Any other error (e.g. an older relayer without /api/health) is ignored.
      }
    };
    void tick();
    const id = window.setInterval(() => void tick(), 20_000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [info === null, markOffline]); // eslint-disable-line react-hooks/exhaustive-deps

  // A verification or payment link opened or typed while the app is running switches to
  // that page; going back past it returns home.
  useEffect(() => {
    const onHash = () => {
      const linked = linkedScreen();
      if (linked === "pay") setPay(payRoute());
      if (linked === "approve") setRecover(recoverRoute());
      setScreen((cur) => linked ?? (cur === "verify" || cur === "pay" || cur === "approve" || cur === "connect" || cur in PAGE_HASHES ? "home" : cur));
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  // Leaving a linked page in the app (back link, lock, ...) drops its link from the address bar.
  useEffect(() => {
    const linked = linkedScreen();
    if (linked && screen !== linked) {
      window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
    }
  }, [screen]);

  // Another app's request, or a Claude sign-in, that waited for a vault to be made or unlocked comes back.
  useEffect(() => {
    if (!session || screen !== "home") return;
    if (waitingApp()) {
      go("apps");
      return;
    }
    const req = pendingConnect();
    if (!req || connectRequest()) {
      const back = takeReturn();
      if (back) go(back);
      return;
    }
    window.history.pushState(window.history.state, "", `#/connect?req=${encodeURIComponent(req)}`);
    setScreen("connect");
  }, [session, screen]);

  const payFromVault = useCallback((req: PayRequest) => {
    setSendPrefill(req);
    setScreen("send");
    window.scrollTo({ top: 0 });
  }, []);

  const clearSendPrefill = useCallback(() => setSendPrefill(null), []);

  const go = useCallback((s: Screen) => {
    // Give the verification page its own address, so it can be shared and the back button works.
    if (s === "verify" && !onVerifyHash()) window.history.pushState(window.history.state, "", VERIFY_HASH);
    const page = PAGE_HASHES[s];
    if (page && hashPage() !== page) window.history.pushState(window.history.state, "", page);
    setScreen(s);
    window.scrollTo({ top: 0 });
  }, []);

  const unlock = useCallback(
    async (password: string) => {
      if (!vault) throw new Error("No vault on this device");
      let mnemonic: string;
      let current = vault;
      if (vault.pendingKeystore) {
        // A key rotation was started but never finished here: keep whichever key the chain has.
        if (!info) throw new Error("Not connected yet. Try again in a moment.");
        const r = await resolveRotation(info, vault, password);
        mnemonic = r.mnemonic;
        current = r.vault;
        setVault(r.vault);
      } else {
        mnemonic = await decryptSecret(vault.keystore, password);
      }
      await nextPaint();
      const keypair = keypairFromMnemonic(mnemonic);
      setSession({ address: current.address, keypair });
    },
    [vault, info, setSession],
  );

  const unlockWithPasskey = useCallback(async () => {
    if (!vault) throw new Error("No vault on this device");
    if (!vault.passkey) throw new Error("No passkey is set up on this device");
    if (vault.pendingKeystore) {
      throw new Error("A key change was not finished on this device. Unlock with your password this time.");
    }
    const { secret } = await passkeySecret(vault.passkey.credentialId);
    let mnemonic: string;
    try {
      mnemonic = await openPhrase(fromBase64(vault.passkey.sealed), secret);
    } finally {
      secret.fill(0);
    }
    await nextPaint();
    const keypair = keypairFromMnemonic(mnemonic);
    setSession({ address: vault.address, keypair });
  }, [vault, setSession]);

  const enablePasskey = useCallback(
    async (password: string) => {
      if (!vault || !session) throw new Error("Unlock your vault first");
      if (vault.pendingKeystore) throw new Error("Finish the key change first");
      const mnemonic = await decryptSecret(vault.keystore, password);
      const { secret, credentialId } = await createPasskey(vault.address);
      let sealed: Uint8Array;
      try {
        sealed = await sealPhrase(mnemonic, secret);
      } finally {
        secret.fill(0);
      }
      const next: StoredVault = { ...vault, passkey: { credentialId, sealed: toBase64(sealed) } };
      if (!saveVault(next)) throw new Error("This browser refused to save the passkey setting");
      setVault(next);
    },
    [vault, session],
  );

  const disablePasskey = useCallback(() => {
    // A passkey-only vault has nothing else to unlock it with.
    if (!vault?.passkey || vault.passkeyOnly) return;
    const next: StoredVault = { ...vault };
    delete next.passkey;
    saveVault(next);
    setVault(next);
  }, [vault]);

  const openPasskeyBackup = useCallback<AppState["openPasskeyBackup"]>(async () => {
    const { secret, credentialId, userHandle } = await passkeySecret();
    try {
      const address = userHandle ?? "";
      if (!/^C[A-Z2-7]{55}$/.test(address)) {
        throw new PasskeyError("This passkey was not made for a Kikko vault. Choose the passkey you set up in Kikko.");
      }
      const { data } = await relayer.backup(address);
      if (!data) {
        throw new PasskeyError(
          "This vault has no passkey backup on Stellar. Restore it with your 24 words, or with your trusted people.",
        );
      }
      const sealed = fromBase64(data);
      const mnemonic = await openPhrase(sealed, secret);
      return { address, mnemonic, passkey: { credentialId, sealed: data } };
    } finally {
      secret.fill(0);
    }
  }, []);

  const lock = useCallback(() => {
    setSession(null);
    setScreen("home");
  }, [setSession]);

  // An unlocked vault left alone locks itself, except in the middle of a key change.
  const unlocked = session !== null;
  useEffect(() => {
    if (!unlocked) return;
    return watchIdle(() => {
      if (!busyRef.current) lock();
    });
  }, [unlocked, lock]);

  const forget = useCallback(() => {
    clearVault();
    forgetApps();
    setVault(null);
    setSession(null);
    setScreen("home");
  }, [setSession]);

  const createVault = useCallback<AppState["createVault"]>(
    async (mnemonic, password, opts) => {
      const onStage = opts?.onStage;
      onStage?.("derive");
      await nextPaint();
      const keypair = keypairFromMnemonic(mnemonic);
      let handedOver = false;
      try {
        if (!info) throw new Error("Not connected to the Kikko service yet. Try again in a moment.");

        onStage?.("encrypt");
        await nextPaint();
        const keystore = await encryptSecret(mnemonic, password);

        let address = opts?.knownAddress;
        // A passkey made before Kikko was redeployed still names the earlier vault.
        if (address && !(await isCurrentVault(info, address))) address = undefined;
        if (!address) {
          if (networkMismatch) throw new Error(NETWORK_MISMATCH_TEXT);
          onStage?.("deploy");
          await offeredVaultCode(info);
          const res = await relayer.deploy(keypair.publicKey);
          address = res.address;
        }

        // Never trust the service's answer: the vault must exist on-chain and be owned by this key.
        await verifyVaultOnChain(info, address, keypair.publicKey);

        onStage?.("save");
        const stored: StoredVault = {
          address,
          keystore,
          ...(opts?.passkey ? { passkey: opts.passkey } : {}),
          ...(opts?.passkey && opts.passkeyOnly ? { passkeyOnly: true } : {}),
        };
        saveVault(stored); // if the browser refuses, the vault still works until this tab closes
        setVault(stored);
        setSession({ address, keypair });
        handedOver = true;
        return address;
      } finally {
        if (!handedOver) keypair.secretKey.fill(0);
      }
    },
    [info, networkMismatch, setSession],
  );

  const quickCreateVault = useCallback<AppState["quickCreateVault"]>(
    async (onStage) => {
      if (!info) throw new Error("Not connected to the Kikko service yet. Try again in a moment.");
      if (networkMismatch) throw new Error(NETWORK_MISMATCH_TEXT);
      if (offlineRef.current) throw new Error("The Kikko service is unavailable right now. Try again in a moment.");
      const mnemonic = generateMnemonic();
      onStage?.("derive");
      await nextPaint();
      const publicKey = keypairFromMnemonic(mnemonic);
      let address: string;
      try {
        onStage?.("deploy");
        await offeredVaultCode(info);
        address = (await relayer.deploy(publicKey.publicKey)).address;
        await verifyVaultOnChain(info, address, publicKey.publicKey);
      } finally {
        publicKey.secretKey.fill(0);
      }
      onStage?.("passkey");
      const { secret, credentialId } = await createPasskey(address);
      let sealed: string;
      let password: string;
      try {
        sealed = toBase64(await sealPhrase(mnemonic, secret));
        password = await passwordFromSecret(secret);
      } finally {
        secret.fill(0);
      }
      await createVault(mnemonic, password, { knownAddress: address, onStage, passkey: { credentialId, sealed }, passkeyOnly: true });
      onStage?.("backup");
      await nextPaint();
      const keypair = keypairFromMnemonic(mnemonic);
      let backedUp = false;
      try {
        await signOwnerAction({ relayer, action: { type: "setBackup", account: address, data: sealed }, signer: address, keypair, info });
        backedUp = true;
      } catch {
        // The vault works without it; Security offers the backup again.
      } finally {
        keypair.secretKey.fill(0);
      }
      return { address, backedUp };
    },
    [info, networkMismatch, createVault],
  );

  const moveToCurrentVault = useCallback(async () => {
    if (!info || !vault || !session) throw new Error("Unlock your vault first");
    if (networkMismatch) throw new Error(NETWORK_MISMATCH_TEXT);
    if (vault.pendingKeystore) throw new Error("Finish the key change first: lock your vault and unlock it again.");
    // Replacing the session wipes its key, so the new one gets its own copy.
    const keypair = { publicKey: session.keypair.publicKey.slice(), secretKey: session.keypair.secretKey.slice() };
    try {
      await offeredVaultCode(info);
      const { address } = await relayer.deploy(keypair.publicKey);
      await verifyVaultOnChain(info, address, keypair.publicKey);
      const next: StoredVault = { ...vault, address };
      saveVault(next);
      setVault(next);
      setSession({ address, keypair });
      return address;
    } catch (e) {
      keypair.secretKey.fill(0);
      throw e;
    }
  }, [info, vault, session, networkMismatch, setSession]);

  const revealWithPasskey = useCallback(async () => {
    if (!vault?.passkey) throw new Error("No passkey is set up on this device");
    const { secret } = await passkeySecret(vault.passkey.credentialId);
    try {
      return await openPhrase(fromBase64(vault.passkey.sealed), secret);
    } finally {
      secret.fill(0);
    }
  }, [vault]);

  const addPassword = useCallback(
    async (password: string) => {
      if (!vault?.passkeyOnly) throw new Error("This vault already has a password");
      const mnemonic = await revealWithPasskey();
      const keystore = await encryptSecret(mnemonic, password);
      const next: StoredVault = { ...vault, keystore };
      delete next.passkeyOnly;
      if (!saveVault(next)) throw new Error("This browser refused to save the password");
      setVault(next);
    },
    [vault, revealWithPasskey],
  );

  const rotateKey = useCallback<AppState["rotateKey"]>(
    async (newMnemonic, password, onStage) => {
      if (!vault || !session || !info) throw new Error("Unlock your vault first");
      if (networkMismatch) throw new Error(NETWORK_MISMATCH_TEXT);
      if (offlineRef.current) throw new Error("The sponsor service is unavailable right now. Try again later.");
      if (busyRef.current) throw new Error("A key rotation is already in progress");
      busyRef.current = true;
      let newKeypair: PqKeypair | null = null;
      let adopted = false;
      try {
        // Proves the user knows the password before anything irreversible happens.
        onStage?.("Checking your password…");
        await decryptSecret(vault.keystore, password);

        let base = vault;
        let signer = session;
        if (vault.pendingKeystore) {
          // An earlier rotation was never settled. Find out what the chain has before starting another.
          onStage?.("Checking your earlier key change…");
          const r = await resolveRotation(info, vault, password);
          if (r.stillPending) {
            throw new Error(
              "Your earlier key change may still be confirming. Wait a minute, check the activity list, then try again.",
            );
          }
          base = r.vault;
          setVault(r.vault);
          if (r.vault.keystore !== vault.keystore) {
            // The earlier rotation did land: the new key is the one that signs now.
            signer = { address: session.address, keypair: keypairFromMnemonic(r.mnemonic) };
            setSession(signer);
          }
        }

        onStage?.("Deriving the new key…");
        await nextPaint();
        newKeypair = keypairFromMnemonic(newMnemonic);
        const newKeystore = await encryptSecret(newMnemonic, password);
        const newHash = toHex(keyHash(newKeypair.publicKey));

        // Save the new keystore next to the old one BEFORE the key changes on-chain,
        // so a crash or lost reply can never leave the vault without a matching phrase.
        const withPending: StoredVault = {
          ...base,
          pendingKeystore: newKeystore,
          pendingKeyHash: newHash,
          pendingAt: Date.now(),
        };
        if (!saveVault(withPending)) {
          throw new Error("This browser would not save your data, so the key was not changed. Nothing happened.");
        }
        setVault(withPending);
        const dropPending = () => {
          saveVault(base);
          setVault(base);
        };

        onStage?.("Signing with your current key and rotating on Stellar…");
        const action = {
          type: "rotate" as const,
          account: signer.address,
          newPublicKey: toBase64(newKeypair.publicKey),
        };
        let signed: string[];
        try {
          const prep = await relayer.prepare(action);
          // Never sign what a relayer hands over unread: it must be this key change and nothing else.
          assertEntriesMatch(prep.authEntries, action, actionContext(info));
          signed = await prepareSignatures(prep, signer.address, signer.keypair, info.networkPassphrase);
        } catch (e) {
          dropPending(); // nothing was signed or sent yet
          throw e;
        }

        let res;
        try {
          res = await relayer.submit(action, signed);
        } catch (e) {
          if (isAmbiguousSubmitError(e)) {
            // Sent, reply lost. Keep both keystores; the next unlock settles it from the chain.
            return { status: "unknown" };
          }
          dropPending(); // explicitly refused: the key did not change
          throw e;
        }

        const finalize = () => {
          const stored: StoredVault = { address: signer.address, keystore: newKeystore };
          saveVault(stored);
          setVault(stored);
          adopted = true;
          setSession({ address: signer.address, keypair: newKeypair! });
        };

        if (!res.pending) {
          // The old phrase no longer controls the account: replace it right away.
          finalize();
          return { status: "done" };
        }

        // Sent but not confirmed in time: look at the chain for a short while, never sign again.
        onStage?.("Submitted. Waiting for confirmation…");
        for (let i = 0; i < 10; i++) {
          await sleep(3000);
          try {
            if ((await readOnChainKeyHash(info, signer.address)) === newHash) {
              finalize();
              return { status: "done" };
            }
          } catch {
            /* keep waiting */
          }
        }
        return { status: "pending", hash: res.hash };
      } finally {
        if (!adopted) newKeypair?.secretKey.fill(0);
        busyRef.current = false;
      }
    },
    [vault, session, info, networkMismatch, setSession],
  );

  const value = useMemo<AppState>(
    () => ({
      info,
      networkMismatch,
      infoError,
      reloadInfo: () => setInfoNonce((n) => n + 1),
      offline,
      health,
      vault,
      session,
      screen,
      go,
      payRoute: pay,
      sendPrefill,
      payFromVault,
      clearSendPrefill,
      recoverRoute: recover,
      unlock,
      unlockWithPasskey,
      enablePasskey,
      disablePasskey,
      openPasskeyBackup,
      lock,
      forget,
      createVault,
      quickCreateVault,
      moveToCurrentVault,
      revealWithPasskey,
      addPassword,
      rotateKey,
    }),
    [
      info,
      networkMismatch,
      infoError,
      offline,
      health,
      vault,
      session,
      screen,
      go,
      pay,
      sendPrefill,
      payFromVault,
      clearSendPrefill,
      recover,
      unlock,
      unlockWithPasskey,
      enablePasskey,
      disablePasskey,
      openPasskeyBackup,
      lock,
      forget,
      createVault,
      quickCreateVault,
      moveToCurrentVault,
      revealWithPasskey,
      addPassword,
      rotateKey,
    ],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
