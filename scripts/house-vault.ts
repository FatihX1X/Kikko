// Puts what Kikko itself owns on testnet behind a post-quantum key: one Kikko
// vault that the x402 demo is paid to and that holds the swap pool's first
// liquidity. With SWAP_ADMIN_SECRET set, moves that liquidity over from the
// classic account that bought it. Its recovery phrase is kept in
// relayer/.env.merchant (X402_MERCHANT_MNEMONIC), which git ignores.
// Needs a relayer running (RELAYER_URL). Run it again after a redeploy.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Keypair, nativeToScVal } from "@stellar/stellar-sdk";
import { fromStroops, generateMnemonic, keypairFromMnemonic, RelayerClient, type Action } from "@kikko/sdk";
import { DEPLOYMENT_FILE, type Deployment } from "../relayer/src/config.js";
import { Chain, invokeContract } from "../relayer/src/stellar.js";

const ENV_FILE = fileURLToPath(new URL("../relayer/.env.merchant", import.meta.url));
const client = new RelayerClient(process.env.RELAYER_URL ?? "http://localhost:8787");
const addr = (a: string) => nativeToScVal(a, { type: "address" });
const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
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

  const secret = process.env.SWAP_ADMIN_SECRET;
  if (secret && d.swap) {
    const chain = new Chain(d.rpcUrl, d.networkPassphrase);
    const classic = Keypair.fromSecret(secret);
    const me = classic.publicKey();
    const shares = BigInt(await chain.view<bigint>(me, invokeContract(d.swap, "shares_of", [addr(me)])));
    if (shares > 0n) {
      const [xlm, usdc] = (await chain.view<[bigint, bigint]>(me, invokeContract(d.swap, "preview_withdraw", [i128(shares)]))).map(BigInt);
      console.log(`taking ${fromStroops(xlm)} XLM and ${fromStroops(usdc)} USDC out of the pool`);
      const out = await chain.submit(
        chain.invokeOp(invokeContract(d.swap, "withdraw", [addr(me), i128(shares), i128(least(xlm)), i128(least(usdc))])),
        classic,
      );
      const [gotXlm, gotUsdc] = (out.returnValue as [bigint, bigint]).map(BigInt);
      console.log("moving it into the house vault");
      for (const [token, amount] of [[d.tokens.XLM, gotXlm], [d.tokens.USDC, gotUsdc]] as const) {
        if (amount > 0n) await chain.submit(chain.invokeOp(invokeContract(token, "transfer", [addr(me), addr(vault), i128(amount)])), classic);
      }
    }
    // Also finishes a move that stopped halfway: whatever the vault holds beyond some spare XLM goes in.
    const { balances } = await client.account(vault);
    const spare = 50n * 10_000_000n;
    const xlm = BigInt(balances.XLM) > spare ? BigInt(balances.XLM) - spare : 0n;
    const usdc = BigInt(balances.USDC);
    if (xlm > 0n && usdc > 0n) {
      const quote = await client.depositQuote(xlm.toString(), usdc.toString());
      const action: Action = {
        type: "addLiquidity",
        account: vault,
        amountXlm: xlm.toString(),
        amountUsdc: usdc.toString(),
        minShares: least(BigInt(quote.shares)).toString(),
      };
      await client.execute(action, vault, owner, d.networkPassphrase);
      console.log(`the vault put ${fromStroops(xlm)} XLM and ${fromStroops(usdc)} USDC into the pool, signed with ML-DSA-65`);
    }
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
