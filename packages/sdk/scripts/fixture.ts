// Writes signatures made by the wallet's signing code to files the contract
// tests read, so the Rust test suite proves the on-chain verifiers accept
// exactly what the wallet produces.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { keypairFromMnemonic, signPayload, toHex } from "../src/keys.js";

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

