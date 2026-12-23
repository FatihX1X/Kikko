// Creates the XLM/USDC swap pool and gives it its first liquidity.
//
// The pool trades at the USD prices of Chainlink's on-chain price feed, so its first
// liquidity can be any mix of XLM and USDC. It comes from a separate testnet
// account (the "seed provider"), which holds pool shares like anyone else and
// can take them out again. Its secret is kept in relayer/.env
// (SWAP_ADMIN_SECRET). The provider tops up its XLM from friendbot and buys
// some USDC on the Stellar DEX the first time.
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

export interface PriceFeed {
  /** The feed's contract. */
  contract: string;
  /** Hex ids of the USD price of each token on it. */
  XLM: string;
  USDC: string;
  /** Not traded by the pool; the wallet shows its value. */
  EURC?: string;
}

/** The Chainlink price feed on testnet: one contract, one id per price. */
export const TESTNET_PRICE_FEED: PriceFeed = {
  contract: "CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4",
  XLM: "017be2f55a000332000000000000000000000000000000000000000000000000",
  USDC: "01a80ff216000332000000000000000000000000000000000000000000000000",
  EURC: "01962615c3000332000000000000000000000000000000000000000000000000",
};

/** Extra friendbot accounts merged into the seed provider for XLM. */
const XLM_TOP_UPS = 3;
/** XLM the provider spends on USDC when it has none. */
const XLM_FOR_USDC = "2000";
/** XLM the provider keeps for its own fees and reserve. */
const KEEP_XLM = 50n * 10_000_000n;

function saveAdminSecret(kp: Keypair) {
  const existing = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, "utf8") : "";
  const rest = existing.split("\n").filter((l) => l && !l.startsWith("SWAP_ADMIN_SECRET="));
  writeFileSync(ENV_FILE, [...rest, `SWAP_ADMIN_SECRET=${kp.secret()}`].join("\n") + "\n");
}

async function friendbot(address: string) {
  const res = await fetch(`https://friendbot.stellar.org/?addr=${address}`);
  if (!res.ok) throw new Error(`friendbot failed: ${res.status}`);
}

async function submitClassic(kp: Keypair, passphrase: string, ops: xdr.Operation[]) {
  const horizon = new Horizon.Server(HORIZON_URL);
  const builder = new TransactionBuilder(await horizon.loadAccount(kp.publicKey()), {
    fee: "10000",
    networkPassphrase: passphrase,
  });
  for (const op of ops) builder.addOperation(op);
  const tx = builder.setTimeout(120).build();
  tx.sign(kp);
  await horizon.submitTransaction(tx);
}

const stroops = (balance: string) => {
  const [whole, frac = ""] = balance.split(".");
  return BigInt(whole) * 10_000_000n + BigInt(frac.padEnd(7, "0").slice(0, 7));
};

/** The account's classic XLM and USDC, in stroops (null USDC without a trustline). */
async function balances(address: string, usdcIssuer: string): Promise<{ xlm: bigint; usdc: bigint | null }> {
  const account = await new Horizon.Server(HORIZON_URL).loadAccount(address);
  const native = account.balances.find((b) => b.asset_type === "native");
  const line = account.balances.find(
    (b) => "asset_code" in b && b.asset_code === "USDC" && "asset_issuer" in b && b.asset_issuer === usdcIssuer,
  );
  return { xlm: stroops(native!.balance), usdc: line ? stroops(line.balance) : null };
}

/** The seed provider from relayer/.env, or a new friendbot account saved there. */
async function seedProvider(): Promise<Keypair> {
  const secret = process.env.SWAP_ADMIN_SECRET;
  if (secret) return Keypair.fromSecret(secret);
  const kp = Keypair.random();
  await friendbot(kp.publicKey());
  saveAdminSecret(kp);
  console.log(`seed provider ${kp.publicKey()} (secret saved to relayer/.env)`);
  return kp;
}

/** Uploads the pool code and creates a pool reading `feed`. Returns its contract id. */
async function createPool(chain: Chain, deployer: Keypair, tokens: Record<TokenSymbol, string>, feed: PriceFeed) {
  const wasm = readFileSync(WASM_FILE);
  const wasmHash = Uint8Array.from(hash(wasm));
  console.log(`uploading pq_swap.wasm (${wasm.length} bytes)`);
  await chain.submit(Operation.uploadContractWasm({ wasm }), deployer);
  console.log("creating swap pool");
  const created = await chain.submit(
    Operation.createCustomContract({
      address: Address.fromString(deployer.publicKey()),
      wasmHash,
      salt: Buffer.from(Keypair.random().rawPublicKey()),
      constructorArgs: [
        nativeToScVal(feed.contract, { type: "address" }),
        nativeToScVal(tokens.XLM, { type: "address" }),
        nativeToScVal(tokens.USDC, { type: "address" }),
        xdr.ScVal.scvBytes(Buffer.from(feed.XLM, "hex")),
        xdr.ScVal.scvBytes(Buffer.from(feed.USDC, "hex")),
      ],
    }),
    deployer,
  );
  const pool = String(created.returnValue);
  // The first extension costs more than the relayer's fee cap; its keep-alive then tops it up.
  const keys = await chain.contractKeys(pool);
  keys.push(xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(wasmHash) })));
  await chain.extendTtl(keys, KEEP_ALIVE_LEDGERS, deployer);
  return pool;
}

/**
 * Creates the pool (token A is XLM, token B is USDC) and deposits the seed
 * provider's liquidity. With `oldPool`, first takes everything out of the
 * previous pool, which the seed provider ran. Returns the new pool's id.
 */
export async function setupSwapPool(opts: {
  chain: Chain;
  deployer: Keypair;
  tokens: Record<TokenSymbol, string>;
  usdcIssuer: string;
  feed: PriceFeed;
  oldPool?: string;
}): Promise<string> {
  const { chain, deployer, tokens, usdcIssuer } = opts;
  const pool = await createPool(chain, deployer, tokens, opts.feed);
  const provider = await seedProvider();
  const me = provider.publicKey();

  if (opts.oldPool) {
    const [a, b] = await chain.view<[bigint, bigint]>(me, invokeContract(opts.oldPool, "reserves", []));
    if (BigInt(a) > 0n || BigInt(b) > 0n) {
      console.log(`taking ${a} XLM and ${b} USDC stroops out of the old pool`);
      await chain.submit(
        chain.invokeOp(
          invokeContract(opts.oldPool, "withdraw", [
            nativeToScVal(BigInt(a), { type: "i128" }),
            nativeToScVal(BigInt(b), { type: "i128" }),
            nativeToScVal(me, { type: "address" }),
          ]),
        ),
        provider,
      );
    }
  }

  console.log(`topping up the seed provider with ${XLM_TOP_UPS} friendbot accounts`);
  for (let i = 0; i < XLM_TOP_UPS; i++) {
    const helper = Keypair.random();
    await friendbot(helper.publicKey());
    await submitClassic(helper, chain.networkPassphrase, [Operation.accountMerge({ destination: me })]);
  }
  if ((await balances(me, usdcIssuer)).usdc === null || (await balances(me, usdcIssuer)).usdc === 0n) {
    console.log(`buying USDC with ${XLM_FOR_USDC} XLM on the DEX`);
    const usdc = new Asset("USDC", usdcIssuer);
    await submitClassic(provider, chain.networkPassphrase, [
      Operation.changeTrust({ asset: usdc }),
      Operation.pathPaymentStrictSend({
        sendAsset: Asset.native(),
        sendAmount: XLM_FOR_USDC,
        destination: me,
        destAsset: usdc,
        destMin: "1",
      }),
    ]);
  }

  const held = await balances(me, usdcIssuer);
  const xlm = held.xlm - KEEP_XLM;
  const usdc = held.usdc ?? 0n;
  const amounts = [nativeToScVal(xlm, { type: "i128" }), nativeToScVal(usdc, { type: "i128" })];
  const preview = BigInt(await chain.view<bigint>(me, invokeContract(pool, "preview_deposit", amounts)));
  console.log(`depositing ${xlm} XLM and ${usdc} USDC stroops for ${preview} shares`);
  await chain.submit(
    chain.invokeOp(
      invokeContract(pool, "deposit", [
        nativeToScVal(me, { type: "address" }),
        ...amounts,
        nativeToScVal((preview * 99n) / 100n, { type: "i128" }),
      ]),
    ),
    provider,
  );
  return pool;
}
