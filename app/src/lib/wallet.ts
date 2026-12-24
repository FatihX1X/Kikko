import { PINNED } from "./config";

// Stellar Wallets Kit v2 is loaded on demand: it is only needed when a user
// connects a classic Stellar account (Deposit / Move account).
export type Kit = typeof import("@creit.tech/stellar-wallets-kit/sdk").StellarWalletsKit;

let kitPromise: Promise<Kit> | null = null;

function loadKit(): Promise<Kit> {
  if (!kitPromise) {
    kitPromise = (async () => {
      const [{ StellarWalletsKit }, { defaultModules }, types] = await Promise.all([
        import("@creit.tech/stellar-wallets-kit/sdk"),
        import("@creit.tech/stellar-wallets-kit/modules/utils"),
        import("@creit.tech/stellar-wallets-kit/types"),
      ]);
      const network = PINNED.networkPassphrase as import("@creit.tech/stellar-wallets-kit/types").Networks;
      StellarWalletsKit.init({
        // Some wallets can only sign on the public network. Leave them out of the
        // picker instead of letting the user connect and then fail at signing.
        modules: defaultModules({ filterBy: (m) => !walletUnsupported(m.productId, network) }),
        network,
        theme: {
          ...types.SwkAppLightTheme,
          background: "#fbfcfa",
          "background-secondary": "#f3f5f1",
          "foreground-strong": "#1f2622",
          foreground: "#1f2622",
          "foreground-secondary": "#3a443e",
          primary: "#1a6340",
          "primary-foreground": "#f7faf7",
          border: "#dde2db",
          "border-radius": "6px",
          "font-family": '"Zen Kaku Gothic New", system-ui, sans-serif',
        },
      });
      return StellarWalletsKit;
    })().catch((e) => {
      kitPromise = null;
      throw e;
    });
  }
  return kitPromise;
}

/** Wallet ids (as the kit names them) whose Stellar support only knows the public network. */
const PUBLIC_ONLY_WALLETS = new Set(["metamask"]);
const PUBLIC_PASSPHRASE = "Public Global Stellar Network ; September 2015";

function walletUnsupported(productId: string, networkPassphrase: string): boolean {
  return networkPassphrase !== PUBLIC_PASSPHRASE && PUBLIC_ONLY_WALLETS.has(productId);
}

/** Opens the wallet picker and returns the chosen classic (G...) address. */
export async function connectWallet(): Promise<string> {
  const kit = await loadKit();
  const { address } = await kit.authModal();
  return address;
}

export async function disconnectWallet(): Promise<void> {
  if (!kitPromise) return;
  try {
    await (await kitPromise).disconnect();
  } catch {
    /* already disconnected */
  }
}

/** Asks the connected wallet to sign a transaction envelope (base64 XDR). */
export async function signWithWallet(
  xdrBase64: string,
  address: string,
  networkPassphrase: string,
): Promise<string> {
  const kit = await loadKit();
  await ensureWalletReady(kit, address, networkPassphrase);
  try {
    const { signedTxXdr } = await kit.signTransaction(xdrBase64, { networkPassphrase, address });
    return signedTxXdr;
  } catch (e) {
    throw new Error(walletSignError(e));
  }
}

/**
 * Wallet ids (as the kit names them) that only sign for sites on their allow
 * list, kept per network and account. Access granted at connect time can be
 * gone by the time we sign (the user switched network or account in the
 * wallet), and then the wallet shows the request with signing disabled.
 */
const ALLOW_LIST_WALLETS = new Set(["varial"]);

/**
 * Right before signing: ask the wallet again to let this site in (a no-op when
 * it is already allowed), and check it is still on the same account and network.
 */
export async function ensureWalletReady(kit: Kit, address: string, networkPassphrase: string): Promise<void> {
  let id: string;
  try {
    id = kit.selectedModule.productId;
  } catch (e) {
    throw new Error(walletSignError(e));
  }
  if (!ALLOW_LIST_WALLETS.has(id)) return;

  let current: string;
  try {
    current = (await kit.fetchAddress()).address;
  } catch (e) {
    throw new Error(walletSignError(e));
  }
  if (current !== address) {
    throw new Error(
      `Your wallet is now on a different account (${shortG(current)}). Switch it back to ${shortG(address)}, or choose "Use a different wallet" and connect again.`,
    );
  }

  let walletNetwork: string | undefined;
  try {
    walletNetwork = (await kit.getNetwork()).networkPassphrase;
  } catch {
    return; // the network check is a courtesy; signing still carries the passphrase
  }
  if (walletNetwork && walletNetwork !== networkPassphrase) {
    throw new Error("Your wallet is set to a different Stellar network. Switch it to Testnet and try again.");
  }
}

const shortG = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

/** Turns a wallet's signing failure into a message that says what to do next. */
export function walletSignError(e: unknown): string {
  const msg =
    e instanceof Error
      ? e.message
      : e && typeof e === "object" && typeof (e as { message?: unknown }).message === "string"
        ? (e as { message: string }).message
        : String(e);
  if (/unknown network passphrase|unsupported network|network.*not supported/i.test(msg)) {
    return "This wallet cannot sign on the Stellar test network. Choose \"Use a different wallet\" and connect another Stellar wallet.";
  }
  if (/not connected|request access first|not allowed/i.test(msg)) {
    return "Your wallet is locked or has not allowed this site. Open the wallet, unlock it, connect it to this site, and try again.";
  }
  if (/please set the wallet first/i.test(msg)) {
    return "Your wallet is no longer connected. Choose \"Use a different wallet\" and connect it again.";
  }
  if (/reject|denied|declined|cancel/i.test(msg)) {
    return "The request was declined in your wallet. Nothing was moved.";
  }
  return msg || "Your wallet could not sign the transaction.";
}
