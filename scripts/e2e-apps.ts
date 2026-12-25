// End-to-end check of apps that use a vault through connect.js, against
// testnet and a running relayer. It runs the wallet's own code for reading
// and approving a request (app/src/lib/apps.ts), without a browser: a payment
// and a pool swap that Kikko sends, a call the app sends itself, a lone
// authorization, and refusals: a call on the vault, a call over the vault's
// daily limit, and calls the relayer must not pay for.
// Usage: npm run relayer   (in another terminal)
//        npm run e2e:apps
import { Account, Address, Contract, Keypair, nativeToScVal, Operation, rpc, scValToNative, TransactionBuilder, xdr, type Transaction } from "@stellar/stellar-sdk";
import { generateMnemonic, keypairFromMnemonic, RelayerClient, toStroops, type PqKeypair } from "@kikko/sdk";
import { approvePlan, planRequest, RefusedRequest, type AppMethod, type AppRequest } from "../app/src/lib/apps.js";

const RELAYER = (process.env.RELAYER_URL ?? "http://localhost:8787").replace(/\/$/, "");
const client = new RelayerClient(RELAYER);
const NOBODY = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

const step = (msg: string) => console.log(`\n▶ ${msg}`);
function check(ok: boolean, msg: string) {
  if (!ok) throw new Error(`FAILED: ${msg}`);
  console.log(`  ✓ ${msg}`);
}
async function refused(fn: () => Promise<unknown>, reason: RegExp, msg: string) {
  const error = await fn().then(
    () => null,
    (e: unknown) => e as Error,
  );
  if (!error || !reason.test(error.message)) throw new Error(`FAILED: ${msg}: ${error?.message ?? "it went through"}`);
  console.log(`  ✓ ${msg}: ${error.message}`);
  return error;
}
const fund = async (address: string) => {
  const res = await fetch(`https://friendbot.stellar.org/?addr=${address}`);
  if (!res.ok) throw new Error(`friendbot answered ${res.status}`);
};

const info = await client.info();
const server = new rpc.Server(info.rpcUrl);
const address = (a: string) => new Address(a).toScVal();
const i128 = (n: bigint | string) => nativeToScVal(BigInt(n), { type: "i128" });
const call = (source: Account, contract: string, fn: string, ...args: xdr.ScVal[]) =>
  new TransactionBuilder(source, { fee: "1000", networkPassphrase: info.networkPassphrase })
    .addOperation(new Contract(contract).call(fn, ...args))
    .setTimeout(300)
    .build();
const nobody = () => new Account(NOBODY, "0");

step("a vault, another vault and an app with an account of its own");
const newVault = async () => {
  const keypair = keypairFromMnemonic(generateMnemonic());
  const { address: vault } = await client.deploy(keypair.publicKey);
  return { vault, keypair };
};
const appKey = Keypair.random();
const [{ vault, keypair }, other] = await Promise.all([newVault(), newVault(), fund(appKey.publicKey())]);
await fund(vault);
console.log(`vault ${vault}`);

let n = 0;
const request = (method: AppMethod, params: AppRequest["params"]): AppRequest => ({
  id: `request-${++n}`,
  method,
  params: { networkPassphrase: info.networkPassphrase, address: vault, ...params },
  origin: "https://app.example",
});
const approve = async (req: AppRequest, signer: PqKeypair = keypair) => {
  const plan = await planRequest(req, vault, info);
  const result = await approvePlan({ plan, vault, keypair: signer, info, submit: (func, entries) => client.submitAppCall(func, entries) });
  return { plan, result };
};
const send = (tx: Transaction, signer?: PqKeypair) => approve(request("signTransaction", { xdr: tx.toXDR(), submit: true }), signer);
const pay = (amount: string) => call(nobody(), info.tokens.XLM, "transfer", address(vault), address(other.vault), i128(toStroops(amount)));
const holds = async (who: string) => BigInt((await client.account(who)).balances.XLM);

step("a payment: Kikko sends it and pays the fee");
{
  const before = await holds(vault);
  const { plan, result } = await send(pay("5"));
  check(plan.review.outflows.length === 1 && plan.review.outflows[0].amount === BigInt(toStroops("5")), "the wallet shows 5 XLM leaving");
  check("hash" in result && !!result.hash, `sent: ${(result as { hash: string }).hash}`);
  check((await holds(vault)) === before - BigInt(toStroops("5")), "exactly 5 XLM left the vault, no fee");
  const { items } = await client.activity(vault);
  check(items.some((a) => a.kind === "out" && a.hash === (result as { hash: string }).hash), "it is in the vault's history");
}

step("a swap in a pool: the transfer inside it is shown and approved with it");
{
  const pool = info.pools!["XLM/USDC"]!;
  const quote = await server.simulateTransaction(call(nobody(), pool, "quote", address(info.tokens.XLM), i128(toStroops("10"))));
  if (rpc.Api.isSimulationError(quote)) throw new Error(quote.error);
  const out = scValToNative(quote.result!.retval) as bigint;
  const { plan } = await send(call(nobody(), pool, "swap", address(vault), address(info.tokens.XLM), i128(toStroops("10")), i128((out * 99n) / 100n)));
  check(plan.review.outflows.some((o) => o.to === pool && o.amount === BigInt(toStroops("10"))), "the wallet shows 10 XLM going to the pool");
  check((plan.gains.get(info.tokens.USDC!) ?? 0n) > 0n, `and about ${plan.gains.get(info.tokens.USDC!)} stroops of USDC coming back`);
  check(BigInt((await client.account(vault)).balances.USDC) > 0n, "the USDC arrived");
}

step("a call the app sends and pays for itself");
{
  const tx = call(await server.getAccount(appKey.publicKey()), info.tokens.XLM, "transfer", address(vault), address(appKey.publicKey()), i128(toStroops("2")));
  const { result } = await approve(request("signTransaction", { xdr: tx.toXDR() }));
  const signed = TransactionBuilder.fromXDR((result as { signedTxXdr: string }).signedTxXdr, info.networkPassphrase) as Transaction;
  check(signed.source === appKey.publicKey() && signed.sequence === tx.sequence, "it comes back with the app's own source and sequence");
  signed.sign(appKey);
  const sent = await server.sendTransaction(signed);
  const landed = await server.pollTransaction(sent.hash, { attempts: 30 });
  check(landed.status === rpc.Api.GetTransactionStatus.SUCCESS, `it went through as returned: ${sent.hash}`);
}

step("a lone authorization, put into the call by the app");
{
  const tx = call(nobody(), info.tokens.XLM, "transfer", address(vault), address(other.vault), i128(toStroops("1")));
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim)) throw new Error("simulation failed");
  const { result } = await approve(request("signAuthEntry", { authEntry: sim.result!.auth[0].toXDR("base64") }));
  const func = (tx.operations[0] as Operation.InvokeHostFunction).func.toXDR("base64");
  const entry = (result as { signedAuthEntry: string }).signedAuthEntry;
  const { hash } = await client.submitAppCall(func, [entry]);
  check(!!hash, `it works in the call: ${hash}`);
  await refused(() => client.submitAppCall(func, [entry]), /./, "and only once");
}

step("what the wallet never signs");
{
  const harmful = async (tx: Transaction, msg: string) => {
    const e = await refused(() => send(tx), /never signs that/, msg);
    check(e instanceof RefusedRequest && e.why === "harmful", "it is marked as harmful");
  };
  await harmful(call(nobody(), vault, "add_agent", nativeToScVal(Buffer.alloc(32))), "a key of the app's own on the vault");
  await harmful(call(nobody(), other.vault, "approve_recovery", address(vault), nativeToScVal(Buffer.alloc(32))), "a say in another vault's recovery");
  await refused(() => send(pay("1000000")), /does not hold enough/, "more than the vault holds");
}

step("what the relayer does not pay for");
{
  const plan = await planRequest(request("signTransaction", { xdr: pay("1").toXDR(), submit: true }), vault, info);
  if (plan.kind !== "call") throw new Error("not a call");
  const func = plan.func.toXDR("base64");
  await refused(() => client.submitAppCall(func, plan.entries.map((e) => e.toXDR("base64"))), /signed by the same Kikko vault/, "a call nobody signed");
  await refused(() => send(pay("1"), other.keypair), /rejected the signature/, "a call signed with another key");
}

step("the vault's daily limit holds for apps too");
{
  await client.execute({ type: "setGuard", account: vault, limits: [{ token: "XLM", amount: toStroops("30") }], delay: 86_400 }, vault, keypair, info.networkPassphrase);
  await send(pay("20"));
  console.log("  ✓ 20 of 30 XLM go through");
  await refused(() => send(pay("20")), /daily limit/, "20 more do not");
  // An allowance would let the coins leave later, so it counts at once.
  const until = (await server.getLatestLedger()).sequence + 1000;
  await refused(
    () => send(call(nobody(), info.tokens.XLM, "approve", address(vault), address(other.vault), i128(toStroops("20")), nativeToScVal(until, { type: "u32" }))),
    /daily limit/,
    "nor does an allowance for them",
  );
}

console.log("\nAll good: apps can ask, the vault decides.");
process.exit(0);
