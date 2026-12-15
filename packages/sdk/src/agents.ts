import { StrKey } from "@stellar/stellar-sdk";
import { fromHex, keyHash, keypairFromSeed, toHex, type PqKeypair } from "./keys.js";

const PREFIX = "kikko-agent-1";

/** What an agent program needs to act for a vault. */
export interface AgentKey {
  vault: string;
  seed: Uint8Array;
  keypair: PqKeypair;
  /** Hex id the vault knows the agent by: sha256 of its public key. */
  id: string;
}

/** 32 random bytes: the whole secret of an agent key. */
export function generateAgentSeed(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

/**
 * The text form of an agent key, to hand to the agent program once:
 * `kikko-agent-1:<vault>:<64 hex chars>`. Anyone holding it can spend within
 * the agent's limits until it expires or is revoked.
 */
export function encodeAgentKey(vault: string, seed: Uint8Array): string {
  if (!StrKey.isValidContract(vault)) throw new Error("Invalid vault address");
  if (seed.length !== 32) throw new Error("Agent seed must be 32 bytes");
  return `${PREFIX}:${vault}:${toHex(seed)}`;
}

export function decodeAgentKey(text: string): AgentKey {
  const [prefix, vault, seedHex, extra] = text.trim().split(":");
  if (prefix !== PREFIX || extra !== undefined || !vault || !/^[0-9a-f]{64}$/i.test(seedHex ?? "")) {
    throw new Error("Not a Kikko agent key");
  }
  if (!StrKey.isValidContract(vault)) throw new Error("Invalid vault address in agent key");
  const seed = fromHex(seedHex.toLowerCase());
  const keypair = keypairFromSeed(seed);
  return { vault, seed, keypair, id: toHex(keyHash(keypair.publicKey)) };
}
