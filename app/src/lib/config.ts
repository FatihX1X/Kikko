import { RelayerClient, type RelayerInfo, type SwapPair, type TokenSymbol } from "@kikko/sdk";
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
  /** Hashes of the vault code this app knows: the current one, and an announced next one. */
  vaultCode: [deployment.accountWasmHash, (deployment as { nextAccountWasmHash?: string }).nextAccountWasmHash].filter(
    (h): h is string => !!h,
  ),
  /** The last code vaults of an earlier deployment can take, and their factories. */
  legacyVaultCode: (deployment as { legacyVaultCode?: string }).legacyVaultCode,
  legacyFactories: (deployment as { legacyFactories?: string[] }).legacyFactories ?? [],
  tokens: deployment.tokens as Record<TokenSymbol, string>,
  usdcIssuer: deployment.usdcIssuer,
  /** Issuers of the classic assets behind the tokens (none for XLM). */
  issuers: { USDC: deployment.usdcIssuer, ...((deployment as { issuers?: Partial<Record<TokenSymbol, string>> }).issuers ?? {}) },
  explorer: deployment.explorer,
  /** The signed-records registry, when this deployment has one. */
  records: (deployment as { records?: string }).records,
  /** The swap pool of each pair, when this deployment has them. */
  pools: (deployment as { pools?: Partial<Record<SwapPair, string>> }).pools,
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
    issuers: { ...PINNED.issuers },
    explorer: PINNED.explorer,
    // The pools receive what you swap, and the registry is what you sign for:
    // never take their addresses from the relayer.
    pools: PINNED.pools,
    records: PINNED.records,
  };
}

/** True when the relayer reports a different network or factory than this app was built for. */
export function infoDisagrees(i: RelayerInfo): boolean {
  return i.factory !== PINNED.factory || i.networkPassphrase !== PINNED.networkPassphrase;
}

/**
 * Settings to run on when the Kikko service cannot be reached and none were
 * remembered: everything comes from the pinned deployment, so balances can be
 * read and funds withdrawn straight on Stellar.
 */
export function offlineInfo(): RelayerInfo {
  const d = deployment as typeof deployment & { features?: Partial<RelayerInfo["features"]> };
  return pinInfo({
    network: deployment.network,
    networkPassphrase: PINNED.networkPassphrase,
    rpcUrl: PINNED.rpcUrl,
    relayer: PINNED.relayer,
    factory: PINNED.factory,
    accountWasmHash: deployment.accountWasmHash,
    tokens: { ...PINNED.tokens },
    usdcIssuer: PINNED.usdcIssuer,
    issuers: { ...PINNED.issuers },
    explorer: PINNED.explorer,
    records: PINNED.records,
    pools: PINNED.pools,
    features: {
      agents: d.features?.agents === true,
      treasury: d.features?.treasury === true,
      records: d.features?.records === true,
      swap: d.features?.swap === true,
      plans: d.features?.plans === true,
    },
  });
}
