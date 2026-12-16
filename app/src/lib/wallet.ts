import { PINNED } from "./config";

// Stellar Wallets Kit v2 is loaded on demand: it is only needed when a user
// connects a classic Stellar account (Deposit / Move account).
type Kit = typeof import("@creit.tech/stellar-wallets-kit/sdk").StellarWalletsKit;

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
          ...types.SwkAppDarkTheme,
          background: "#0e131b",
          "background-secondary": "#131a24",
          primary: "#6ef3c5",
          "primary-foreground": "#04110c",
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
  try {
    const { signedTxXdr } = await kit.signTransaction(xdrBase64, { networkPassphrase, address });
    return signedTxXdr;
  } catch (e) {
    throw new Error(walletSignError(e));
  }
}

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
  if (/please set the wallet first/i.test(msg)) {
    return "Your wallet is no longer connected. Choose \"Use a different wallet\" and connect it again.";
  }
  if (/reject|denied|declined|cancel/i.test(msg)) {
    return "The request was declined in your wallet. Nothing was moved.";
  }
  return msg || "Your wallet could not sign the transaction.";
}
