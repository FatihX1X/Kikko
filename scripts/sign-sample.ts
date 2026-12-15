// Signs the sample file of the public verification page on testnet, so
// visitors have a real signed file to try: one Kikko vault (one ML-DSA-65 key)
// and one 2-of-3 treasury sign app/public/samples/kikko-sample-agreement.txt.
// Run it after `npm run deploy:testnet`, with the relayer running.
// Does nothing when the file already has a standing vault and treasury signature.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  generateMnemonic,
  hashDocument,
  keypairFromMnemonic,
  RelayerClient,
  signTreasuryApproval,
  toHex,
} from "@kikko/sdk";

const SAMPLE = fileURLToPath(new URL("../app/public/samples/kikko-sample-agreement.txt", import.meta.url));
const client = new RelayerClient(process.env.RELAYER_URL ?? "http://localhost:8787");

async function main() {
  const info = await client.info();
  if (!info.features?.records || !info.features?.treasury) throw new Error("This deployment has no signed records or treasuries");
  const document = toHex(hashDocument(readFileSync(SAMPLE)));
  console.log(`sample file sha256 ${document}`);

  const standing = (await client.documentRecords(document)).attestations.filter((a) => a.revokedLedger === 0);
  const hasVault = standing.some((a) => a.keyHash !== null);
  const hasTreasury = standing.some((a) => a.keyHash === null);

  if (!hasVault) {
    console.log("a new vault signs it…");
    const owner = keypairFromMnemonic(generateMnemonic());
    const { address: vault } = await client.deploy(owner.publicKey);
    const res = await client.execute({ type: "signDocument", signer: vault, document }, vault, owner, info.networkPassphrase);
    console.log(`vault ${vault}, tx ${res.hash}`);
  }

  if (!hasTreasury) {
    console.log("a new 2-of-3 treasury signs it…");
    const members = [0, 1, 2].map(() => keypairFromMnemonic(generateMnemonic()));
    const { address: treasury } = await client.deployTreasury(members.map((m) => m.publicKey), 2);
    const p = await client.propose({ type: "signDocument", signer: treasury, document });
    let last = p;
    for (const m of members.slice(0, 2)) {
      last = await client.approveProposal(p.id, signTreasuryApproval(p.authEntries, p.validUntilLedger, info.networkPassphrase, m));
    }
    if (last.status !== "executed") throw new Error(`treasury signing ${last.status}: ${last.error ?? ""}`);
    console.log(`treasury ${treasury}, tx ${last.hash}`);
  }

  const after = await client.documentRecords(document);
  console.log(`${after.attestations.length} signature(s) on record`);
  for (const a of after.attestations) {
    console.log(`  ${a.signer} at ${new Date(a.timestamp * 1000).toISOString()} (${a.keyHash ? "vault" : "treasury"})`);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
