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
      StellarWalletsKit.init({
        modules: defaultModules(),
        network: types.Networks.TESTNET,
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
  const { signedTxXdr } = await kit.signTransaction(xdrBase64, { networkPassphrase, address });
  return signedTxXdr;
}
