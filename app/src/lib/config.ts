import { RelayerClient, type RelayerInfo } from "@kikko/sdk";
import deployment from "../../../deployments/testnet.json";

// `import.meta.env` only exists under Vite; keep this module importable from Node scripts.
const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;

export const RELAYER_URL: string = env?.VITE_RELAYER_URL || "http://localhost:8787";

export const relayer = new RelayerClient(RELAYER_URL);

export const HORIZON_URL = "https://horizon-testnet.stellar.org";
export const FRIENDBOT_URL = "https://friendbot.stellar.org";

/** localStorage key holding the encrypted recovery phrase and account address. */
export const VAULT_STORAGE_KEY = "kikko.keystore";
/** localStorage key holding the last good relayer info (lets the app render offline). */
export const INFO_STORAGE_KEY = "kikko.info";

/**
 * Chain settings pinned at build time from deployments/testnet.json. The app
 * signs, reads the chain and builds transactions with these values, never with
 * whatever the relayer reports.
 */
export const PINNED = {
  networkPassphrase: deployment.networkPassphrase,
  rpcUrl: deployment.rpcUrl,
  factory: deployment.factory,
  tokens: { XLM: deployment.tokens.XLM, USDC: deployment.tokens.USDC },
  usdcIssuer: deployment.usdcIssuer,
  explorer: deployment.explorer,
  /** The signed-records registry, when this deployment has one. */
  records: (deployment as { records?: string }).records,
  /** The XLM/USDC swap pool, when this deployment has one. */
  swap: (deployment as { swap?: string }).swap,
  /** The fee payer's address. Only used as the source account of read-only simulations. */
  relayer: deployment.relayer,
} as const;

/** The relayer's info with the chain settings replaced by the pinned ones. */
export function pinInfo(i: RelayerInfo): RelayerInfo {
  return {
    ...i,
    networkPassphrase: PINNED.networkPassphrase,
    rpcUrl: PINNED.rpcUrl,
    factory: PINNED.factory,
    tokens: { ...PINNED.tokens },
    usdcIssuer: PINNED.usdcIssuer,
    explorer: PINNED.explorer,
    // The pool receives what you swap: never take its address from the relayer.
    swap: PINNED.swap,
  };
}

/** True when the relayer reports a different network or factory than this app was built for. */
export function infoDisagrees(i: RelayerInfo): boolean {
  return i.factory !== PINNED.factory || i.networkPassphrase !== PINNED.networkPassphrase;
}
