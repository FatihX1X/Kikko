// Writes signatures made by the wallet's signing code to files the contract
// tests read, so the Rust test suite proves the on-chain verifiers accept
// exactly what the wallet produces: owner signatures, agent signatures and
// treasury approvals (including how they are encoded as contract values).
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { agentSignatureScVal, treasurySignatureScVal } from "../src/auth.js";
import {
  AGENT_CONTEXT,
  keyHash,
  keypairFromMnemonic,
  keypairFromSeed,
  signPayload,
  toBase64,
  toHex,
  TREASURY_CONTEXT,
} from "../src/keys.js";

const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon " +
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";

const payload = new Uint8Array(32).map((_, i) => i);
const write = (relative: string, lines: string[]) => {
  const out = fileURLToPath(new URL(relative, import.meta.url));
  writeFileSync(out, lines.join("\n") + "\n");
  console.log(`wrote ${out}`);
};

// Owner signature.
const owner = keypairFromMnemonic(MNEMONIC);
write("../../../contracts/pq-account/src/fixtures/wallet_signature.txt", [
  toHex(owner.publicKey),
  toHex(payload),
  toHex(signPayload(payload, owner.secretKey)),
]);

// Agent signature: owner key, agent key, payload, the signature value.
const agent = keypairFromSeed(new Uint8Array(32).fill(7));
write("../../../contracts/pq-account/src/fixtures/agent_signature.txt", [
  toHex(owner.publicKey),
  toHex(agent.publicKey),
  toHex(payload),
  agentSignatureScVal(agent.publicKey, signPayload(payload, agent.secretKey, AGENT_CONTEXT)).toXdr("base64"),
]);

// Treasury approvals from two of three signers.
const signers = [1, 2, 3].map((n) => keypairFromSeed(new Uint8Array(32).fill(n)));
const approvals = signers.slice(0, 2).map((s) => ({
  signer: toHex(keyHash(s.publicKey)),
  signature: toBase64(signPayload(payload, s.secretKey, TREASURY_CONTEXT)),
}));
write("../../../contracts/pq-treasury/src/fixtures/treasury_signature.txt", [
  ...signers.map((s) => toHex(s.publicKey)),
  toHex(payload),
  treasurySignatureScVal(approvals).toXdr("base64"),
]);
