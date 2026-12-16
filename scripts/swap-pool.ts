// Creates the XLM/USDC swap pool and fills it with liquidity.
//
// The pool's admin is a separate testnet account funded by friendbot. It buys
// USDC on the Stellar DEX with part of its XLM, then deposits XLM and USDC in
// the same ratio, so the pool starts at the DEX price. The admin's secret is
// kept in relayer/.env (SWAP_ADMIN_SECRET) to add or take out liquidity later.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  Address,
  Asset,
  hash,
  Horizon,
  Keypair,
  nativeToScVal,
  Operation,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import type { TokenSymbol } from "@kikko/sdk";
import { Chain, invokeContract } from "../relayer/src/stellar.js";
import { KEEP_ALIVE_LEDGERS } from "../relayer/src/relayer.js";

const HORIZON_URL = "https://horizon-testnet.stellar.org";
const root = (p: string) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const ENV_FILE = root("relayer/.env");
const WASM_FILE = root("contracts/target/wasm32v1-none/release/pq_swap.wasm");

/** XLM the admin spends on USDC, and the same amount it puts in the pool. */
const XLM_PER_SIDE = "2000";

function saveAdminSecret(kp: Keypair) {
  const existing = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, "utf8") : "";
  const rest = existing.split("\n").filter((l) => l && !l.startsWith("SWAP_ADMIN_SECRET="));
  writeFileSync(ENV_FILE, [...rest, `SWAP_ADMIN_SECRET=${kp.secret()}`].join("\n") + "\n");
}

/** Buys USDC with `xlm` on the DEX; returns the stroops of USDC the account now holds. */
async function buyUsdc(kp: Keypair, passphrase: string, usdcIssuer: string, xlm: string): Promise<bigint> {
  const horizon = new Horizon.Server(HORIZON_URL);
  const usdc = new Asset("USDC", usdcIssuer);
  const tx = new TransactionBuilder(await horizon.loadAccount(kp.publicKey()), {
    fee: "10000",
    networkPassphrase: passphrase,
  })
    .addOperation(Operation.changeTrust({ asset: usdc }))
    .addOperation(
      Operation.pathPaymentStrictSend({
        sendAsset: Asset.native(),
        sendAmount: xlm,
        destination: kp.publicKey(),
        destAsset: usdc,
        destMin: "1",
      }),
    )
    .setTimeout(120)
    .build();
  tx.sign(kp);
  await horizon.submitTransaction(tx);
  const account = await horizon.loadAccount(kp.publicKey());
  const line = account.balances.find(
    (b) => "asset_code" in b && b.asset_code === "USDC" && "asset_issuer" in b && b.asset_issuer === usdcIssuer,
  );
  if (!line) throw new Error("No USDC after the DEX trade");
  const [whole, frac = ""] = line.balance.split(".");
  return BigInt(whole) * 10_000_000n + BigInt(frac.padEnd(7, "0").slice(0, 7));
}

/**
 * Uploads the pool code with `deployer`, creates the pool (token A is XLM,
 * token B is USDC) and fills it. Returns the pool's contract id.
 */
export async function setupSwapPool(opts: {
  chain: Chain;
  deployer: Keypair;
  tokens: Record<TokenSymbol, string>;
  usdcIssuer: string;
}): Promise<string> {
  const { chain, deployer, tokens } = opts;
  const wasm = readFileSync(WASM_FILE);
  const wasmHash = Uint8Array.from(hash(wasm));
  console.log(`uploading pq_swap.wasm (${wasm.length} bytes)`);
  await chain.submit(Operation.uploadContractWasm({ wasm }), deployer);

  const admin = Keypair.random();
  const res = await fetch(`https://friendbot.stellar.org/?addr=${admin.publicKey()}`);
  if (!res.ok) throw new Error(`friendbot failed: ${res.status}`);
  saveAdminSecret(admin);
  console.log(`pool admin ${admin.publicKey()} (secret saved to relayer/.env)`);

  const usdc = await buyUsdc(admin, chain.networkPassphrase, opts.usdcIssuer, XLM_PER_SIDE);
  console.log(`bought ${usdc} stroops of USDC with ${XLM_PER_SIDE} XLM`);

  console.log("creating swap pool");
  const created = await chain.submit(
    Operation.createCustomContract({
      address: Address.fromString(deployer.publicKey()),
      wasmHash,
      salt: Buffer.from(Keypair.random().rawPublicKey()),
      constructorArgs: [
        nativeToScVal(admin.publicKey(), { type: "address" }),
        nativeToScVal(tokens.XLM, { type: "address" }),
        nativeToScVal(tokens.USDC, { type: "address" }),
      ],
    }),
    deployer,
  );
  const pool = String(created.returnValue);

  const xlm = BigInt(XLM_PER_SIDE) * 10_000_000n;
  console.log(`depositing ${XLM_PER_SIDE} XLM and ${usdc} stroops of USDC`);
  await chain.submit(
    chain.invokeOp(
      invokeContract(pool, "deposit", [nativeToScVal(xlm, { type: "i128" }), nativeToScVal(usdc, { type: "i128" })]),
    ),
    admin,
  );

  // The first extension costs more than the relayer's fee cap; its keep-alive then tops it up.
  const keys = await chain.contractKeys(pool);
  keys.push(xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(wasmHash) })));
  await chain.extendTtl(keys, KEEP_ALIVE_LEDGERS, deployer);
  return pool;
}
