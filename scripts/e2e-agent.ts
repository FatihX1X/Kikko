// End-to-end check of what an agent key can do, through the Kikko MCP server
// exactly as Claude would call it, against testnet and a running relayer:
// prices, a swap, pool liquidity in and out, a repeating payment and a price
// order that the keeper runs and charges to the agent, stopping a plan,
// refusals over the limit, and the agent's plans ending when it is revoked.
// Usage: npm run relayer   (in another terminal)
//        npm run e2e:agent
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Contract, Keypair, nativeToScVal, rpc, TransactionBuilder } from "@stellar/stellar-sdk";
import {
  decodeAgentKey,
  encodeAgentKey,
  fromStroops,
  generateAgentSeed,
  generateMnemonic,
  keypairFromMnemonic,
  keypairFromSeed,
  RelayerClient,
  toBase64,
  toStroops,
  type Action,
} from "@kikko/sdk";
import { keeperUntil } from "./keeper-until.js";
import { createServer } from "../mcp/src/server.js";

const RELAYER = process.env.RELAYER_URL ?? "http://localhost:8787";
const client = new RelayerClient(RELAYER);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function step(msg: string) {
  console.log(`\n▶ ${msg}`);
}

function check(ok: boolean, msg: string) {
  if (!ok) throw new Error(`FAILED: ${msg}`);
  console.log(`  ✓ ${msg}`);
}

async function main() {
  const info = await client.info();
  const server = new rpc.Server(info.rpcUrl);
  check(!!info.features.swap && !!info.features.plans && !!info.features.agents, "the relayer offers swaps, plans and agent keys");

  step("a new vault, a payee, 300 XLM");
  const owner = keypairFromMnemonic(generateMnemonic());
  const { address: vault } = await client.deploy(owner.publicKey);
  const { address: payee } = await client.deploy(keypairFromMnemonic(generateMnemonic()).publicKey);
  console.log(`  vault ${vault}\n  payee ${payee}`);
  const classic = Keypair.random();
  check((await fetch(`https://friendbot.stellar.org/?addr=${classic.publicKey()}`)).ok, "friendbot funded a classic account");
  const op = new Contract(info.tokens.XLM).call(
    "transfer",
    nativeToScVal(classic.publicKey(), { type: "address" }),
    nativeToScVal(vault, { type: "address" }),
    nativeToScVal(BigInt(toStroops("300")), { type: "i128" }),
  );
  let tx = new TransactionBuilder(await server.getAccount(classic.publicKey()), { fee: "10000", networkPassphrase: info.networkPassphrase })
    .addOperation(op)
    .setTimeout(120)
    .build();
  tx = await server.prepareTransaction(tx);
  tx.sign(classic);
  const sent = await server.sendTransaction(tx);
  for (let i = 0; i < 60 && (await server.getTransaction(sent.hash)).status !== "SUCCESS"; i++) await sleep(1000);
  check((await client.account(vault)).balances.XLM === toStroops("300"), "the vault holds 300 XLM");

  const asOwner = (action: Action) => client.execute(action, vault, owner, info.networkPassphrase);

  step("the owner gives an agent key 30 XLM a day");
  const seed = generateAgentSeed();
  const agentKp = keypairFromSeed(seed);
  const { latestLedger } = await client.agents(vault);
  await asOwner({
    type: "addAgent",
    account: vault,
    publicKey: toBase64(agentKp.publicKey),
    limits: [{ token: "XLM", amount: toStroops("30") }],
    recipients: [],
    periodLedgers: 17_280,
    expiresLedger: latestLedger + 17_280,
  });
  const key = decodeAgentKey(encodeAgentKey(vault, seed));
  const spent = async () => Number((await client.agents(vault)).agents.find((a) => a.id === key.id)!.limits[0].spent) / 1e7;

  const mcp = createServer({ api: client, key, appUrl: "https://kikko.example", contacts: { Payee: payee } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const claude = new Client({ name: "e2e", version: "1" });
  await Promise.all([mcp.connect(a), claude.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await claude.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    const text = r.content.map((c) => c.text).join("\n");
    console.log(`  [${name}${r.isError ? " ✗" : ""}] ${text.split("\n").join("\n      ")}`);
    return { text, ok: !r.isError };
  };

  step("prices");
  const prices = await call("kikko_prices");
  check(prices.ok && /XLM: \$0\.\d+/.test(prices.text) && /EURC: \$1\.\d+/.test(prices.text), "Chainlink prices for XLM and EURC");

  step("swap 5 XLM for USDC");
  check((await call("kikko_swap", { tokenIn: "XLM", tokenOut: "USDC", amount: "5" })).ok, "the agent swapped");
  const usdc = BigInt((await client.account(vault)).balances.USDC);
  check(usdc > 0n, `the vault got ${fromStroops(usdc.toString())} USDC`);
  check((await spent()) === 5, "the 5 XLM count against the agent's limit");

  step("add 4 XLM to the pool, then take it all out");
  check((await call("kikko_add_liquidity", { pair: "XLM/USDC", first: "4" })).ok, "the agent added liquidity");
  check(BigInt((await client.swapPool("XLM/USDC", vault)).account?.shares ?? "0") > 0n, "the vault holds pool shares");
  check((await call("kikko_remove_liquidity", { pair: "XLM/USDC", percent: 100 })).ok, "the agent took it out");
  check(BigInt((await client.swapPool("XLM/USDC", vault)).account?.shares ?? "0") === 0n, "no shares left");
  check((await spent()) === 9, "only what went in counts: 9 XLM spent");

  step("a repeating payment of 2 XLM a day to a contact, twice, starting now");
  check((await call("kikko_add_recurring", { to: "Payee", token: "XLM", amount: "2", every: "day", times: 2 })).ok, "the agent set it up");
  let plans = await client.plans(vault);
  check(plans.recurring.length === 1, "the vault lists it");
  const paid = async () => BigInt((await client.account(payee)).balances.XLM) === BigInt(toStroops("2"));
  check(await keeperUntil(client, paid), "the keeper paid 2 XLM");
  check((await spent()) === 11, "the payment was charged to the agent: 11 XLM spent");

  step("a price order at the EURC/XLM pool: buy EURC with 3 XLM at 100 XLM or better (fills at once)");
  check((await call("kikko_place_order", { pair: "EURC/XLM", side: "buy", amount: "3", price: "100", days: 1 })).ok, "the agent placed it");
  check(await keeperUntil(client, async () => (plans = await client.plans(vault)).orders.length === 0), "the keeper filled it");
  const eurc = BigInt((await client.account(vault)).balances.EURC ?? "0");
  check(eurc > 0n, `the vault got ${fromStroops(eurc.toString())} EURC`);
  check((await spent()) === 14, "the swap was charged to the agent: 14 XLM spent");

  step("limits hold");
  check(!(await call("kikko_swap", { tokenIn: "XLM", tokenOut: "EURC", amount: "20" })).ok, "a swap over what is left is refused");
  check(!(await call("kikko_add_recurring", { to: "Payee", token: "XLM", amount: "31", every: "day" })).ok, "a payment bigger than the limit is refused");
  const owners = await asOwner({ type: "addRecurring", account: vault, token: "XLM", to: payee, amount: toStroops("1"), interval: 86_400, firstAt: Math.floor(Date.now() / 1000) + 86_400, count: 1 });
  check(!!owners.hash, "the owner set up a payment of their own");
  plans = await client.plans(vault);
  const ownerPlan = plans.recurring.find((r) => r.amount === toStroops("1"))!;
  check(!(await call("kikko_cancel_recurring", { id: ownerPlan.id })).ok, "the agent cannot stop the owner's payment");

  step("the agent stops its own plan; revoking the agent ends the rest");
  check((await call("kikko_add_recurring", { to: "Payee", token: "XLM", amount: "1", every: "day", startAt: new Date(Date.now() + 86_400_000).toISOString() })).ok, "another agent payment");
  plans = await client.plans(vault);
  const mine = plans.recurring.filter((r) => r.id !== ownerPlan.id);
  check(mine.length === 2, "two agent payments and the owner's");
  check((await call("kikko_cancel_recurring", { id: mine[mine.length - 1].id })).ok, "the agent stopped one of its own");
  await asOwner({ type: "revokeAgent", account: vault, agent: key.id });
  plans = await client.plans(vault);
  check(plans.recurring.length === 1 && plans.recurring[0].id === ownerPlan.id, "only the owner's payment is left");

  await claude.close();
  console.log("\nAll agent checks passed.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
