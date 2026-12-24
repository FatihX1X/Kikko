import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import type { RelayerFeatures, SwapPair, TokenSymbol } from "@kikko/sdk";

/** Public contract ids written by `npm run deploy:testnet`. */
export interface Deployment {
  network: string;
  networkPassphrase: string;
  rpcUrl: string;
  explorer: string;
  relayer: string;
  factory: string;
  /** The multisig that decides about the factory's changes. The relayer's key is not one of its signers. */
  admin?: string;
  /**
   * Factories of earlier deployments. Their vaults still belong to their
   * owners; the relayer only sponsors moving their funds into a current vault.
   */
  legacyFactories?: string[];
  /** The last code earlier vaults can take, to move past their daily limit (scripts/legacy-code.ts). */
  legacyVaultCode?: string;
  accountWasmHash: string;
  /** Vault code announced on the factory that has not taken effect yet. */
  nextAccountWasmHash?: string;
  tokens: Record<TokenSymbol, string>;
  usdcIssuer: string;
  /** Issuer of each classic asset behind a token (none for XLM). */
  issuers?: Partial<Record<TokenSymbol, string>>;
  /** Present once the factory can deploy treasuries. */
  treasuryWasmHash?: string;
  /** The signed-records registry, when deployed. */
  records?: string;
  /** The swap pool of each pair (the pair's first token is the pool's token A), when deployed. */
  pools?: Partial<Record<SwapPair, string>>;
  /**
   * The Chainlink price feed the swap pools trade at, and its ids for the USD
   * price of each token (hex).
   */
  priceFeed?: { contract: string } & Record<TokenSymbol, string>;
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
    swap: d.features?.swap === true && Object.keys(d.pools ?? {}).length > 0,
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

/**
 * The secret the Claude sign-in's strings are sealed with. It is its own
 * random value, never derived from the fee payer's Ed25519 key: that key's
 * public half is on-chain, so a quantum computer could work the secret out.
 * Null when not set; Kikko for Claude is then off.
 */
export function loadTokenSecret(): Uint8Array | null {
  const text = process.env.CLAUDE_TOKEN_SECRET?.trim();
  if (!text) return null;
  if (text === process.env.RELAYER_SECRET?.trim()) throw new Error("CLAUDE_TOKEN_SECRET must not be the relayer's key");
  const secret = Buffer.from(text, "base64url");
  if (secret.length < 32) throw new Error("CLAUDE_TOKEN_SECRET must be at least 32 random bytes in base64url");
  return secret;
}
