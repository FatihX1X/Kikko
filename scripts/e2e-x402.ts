// End-to-end check of x402 payments from Kikko vaults, against testnet and a
// running relayer with its x402 demo on (x402.payTo in the deployment file,
// or X402_PAY_TO): the 402 answer, a payment signed by the owner's ML-DSA key
// and one signed by an agent key, both settled by the relayer's facilitator,
// and refusals: a replayed payment, a changed amount, a malformed payment, an
// agent over its limit and a signature from the wrong key.
// Usage: npm run relayer   (in another terminal)
//        npm run e2e:x402
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Contract, Keypair, nativeToScVal, rpc, TransactionBuilder } from "@stellar/stellar-sdk";
import {
  createX402Payment,
  decodeAgentKey,
  decodeX402,
  encodeAgentKey,
  encodeX402,
  fetchWithX402,
  fromStroops,
  generateAgentSeed,
  generateMnemonic,
  keypairFromMnemonic,
  keypairFromSeed,
  keyHash,
  RelayerClient,
  toBase64,
  toHex,
  toStroops,
  X402_HEADERS,
  type Action,
  type PaymentPayload,
  type PaymentRequired,
  type SettleResponse,
  type VerifyResponse,
  type X402PayOptions,
} from "@kikko/sdk";
import { createServer } from "../mcp/src/server.js";

const RELAYER = (process.env.RELAYER_URL ?? "http://localhost:8787").replace(/\/$/, "");
const DEMO = `${RELAYER}/x402/demo`;
const client = new RelayerClient(RELAYER);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function step(msg: string) {
  console.log(`\n▶ ${msg}`);
}

function check(ok: boolean, msg: string) {
  if (!ok) throw new Error(`FAILED: ${msg}`);
  console.log(`  ✓ ${msg}`);
}

const settlementOf = (res: Response) => {
  const h = res.headers.get(X402_HEADERS.response);
  return h ? decodeX402<SettleResponse>(h) : null;
};

async function main() {
  const info = await client.info();
  const server = new rpc.Server(info.rpcUrl);
  check(info.x402?.network === "stellar:testnet" && info.x402.demo, "the relayer runs an x402 facilitator and the demo");

  step("the facilitator's supported kinds");
  const supported = await (await fetch(`${RELAYER}/x402/supported`)).json();
  check(
    supported.kinds.some((k: { scheme: string; network: string }) => k.scheme === "exact" && k.network === "stellar:testnet"),
    "exact on stellar:testnet",
  );
  const feeAccounts: string[] = supported.signers["stellar:*"];
  check(feeAccounts.includes(info.relayer), "its fee accounts are listed as signers");

  step("an unpaid request gets 402 and the prices");
  const unpaid = await fetch(DEMO);
  check(unpaid.status === 402, "402 Payment Required");
  const required = decodeX402<PaymentRequired>(unpaid.headers.get(X402_HEADERS.required) ?? "");
  check(required.x402Version === 2 && required.accepts.length === 2, "two prices in the PAYMENT-REQUIRED header");
  const usdcPrice = required.accepts.find((a) => a.asset === info.tokens.USDC)!;
  const xlmPrice = required.accepts.find((a) => a.asset === info.tokens.XLM)!;
  check(usdcPrice.amount === toStroops("0.01") && xlmPrice.amount === toStroops("0.1"), "0.01 USDC or 0.1 XLM");
  const merchant = usdcPrice.payTo;
  check((await client.account(merchant)).isKikko, `paid to a Kikko vault ${merchant}`);

  step("a new vault with 60 XLM, 10 of them swapped for USDC");
  const owner = keypairFromMnemonic(generateMnemonic());
  const { address: vault } = await client.deploy(owner.publicKey);
  console.log(`  vault ${vault}`);
  const classic = Keypair.random();
  check((await fetch(`https://friendbot.stellar.org/?addr=${classic.publicKey()}`)).ok, "friendbot funded a classic account");
  const op = new Contract(info.tokens.XLM).call(
    "transfer",
    nativeToScVal(classic.publicKey(), { type: "address" }),
    nativeToScVal(vault, { type: "address" }),
    nativeToScVal(BigInt(toStroops("60")), { type: "i128" }),
  );
  let tx = new TransactionBuilder(await server.getAccount(classic.publicKey()), { fee: "10000", networkPassphrase: info.networkPassphrase })
    .addOperation(op)
    .setTimeout(120)
    .build();
  tx = await server.prepareTransaction(tx);
  tx.sign(classic);
  const sent = await server.sendTransaction(tx);
  for (let i = 0; i < 60 && (await server.getTransaction(sent.hash)).status !== "SUCCESS"; i++) await sleep(1000);
  const asOwner = (action: Action) => client.execute(action, vault, owner, info.networkPassphrase);
  const quote = await client.swapQuote("XLM", "USDC", toStroops("10"));
  await asOwner({
    type: "swap",
    account: vault,
    tokenIn: "XLM",
    tokenOut: "USDC",
    amountIn: toStroops("10"),
    minOut: ((BigInt(quote.amountOut) * 97n) / 100n).toString(),
  });
  const start = await client.account(vault);
  check(BigInt(start.balances.USDC) > BigInt(toStroops("0.1")), `the vault holds ${fromStroops(start.balances.USDC)} USDC`);

  const base: Omit<X402PayOptions, "signer"> = {
    vault,
    networkPassphrase: info.networkPassphrase,
    tokens: info.tokens,
    prepare: (a) => client.prepare(a),
  };
  const balance = async (who: string, token: "XLM" | "USDC") => BigInt((await client.account(who)).balances[token]);

  step("the owner pays 0.01 USDC with an ML-DSA signature");
  const merchantUsdc = await balance(merchant, "USDC");
  const paid = await fetchWithX402(DEMO, {}, { ...base, signer: { owner } });
  const snapshot = await paid.response.json();
  if (paid.response.status !== 200) console.log("  ", paid.response.status, JSON.stringify(snapshot).slice(0, 300), settlementOf(paid.response));
  check(paid.response.status === 200 && snapshot.snapshot === "kikko-market", "200 and the market snapshot");
  const settled = paid.paid!.settlement!;
  check(settled.success && /^[0-9a-f]{64}$/.test(settled.transaction) && settled.payer === vault, `settled on-chain: ${info.explorer}/tx/${settled.transaction}`);
  check((await balance(merchant, "USDC")) - merchantUsdc === BigInt(toStroops("0.01")), "the merchant vault got exactly 0.01 USDC");
  check(BigInt(start.balances.USDC) - (await balance(vault, "USDC")) === BigInt(toStroops("0.01")), "the vault paid exactly 0.01 USDC and no fee");
  check(BigInt(start.balances.XLM) === (await balance(vault, "XLM")), "its XLM is untouched: the facilitator paid the network fee");

  step("one payment buys one answer");
  const payment = await createX402Payment(required, { requirement: usdcPrice, token: "USDC" }, { ...base, signer: { owner } });
  const header = encodeX402(payment);
  const first = await fetch(DEMO, { headers: { [X402_HEADERS.payment]: header } });
  check(first.status === 200, "a fresh payment is accepted");
  const replay = await fetch(DEMO, { headers: { [X402_HEADERS.payment]: header } });
  const replayed = settlementOf(replay);
  check(replay.status === 402 && replayed?.success === false, `the same payment sent again is refused (${replayed?.errorReason})`);

  step("a payment that does not match the price");
  const cheap = await createX402Payment(
    required,
    { requirement: { ...usdcPrice, amount: "1" }, token: "USDC" },
    { ...base, signer: { owner } },
  );
  const claimed: PaymentPayload = { ...cheap, accepted: usdcPrice };
  const cheat = await fetch(DEMO, { headers: { [X402_HEADERS.payment]: encodeX402(claimed) } });
  check(cheat.status === 402 && settlementOf(cheat)?.errorReason === "invalid_exact_stellar_payload_wrong_amount", "1 stroop claimed as 0.01 USDC is refused");
  const relabeled = await fetch(DEMO, { headers: { [X402_HEADERS.payment]: encodeX402(cheap) } });
  check(relabeled.status === 402, "a price the server did not offer is refused");

  step("the facilitator's /verify on its own");
  const verify = async (paymentPayload: unknown) =>
    (await (
      await fetch(`${RELAYER}/x402/verify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: usdcPrice }),
      })
    ).json()) as VerifyResponse;
  const fresh = await createX402Payment(required, { requirement: usdcPrice, token: "USDC" }, { ...base, signer: { owner } });
  const ok = await verify(fresh);
  check(ok.isValid && ok.payer === vault, "a fresh payment verifies, and verifying moves nothing");
  const garbage = await verify({ ...fresh, payload: { transaction: "AAAA" } });
  check(!garbage.isValid && garbage.invalidReason === "invalid_exact_stellar_payload_malformed", "a malformed transaction does not");
  const stranger = keypairFromMnemonic(generateMnemonic());
  const forged = await createX402Payment(required, { requirement: usdcPrice, token: "USDC" }, { ...base, signer: { owner: stranger } });
  const wrongKey = await verify(forged);
  check(!wrongKey.isValid && wrongKey.invalidReason === "invalid_exact_stellar_payload_simulation_failed", `a signature from another key does not (${wrongKey.invalidMessage})`);

  step("an agent key pays in XLM within its limit");
  const agentSeed = generateAgentSeed();
  const agentKp = keypairFromSeed(agentSeed);
  const tight = keypairFromSeed(generateAgentSeed());
  const { latestLedger } = await client.agents(vault);
  for (const [kp, amount] of [
    [agentKp, "1"],
    [tight, "0.05"],
  ] as const) {
    await asOwner({
      type: "addAgent",
      account: vault,
      publicKey: toBase64(kp.publicKey),
      limits: [{ token: "XLM", amount: toStroops(amount) }],
      recipients: [],
      periodLedgers: 17_280,
      expiresLedger: latestLedger + 17_280,
    });
  }
  const merchantXlm = await balance(merchant, "XLM");
  const byAgent = await fetchWithX402(DEMO, {}, { ...base, signer: { agent: agentKp }, maxAmount: { USDC: "0" } });
  check(byAgent.response.status === 200 && byAgent.paid?.token === "XLM", "the agent paid 0.1 XLM (it may not spend USDC)");
  check((await balance(merchant, "XLM")) - merchantXlm === BigInt(toStroops("0.1")), "the merchant vault got exactly 0.1 XLM");
  const agents = (await client.agents(vault)).agents;
  const spent = agents.find((a) => a.id === toHex(keyHash(agentKp.publicKey)))!.limits[0].spent;
  check(spent === toStroops("0.1"), "the vault charged it to the agent's limit");

  step("an agent over its limit cannot pay");
  const over = await fetchWithX402(DEMO, {}, { ...base, signer: { agent: tight }, maxAmount: { USDC: "0" } });
  const refused = settlementOf(over.response);
  check(over.response.status === 402 && refused?.success === false, `refused on-chain by the vault: ${refused?.errorMessage}`);

  step("Claude pays through the Kikko MCP tools with the same agent key");
  const mcp = createServer({ api: client, key: decodeAgentKey(encodeAgentKey(vault, agentSeed)), appUrl: "https://kikko.example" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const claude = new Client({ name: "e2e", version: "1" });
  await Promise.all([mcp.connect(a), claude.connect(b)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await claude.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    const text = r.content.map((c) => c.text).join("\n");
    console.log(`  [${name}${r.isError ? " ✗" : ""}] ${text.split("\n").slice(0, 6).join("\n      ")}`);
    return { text, ok: !r.isError };
  };
  const quoted = await call("kikko_x402_quote", { url: DEMO });
  check(quoted.ok && /0\.1 XLM to .*: can pay/.test(quoted.text) && /USDC.*cannot pay/.test(quoted.text), "the quote says it can pay in XLM, not USDC");
  const tooCheap = await call("kikko_x402_pay", { url: DEMO, maxAmount: "0.05" });
  check(!tooCheap.ok && /Nothing was paid/.test(tooCheap.text), "nothing is paid above the agreed maximum");
  const merchantXlm2 = await balance(merchant, "XLM");
  const viaClaude = await call("kikko_x402_pay", { url: DEMO, maxAmount: "0.2", token: "XLM" });
  check(viaClaude.ok && viaClaude.text.includes("kikko-market"), "Claude paid 0.1 XLM and got the snapshot");
  check((await balance(merchant, "XLM")) - merchantXlm2 === BigInt(toStroops("0.1")), "the merchant vault got exactly 0.1 XLM");

  step("history");
  const { items } = await client.activity(vault, 20);
  const out = items.filter((i) => i.kind === "out" && i.counterparty === merchant);
  check(out.some((i) => i.hash === settled.transaction), "the payment shows in the vault's history");

  console.log("\nAll x402 checks passed.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
