// An app that lets people use their Kikko vault. It holds no keys and pays no
// fees: it builds a contract call, hands it to Kikko and gets a transaction
// hash back. It knows nothing about Kikko beyond connect.js.
import { Account, Address, Contract, nativeToScVal, rpc, scValToNative, TransactionBuilder, type xdr } from "@stellar/stellar-sdk";
import type { KikkoWallet } from "../../app/public/connect.js";
import network from "../../deployments/testnet.json";

const WALLET = import.meta.env.VITE_WALLET_URL || "https://kikko-xi.vercel.app";
const XLM = network.tokens.XLM;
const POOL = network.pools["XLM/USDC"];
const TIPS = network.x402.payTo;
/** Someone has to be a transaction's source. A vault cannot, so any address will do: Kikko sends the call itself. */
const NOBODY = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const coins = (n: number) => BigInt(Math.round(n * 1e7));

const server = new rpc.Server(network.rpcUrl);

const address = (a: string) => new Address(a).toScVal();
const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });

/** One contract call as a transaction, with nothing signed and nothing simulated. */
const callTx = (contract: string, fn: string, ...args: xdr.ScVal[]) =>
  new TransactionBuilder(new Account(NOBODY, "0"), { fee: "100", networkPassphrase: network.networkPassphrase })
    .addOperation(new Contract(contract).call(fn, ...args))
    .setTimeout(300)
    .build();

async function read<T>(contract: string, fn: string, ...args: xdr.ScVal[]): Promise<T> {
  const sim = await server.simulateTransaction(callTx(contract, fn, ...args));
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error.split("\n")[0]);
  return scValToNative(sim.result!.retval) as T;
}

/** What each button asks the vault for. */
const TRIES: Record<string, (vault: string) => Promise<ReturnType<typeof callTx>>> = {
  tip: async (vault) => callTx(XLM, "transfer", address(vault), address(TIPS), i128(coins(1))),
  swap: async (vault) => {
    const quote = await read<bigint>(POOL, "quote", address(XLM), i128(coins(10)));
    // At most 1% less than quoted, or the pool refuses.
    return callTx(POOL, "swap", address(vault), address(XLM), i128(coins(10)), i128((quote * 99n) / 100n));
  },
  takeover: async (vault) => callTx(vault, "add_agent", nativeToScVal(crypto.getRandomValues(new Uint8Array(32)))),
};

/* ------------------------------------------------------------------ */

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const connect = $<HTMLButtonElement>("#connect");
const tries = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-try]"));
let kikko: KikkoWallet;

function show() {
  const vault = kikko.address;
  connect.hidden = !!vault;
  $("#who").hidden = !vault;
  $("#address").textContent = vault ? `${vault.slice(0, 8)}…${vault.slice(-8)}` : "";
  for (const b of tries) b.disabled = !vault;
}

function log(text: string, hash?: string) {
  const li = document.createElement("li");
  const time = document.createElement("time");
  time.textContent = new Date().toLocaleTimeString("en-GB");
  li.append(time, text);
  if (hash) {
    const a = document.createElement("a");
    a.href = `${network.explorer}/tx/${hash}`;
    a.target = "_blank";
    a.rel = "noreferrer";
    a.textContent = hash;
    li.append(" ", a);
  }
  $("#log .empty")?.remove();
  $("#log").prepend(li);
}

/** Runs one request to Kikko, with the buttons off until it is answered. */
async function ask(what: () => Promise<void>) {
  for (const b of [connect, ...tries]) b.disabled = true;
  try {
    await what();
  } catch (e) {
    log((e as Error).message);
  } finally {
    connect.disabled = false;
    show();
  }
}

try {
  // Loaded from the wallet itself, so an app always speaks the version the wallet does.
  const module = (await import(/* @vite-ignore */ `${WALLET}/connect.js`)) as { KikkoWallet: typeof KikkoWallet };
  kikko = new module.KikkoWallet({ walletUrl: WALLET });
  connect.disabled = false;
  connect.addEventListener("click", () =>
    ask(async () => {
      const { address: vault } = await kikko.getAddress();
      log(`Connected: ${vault}`);
    }),
  );
  $("#leave").addEventListener("click", async () => {
    await kikko.disconnect();
    show();
  });
  for (const b of tries) {
    b.addEventListener("click", () =>
      ask(async () => {
        const tx = await TRIES[b.dataset.try!](kikko.address!);
        const { hash, status } = await kikko.signAndSubmitTransaction(tx.toXDR());
        log(status === "pending" ? "Sent, not confirmed yet:" : "Approved and on Stellar:", hash);
      }),
    );
  }
  show();
} catch {
  const notice = $("#notice");
  notice.textContent = `Kikko could not be reached at ${WALLET}. Reload to try again.`;
  notice.hidden = false;
}
