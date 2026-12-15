import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import type { TokenSymbol } from "@kikko/sdk";

/** Public contract ids written by `npm run deploy:testnet`. */
export interface Deployment {
  network: string;
  networkPassphrase: string;
  rpcUrl: string;
  explorer: string;
  relayer: string;
  factory: string;
  accountWasmHash: string;
  tokens: Record<TokenSymbol, string>;
  usdcIssuer: string;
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
