/**
 * Proves the deposit/migration path without a browser wallet.
 * Run from the repo root:  node --import tsx app/scripts/move-funds.integration.ts
 *
 * 1. fund a fresh keypair with Friendbot
 * 2. deploy a vault for a random ML-DSA key (factory.deploy, keypair as tx source)
 * 3. call the app's real moveFunds with an in-process signer
 * 4. check the vault's XLM balance by simulating the XLM SAC `balance`
 * Also prints the Horizon spendable-balance calculation for the classic account.
 */
import { readFileSync } from "node:fs";
import {
  BASE_FEE,
  Contract,
  Keypair,
  TransactionBuilder,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { generateMnemonic, keypairFromMnemonic, fromStroops, type RelayerInfo } from "@kikko/sdk";
import { moveFunds } from "../src/lib/migrate";
import { readTokenBalance } from "../src/lib/chainRead";
import { fundWithFriendbot, loadClassicAccount, spendable } from "../src/lib/horizon";

const dep = JSON.parse(readFileSync(new URL("../../deployments/testnet.json", import.meta.url), "utf8"));
const info: RelayerInfo = {
  network: dep.network,
  networkPassphrase: dep.networkPassphrase,
  rpcUrl: dep.rpcUrl,
  relayer: dep.relayer,
  factory: dep.factory,
  accountWasmHash: dep.accountWasmHash,
  tokens: dep.tokens,
  usdcIssuer: dep.usdcIssuer,
  explorer: dep.explorer,
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const step = (m: string) => console.log(`\n== ${m}`);
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

async function main() {
  const server = new rpc.Server(info.rpcUrl);
  const classic = Keypair.random();

  step("fund a fresh classic account with Friendbot");
  await fundWithFriendbot(classic.publicKey());
  console.log("classic account:", classic.publicKey());

  step("deploy a vault for a random ML-DSA key (factory.deploy, classic account as source)");
  const pq = keypairFromMnemonic(generateMnemonic());
  const source = await server.getAccount(classic.publicKey());
  const deployTx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: info.networkPassphrase })
    .addOperation(new Contract(info.factory).call("deploy", xdr.ScVal.scvBytes(Buffer.from(pq.publicKey))))
    .setTimeout(120)
    .build();
  const prepared = await server.prepareTransaction(deployTx);
  prepared.sign(classic);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === "ERROR") throw new Error("deploy rejected: " + JSON.stringify(sent.errorResult));
  let vault = "";
  for (let i = 0; i < 60 && !vault; i++) {
    await sleep(1500);
    const res = await server.getTransaction(sent.hash);
    if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      vault = String(scValToNative(res.returnValue!));
    } else if (res.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error("deploy failed on-chain: " + sent.hash);
    }
  }
  assert(vault.startsWith("C"), "deploy did not return a contract address");
  console.log("vault:", vault);

  step("Horizon spendable balance (before)");
  const acc = await loadClassicAccount(classic.publicKey(), info.usdcIssuer);
  assert(acc, "classic account not found on Horizon");
  const sp = spendable(acc);
  console.log(`xlm=${fromStroops(acc.xlm)} subentries=${acc.subentryCount} reserve=${fromStroops(sp.reserve)} spendable XLM=${fromStroops(sp.xlm)} USDC=${fromStroops(sp.usdc)}`);
  assert(sp.xlm > 0n, "spendable XLM should be positive for a funded account");
  // Friendbot funds 10,000 XLM; base reserve 1 XLM + 1 XLM fee buffer.
  assert(sp.xlm === acc.xlm - 20_000_000n, "spendable = balance - 1 XLM reserve - 1 XLM fee buffer");

  const before = await readTokenBalance(info, info.tokens.XLM, vault);
  assert(before === 0n, "new vault should start empty");

  step("moveFunds (real app code, in-process signer)");
  const amount = 25_0000000n; // 25 XLM
  const stages: string[] = [];
  const res = await moveFunds({
    info,
    from: classic.publicKey(),
    to: vault,
    items: [
      { token: info.tokens.XLM, amount },
      { token: info.tokens.USDC, amount: 0n }, // zero amounts are skipped
    ],
    onStage: (s) => stages.push(s),
    sign: async (xdrB64) => {
      const tx = TransactionBuilder.fromXDR(xdrB64, info.networkPassphrase);
      tx.sign(classic);
      return tx.toXDR();
    },
  });
  console.log("stages:", stages.join(" -> "));
  console.log("tx:", `${info.explorer}/tx/${res.hash}`);

  step("vault XLM balance (simulated SAC balance)");
  const after = await readTokenBalance(info, info.tokens.XLM, vault);
  console.log(`vault XLM = ${fromStroops(after)}`);
  assert(after === amount, `expected ${amount}, got ${after}`);

  const acc2 = await loadClassicAccount(classic.publicKey(), info.usdcIssuer);
  assert(acc2, "classic account vanished");
  console.log(`classic XLM after = ${fromStroops(acc2.xlm)}, spendable = ${fromStroops(spendable(acc2).xlm)}`);
  assert(acc2.xlm < acc.xlm - amount, "classic account should have paid the amount plus a fee");

  console.log("\nPASS");
}

main().catch((e) => {
  console.error("\nFAIL:", e instanceof Error ? e.message : e);
  process.exit(1);
});
