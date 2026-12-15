// Prepares a demo for the agent example on testnet:
//   1. creates a Kikko vault from a new recovery phrase (gasless),
//   2. a friendbot-funded account sends XLM into the vault,
//   3. the vault owner gives an agent key a daily XLM limit,
//   4. writes the agent key and the owner's recovery phrase to examples/agent/.env.
// Then run `npm run agent`. Restore the phrase in the Kikko app to watch the
// agent's spending live or to remove its key.
//
// Usage: npm run agent:setup [-- --limit 20 --days 7 --fund 100 --force]
import { existsSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Contract, Keypair, nativeToScVal, rpc, TransactionBuilder } from "@stellar/stellar-sdk";
import {
  encodeAgentKey,
  fromStroops,
  generateAgentSeed,
  generateMnemonic,
  keypairFromMnemonic,
  keypairFromSeed,
  RelayerClient,
  toBase64,
  toStroops,
} from "@kikko/sdk";
import { DAY_LEDGERS } from "./brain.js";

const ENV_FILE = fileURLToPath(new URL("./.env", import.meta.url));
const relayerUrl = process.env.KIKKO_RELAYER_URL || "http://localhost:8787";

function option(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

async function fundVault(server: rpc.Server, passphrase: string, xlmToken: string, vault: string, amount: string) {
  const funder = Keypair.random();
  const fb = await fetch(`https://friendbot.stellar.org/?addr=${funder.publicKey()}`);
  if (!fb.ok) throw new Error(`friendbot failed: ${fb.status}`);
  const source = await server.getAccount(funder.publicKey());
  const op = new Contract(xlmToken).call(
    "transfer",
    nativeToScVal(funder.publicKey(), { type: "address" }),
    nativeToScVal(vault, { type: "address" }),
    nativeToScVal(BigInt(toStroops(amount)), { type: "i128" }),
  );
  const tx = await server.prepareTransaction(
    new TransactionBuilder(source, { fee: "10000", networkPassphrase: passphrase }).addOperation(op).setTimeout(120).build(),
  );
  tx.sign(funder);
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR") throw new Error("Funding the vault failed");
  for (let i = 0; i < 60; i++) {
    const r = await server.getTransaction(sent.hash);
    if (r.status === "SUCCESS") return;
    if (r.status === "FAILED") throw new Error(`Funding transaction ${sent.hash} failed`);
    await new Promise((res) => setTimeout(res, 1000));
  }
  throw new Error("Funding the vault timed out");
}

async function main() {
  if (existsSync(ENV_FILE) && !process.argv.includes("--force")) {
    throw new Error("examples/agent/.env already exists. Add --force to replace it (the old demo vault's phrase is in it).");
  }
  const limit = option("limit", "20");
  const days = Number(option("days", "7"));
  const fund = option("fund", "100");
  toStroops(limit);
  toStroops(fund);
  if (!Number.isInteger(days) || days < 1 || days > 30) throw new Error("--days must be 1 to 30");

  const client = new RelayerClient(relayerUrl);
  const info = await client.info();
  if (info.network !== "testnet") throw new Error("The demo setup runs on testnet only");
  if (!info.features?.agents) throw new Error("This Kikko deployment does not support agent keys");

  console.log("creating a demo vault…");
  const phrase = generateMnemonic();
  const owner = keypairFromMnemonic(phrase);
  const { address: vault } = await client.deploy(owner.publicKey);
  console.log(`vault ${vault}`);

  console.log(`sending ${fund} XLM into the vault from a friendbot account…`);
  await fundVault(new rpc.Server(info.rpcUrl), info.networkPassphrase, info.tokens.XLM, vault, fund);

  console.log(`giving an agent key ${limit} XLM per day for ${days} days…`);
  const seed = generateAgentSeed();
  const agent = keypairFromSeed(seed);
  const { latestLedger } = await client.agents(vault);
  await client.execute(
    {
      type: "addAgent",
      account: vault,
      publicKey: toBase64(agent.publicKey),
      limits: [{ token: "XLM", amount: toStroops(limit) }],
      recipients: [],
      periodLedgers: DAY_LEDGERS,
      expiresLedger: latestLedger + days * DAY_LEDGERS,
    },
    vault,
    owner,
    info.networkPassphrase,
  );

  writeFileSync(
    ENV_FILE,
    [
      "# Demo agent for the Kikko agent example. Testnet only. Keep this file private.",
      `KIKKO_RELAYER_URL=${relayerUrl}`,
      `KIKKO_AGENT_KEY=${encodeAgentKey(vault, seed)}`,
      "# Recovery phrase of the demo vault that owns the agent key. Restore it in the",
      "# Kikko app to watch the agent's spending or to remove the key.",
      `KIKKO_DEMO_OWNER_PHRASE="${phrase}"`,
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  owner.secretKey.fill(0);
  agent.secretKey.fill(0);
  const balance = (await client.account(vault)).balances.XLM;
  console.log(`\nready: the vault holds ${fromStroops(balance)} XLM`);
  console.log("agent key and owner phrase saved to examples/agent/.env (not committed)");
  console.log("next: npm run agent");
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
