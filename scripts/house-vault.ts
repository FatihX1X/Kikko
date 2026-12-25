// Puts what Kikko itself owns on testnet behind a post-quantum key: one Kikko
// vault that the x402 demo is paid to and that holds the swap pools' first
// liquidity. With SWAP_ADMIN_SECRET set, moves that liquidity, and any EURC,
// over from the classic account that bought it, and puts the EURC in the two
// EURC pools. Moves the vault to the current vault code, as **Update vault** in
// the wallet does. Its recovery phrase is kept in
// relayer/.env.merchant (X402_MERCHANT_MNEMONIC), which git ignores.
// Needs a relayer running (RELAYER_URL). Run it again after a redeploy.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Keypair, nativeToScVal } from "@stellar/stellar-sdk";
import {
  fromStroops,
  generateMnemonic,
  keypairFromMnemonic,
  pairTokens,
  RelayerClient,
  SWAP_PAIRS,
  type Action,
  type SwapPair,
  type TokenSymbol,
} from "@kikko/sdk";
import { DEPLOYMENT_FILE, type Deployment } from "../relayer/src/config.js";
import { Chain, invokeContract } from "../relayer/src/stellar.js";

const ENV_FILE = fileURLToPath(new URL("../relayer/.env.merchant", import.meta.url));
const client = new RelayerClient(process.env.RELAYER_URL ?? "http://localhost:8787");
const addr = (a: string) => nativeToScVal(a, { type: "address" });
const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
const units = (n: number) => BigInt(n) * 10_000_000n;
/** What goes in next to the EURC, so that EURC can also be sold there. */
const BESIDE_EURC = { USDC: units(200), XLM: units(2_000) };
/** Stays in the vault. */
const SPARE_XLM = units(50);
/** One part in a hundred less, for a price that moves meanwhile. */
const least = (n: bigint) => (n * 99n) / 100n;

function phrase(): string {
  const saved = process.env.X402_MERCHANT_MNEMONIC?.replace(/^"|"$/g, "");
  if (saved) return saved;
  const made = generateMnemonic();
  appendFileSync(ENV_FILE, `X402_MERCHANT_MNEMONIC="${made}"\n`);
  console.log("made a new recovery phrase (saved to relayer/.env.merchant)");
  return made;
}

async function main() {
  const d = JSON.parse(readFileSync(DEPLOYMENT_FILE, "utf8")) as Deployment;
  const info = await client.info();
  if (info.factory !== d.factory) throw new Error("The relayer runs another deployment than deployments/testnet.json");
  const owner = keypairFromMnemonic(phrase());
  const { address: vault, created } = await client.deploy(owner.publicKey);
  console.log(`house vault ${vault}${created ? " (new)" : ""}`);

  const run = (action: Action) => client.execute(action, vault, owner, d.networkPassphrase);
  const chain = new Chain(d.rpcUrl, d.networkPassphrase);
  const code = await chain.contractWasmHash(vault);
  if (code !== d.accountWasmHash) {
    await run({ type: "upgradeVault", account: vault, wasmHash: d.accountWasmHash });
    console.log(`updated its code from ${code.slice(0, 8)}… to ${(await chain.contractWasmHash(vault)).slice(0, 8)}…`);
  }
  const holds = async () => {
    const { balances } = await client.account(vault);
    return (t: TokenSymbol) => BigInt(balances[t] ?? "0");
  };
  const add = async (pair: SwapPair, a: bigint, b: bigint) => {
    const quote = await client.depositQuote(pair, a.toString(), b.toString());
    await run({ type: "addLiquidity", account: vault, pair, amountA: a.toString(), amountB: b.toString(), minShares: least(BigInt(quote.shares)).toString() });
    const [ta, tb] = pairTokens(pair);
    console.log(`the vault put ${fromStroops(a)} ${ta} and ${fromStroops(b)} ${tb} into the ${pair} pool, signed with ML-DSA-65`);
  };

  const secret = process.env.SWAP_ADMIN_SECRET;
  if (secret && d.pools) {
    const classic = Keypair.fromSecret(secret);
    const me = classic.publicKey();
    const move = async (token: TokenSymbol, amount: bigint) => {
      if (amount <= 0n) return;
      await chain.submit(chain.invokeOp(invokeContract(d.tokens[token], "transfer", [addr(me), addr(vault), i128(amount)])), classic);
      console.log(`moved ${fromStroops(amount)} ${token} into the house vault`);
    };
    for (const pair of SWAP_PAIRS) {
      const pool = d.pools[pair];
      const shares = pool ? BigInt(await chain.view<bigint>(me, invokeContract(pool, "shares_of", [addr(me)]))) : 0n;
      if (!pool || shares <= 0n) continue;
      const [a, b] = (await chain.view<[bigint, bigint]>(me, invokeContract(pool, "preview_withdraw", [i128(shares)]))).map(BigInt);
      const out = await chain.submit(
        chain.invokeOp(invokeContract(pool, "withdraw", [addr(me), i128(shares), i128(least(a)), i128(least(b))])),
        classic,
      );
      const got = (out.returnValue as [bigint, bigint]).map(BigInt);
      for (const [k, token] of pairTokens(pair).entries()) await move(token, got[k]);
    }
    await move("EURC", BigInt((await client.account(me)).balances.EURC ?? "0"));

    // Also finishes a move that stopped halfway: it only looks at what the vault holds.
    let has = await holds();
    const eurc = has("EURC");
    if (eurc > 1n && d.pools["XLM/USDC"] && d.pools["EURC/USDC"] && d.pools["EURC/XLM"]) {
      const { account } = await client.swapPool("XLM/USDC", vault);
      const [inXlm, inUsdc] = (account?.withdraw ?? ["0", "0"]).map(BigInt);
      const lackXlm = BESIDE_EURC.XLM + SPARE_XLM - has("XLM");
      const lackUsdc = BESIDE_EURC.USDC - has("USDC");
      // The part of its XLM/USDC share that covers what is missing, in thousandths.
      const part = (lack: bigint, held: bigint) => (lack <= 0n ? 0n : held > 0n ? (lack * 1000n) / held + 2n : 1001n);
      const take = [part(lackXlm, inXlm), part(lackUsdc, inUsdc)].reduce((x, y) => (x > y ? x : y));
      if (take > 1000n) throw new Error("The vault has too little XLM and USDC to put beside its EURC");
      if (take > 0n) {
        const of = (n: bigint) => (n * take) / 1000n;
        await run({
          type: "removeLiquidity",
          account: vault,
          pair: "XLM/USDC",
          shares: of(BigInt(account!.shares)).toString(),
          minA: least(of(inXlm)).toString(),
          minB: least(of(inUsdc)).toString(),
        });
        console.log(`took ${Number(take) / 10}% of its share out of the XLM/USDC pool`);
      }
      await add("EURC/USDC", eurc / 2n, BESIDE_EURC.USDC);
      await add("EURC/XLM", eurc - eurc / 2n, BESIDE_EURC.XLM);
      has = await holds();
    }
    const xlm = has("XLM") - SPARE_XLM;
    if (xlm > 0n && has("USDC") > 0n) await add("XLM/USDC", xlm, has("USDC"));
  }

  if (d.x402?.payTo !== vault) {
    writeFileSync(DEPLOYMENT_FILE, JSON.stringify({ ...d, x402: { payTo: vault } }, null, 2) + "\n");
    console.log("the x402 demo is paid to it from now on (restart the relayer)");
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
