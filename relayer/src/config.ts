import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import type { RelayerFeatures, TokenSymbol } from "@kikko/sdk";

/** Public contract ids written by `npm run deploy:testnet`. */
export interface Deployment {
  network: string;
  networkPassphrase: string;
  rpcUrl: string;
  explorer: string;
  relayer: string;
  factory: string;
  /**
   * Factories of earlier deployments. Their vaults still belong to their
   * owners; the relayer only sponsors moving their funds into a current vault.
   */
  legacyFactories?: string[];
  accountWasmHash: string;
  tokens: Record<TokenSymbol, string>;
  usdcIssuer: string;
  /** Issuer of each classic asset behind a token (none for XLM). */
  issuers?: Partial<Record<TokenSymbol, string>>;
  /** Present once the factory can deploy treasuries. */
  treasuryWasmHash?: string;
  /** The signed-records registry, when deployed. */
  records?: string;
  /** The XLM/USDC swap pool (token A is XLM, token B is USDC), when deployed. */
  swap?: string;
  /**
   * The Chainlink price feed the swap pool trades at, and its ids for the USD
   * prices of XLM and USDC (hex), plus EURC when the feed has it.
   */
  priceFeed?: { contract: string; XLM: string; USDC: string; EURC?: string };
  /** Optional contract features of this deployment; all off when missing. */
  features?: Partial<RelayerFeatures>;
  /** The vault the relayer's x402 demo resource is paid to. */
  x402?: { payTo?: string };
}

export function featuresOf(d: Deployment): RelayerFeatures {
  return {
    agents: d.features?.agents === true,
    treasury: d.features?.treasury === true && !!d.treasuryWasmHash,
    records: d.features?.records === true && !!d.records,
    swap: d.features?.swap === true && !!d.swap,
    plans: d.features?.plans === true,
  };
}

export const DEPLOYMENT_FILE = fileURLToPath(
  new URL("../../deployments/testnet.json", import.meta.url),
);

export function loadDeployment(): Deployment {
  if (process.env.KIKKO_DEPLOYMENT) return JSON.parse(process.env.KIKKO_DEPLOYMENT);
  return JSON.parse(readFileSync(DEPLOYMENT_FILE, "utf8"));
}

export function loadRelayerKey(): Keypair {
  const secret = process.env.RELAYER_SECRET;
  if (!secret) throw new Error("RELAYER_SECRET is not set (see relayer/.env.example)");
  return Keypair.fromSecret(secret);
}
