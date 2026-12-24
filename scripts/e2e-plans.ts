// End-to-end check of the newest vault features against testnet and a
// running relayer: EURC balances, a repeating payment paid by the keeper, a
// swap limit order that fills at its price and one that waits, and a send
// made without the relayer, paid by the owner's own Stellar account.
// Usage: npm run relayer   (in another terminal)
//        npm run e2e:plans
import { Contract, Keypair, nativeToScVal, rpc, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import {
  fromStroops,
  generateMnemonic,
  keypairFromMnemonic,
  RelayerClient,
  submitDirect,
  toStroops,
  type Action,
} from "@kikko/sdk";
import { keeperUntil } from "./keeper-until.js";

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
  check(!!info.features.plans, "the relayer offers repeating payments and limit orders");
  check(!!info.tokens.EURC, `EURC is a vault token (${info.tokens.EURC})`);

  step("a new vault and a second one to pay");
  const owner = keypairFromMnemonic(generateMnemonic());
  const { address: vault } = await client.deploy(owner.publicKey);
  const { address: payee } = await client.deploy(keypairFromMnemonic(generateMnemonic()).publicKey);
  console.log(`  vault ${vault}\n  payee ${payee}`);
  const security = await client.security(vault);
  check(security.upToDate, "new vaults get the newest code");

  step("fund it with 300 XLM from a friendbot account");
  const classic = Keypair.random();
  const fb = await fetch(`https://friendbot.stellar.org/?addr=${classic.publicKey()}`);
  check(fb.ok, "friendbot funded the classic account");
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
  const acct = await client.account(vault);
  check(acct.balances.XLM === toStroops("300"), "the vault holds 300 XLM");
  check(acct.balances.EURC === "0", "the vault lists an EURC balance");

  const run = (action: Action) => client.execute(action, vault, owner, info.networkPassphrase);
  const xlmOf = async (a: string) => BigInt((await client.account(a)).balances.XLM);

  step("repeating payment: 1 XLM an hour, twice, starting now");
  await run({ type: "addRecurring", account: vault, token: "XLM", to: payee, amount: toStroops("1"), interval: 3600, firstAt: 0, count: 2 });
  let plans = await client.plans(vault);
  check(plans.supported && plans.recurring.length === 1, "the vault lists the repeating payment");
  check(await keeperUntil(client, async () => (await xlmOf(payee)) === BigInt(toStroops("1"))), "the keeper made the first payment, without a signature");
  plans = await client.plans(vault);
  check(plans.recurring[0]?.remaining === 1, "one payment left");
  await expectRefused(
    client.runOpen({ fn: "pay_recurring", vault, id: plans.recurring[0].id }),
    "the next payment is refused before it is due",
  );

  if (info.features.swap) {
    step("limit orders: one at the current price, one far above it");
    const quote = await client.swapQuote("XLM", "USDC", toStroops("5"));
    console.log(`  5 XLM gets ${fromStroops(quote.amountOut)} USDC now`);
    const expiresAt = Math.floor(Date.now() / 1000) + 3600;
    await run({
      type: "placeOrder",
      account: vault,
      tokenIn: "XLM",
      tokenOut: "USDC",
      amountIn: toStroops("5"),
      minOut: ((BigInt(quote.amountOut) * 98n) / 100n).toString(),
      expiresAt,
    });
    await run({
      type: "placeOrder",
      account: vault,
      tokenIn: "XLM",
      tokenOut: "USDC",
      amountIn: toStroops("5"),
      minOut: (BigInt(quote.amountOut) * 3n).toString(),
      expiresAt,
    });
    plans = await client.plans(vault);
    check(plans.orders.length === 2, "both orders are open");
    for (const o of plans.orders) {
      await client.runOpen({ fn: "fill_order", vault, id: o.id }).then(
        () => console.log(`  order ${o.id} filled`),
        (e) => console.log(`  order ${o.id} waits: ${(e as Error).message}`),
      );
    }
    plans = await client.plans(vault);
    check(plans.orders.length === 1, "the order at the current price filled; the other waits");
    const usdc = BigInt((await client.account(vault)).balances.USDC);
    check(usdc >= (BigInt(quote.amountOut) * 98n) / 100n, `the vault got ${fromStroops(usdc.toString())} USDC`);
    await run({ type: "cancelOrder", account: vault, id: plans.orders[0].id });
    check((await client.plans(vault)).orders.length === 0, "the owner cancelled the waiting order");
  }

  step("without the relayer: the owner's own Stellar account pays the fee");
  const payeeBefore = await xlmOf(payee);
  const payerBefore = BigInt((await client.account(classic.publicKey())).balances.XLM);
  const direct = await submitDirect(
    { type: "transfer", token: "XLM", from: vault, to: payee, amount: toStroops("2") },
    {
      rpcUrl: info.rpcUrl,
      networkPassphrase: info.networkPassphrase,
      ctx: { tokens: info.tokens, pools: info.pools, records: info.records },
      keypair: owner,
      feePayer: classic.publicKey(),
      signTransaction: async (xdrB64) => {
        const t = TransactionBuilder.fromXDR(xdrB64, info.networkPassphrase);
        t.sign(classic);
        return t.toXDR();
      },
      onStage: (s) => console.log(`  … ${s}`),
    },
  );
  console.log(`  tx ${direct.hash}`);
  check((await xlmOf(payee)) === payeeBefore + BigInt(toStroops("2")), "the payee got 2 XLM");
  const payerAfter = BigInt((await client.account(classic.publicKey())).balances.XLM);
  check(payerAfter < payerBefore, `the owner's account paid the fee (${fromStroops((payerBefore - payerAfter).toString())} XLM)`);

  step("a wrong key cannot use the direct way either");
  await expectRefused(
    submitDirect(
      { type: "transfer", token: "XLM", from: vault, to: payee, amount: toStroops("1") },
      {
        rpcUrl: info.rpcUrl,
        networkPassphrase: info.networkPassphrase,
        ctx: { tokens: info.tokens },
        keypair: keypairFromMnemonic(generateMnemonic()),
        feePayer: classic.publicKey(),
        signTransaction: async (x) => {
          const t = TransactionBuilder.fromXDR(x, info.networkPassphrase);
          t.sign(classic);
          return t.toXDR();
        },
      },
    ),
    "a signature from another key is refused",
  );

  step("the owner stops the repeating payment");
  await run({ type: "cancelRecurring", account: vault, id: (await client.plans(vault)).recurring[0].id });
  check((await client.plans(vault)).recurring.length === 0, "nothing is left to pay");
  console.log("\nall good");
}

async function expectRefused(p: Promise<unknown>, msg: string) {
  try {
    await p;
  } catch (e) {
    console.log(`  (${(e as Error).message.slice(0, 120)})`);
    check(true, msg);
    return;
  }
  throw new Error(`FAILED: ${msg}`);
}

void xdr;
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
