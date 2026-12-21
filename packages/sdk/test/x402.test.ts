import { describe, expect, it } from "vitest";
import { Address, Keypair, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import {
  actionCall,
  authorizedInvocation,
  chooseX402,
  createX402Payment,
  decodeX402,
  encodeX402,
  fetchWithX402,
  generateAgentSeed,
  keypairFromSeed,
  verifyPayload,
  authPayload,
  x402AuthEntry,
  x402LedgerTimeout,
  x402Network,
  x402Problem,
  X402_HEADERS,
  X402_NULL_ACCOUNT,
  type Action,
  type PaymentPayload,
  type PaymentRequired,
  type PaymentRequirements,
  type PrepareResponse,
} from "../src/index.js";

const PASSPHRASE = "Test SDF Network ; September 2015";
const VAULT = StrKey.encodeContract(Buffer.alloc(32, 7));
const SHOP = StrKey.encodeContract(Buffer.alloc(32, 9));
const TOKENS = {
  XLM: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
  USDC: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
};
const owner = keypairFromSeed(new Uint8Array(32).fill(3));

const usdc: PaymentRequirements = {
  scheme: "exact",
  network: "stellar:testnet",
  amount: "100000",
  asset: TOKENS.USDC,
  payTo: SHOP,
  maxTimeoutSeconds: 60,
  extra: { areFeesSponsored: true },
};
const xlm: PaymentRequirements = { ...usdc, asset: TOKENS.XLM, amount: "1000000" };
const required: PaymentRequired = {
  x402Version: 2,
  resource: { url: "https://shop.example/data", description: "data" },
  accepts: [usdc, xlm],
};

/** The unsigned entry a relayer's prepare returns for an action. */
function unsigned(invocation: xdr.SorobanAuthorizedInvocation, signer = VAULT): string {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(signer).toScAddress(),
        nonce: 42n,
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: invocation,
  }).toXDR("base64");
}

const honestPrepare = async (action: Action): Promise<PrepareResponse> => ({
  authEntries: [unsigned(authorizedInvocation(actionCall(action, { tokens: TOKENS })))],
  latestLedger: 5000,
});

const opts = { vault: VAULT, signer: { owner }, networkPassphrase: PASSPHRASE, tokens: TOKENS, prepare: honestPrepare };

describe("x402 basics", () => {
  it("names Stellar networks and encodes headers", () => {
    expect(x402Network(PASSPHRASE)).toBe("stellar:testnet");
    expect(x402Network("Public Global Stellar Network ; September 2015")).toBe("stellar:pubnet");
    expect(x402Network("Standalone Network ; February 2017")).toBeNull();
    expect(decodeX402(encodeX402(required))).toEqual(required);
    expect(x402LedgerTimeout(60)).toBe(12);
    expect(x402LedgerTimeout(1)).toBe(1);
  });

  it("only takes options a Kikko vault can pay", () => {
    expect(x402Problem(usdc, PASSPHRASE, TOKENS)).toBeNull();
    expect(x402Problem({ ...usdc, scheme: "upto" }, PASSPHRASE, TOKENS)).toMatch(/scheme/);
    expect(x402Problem({ ...usdc, network: "stellar:pubnet" }, PASSPHRASE, TOKENS)).toMatch(/network/);
    expect(x402Problem({ ...usdc, extra: {} }, PASSPHRASE, TOKENS)).toMatch(/fee/);
    expect(x402Problem({ ...usdc, asset: StrKey.encodeContract(Buffer.alloc(32, 1)) }, PASSPHRASE, TOKENS)).toMatch(/token/);
    expect(x402Problem({ ...usdc, amount: "0" }, PASSPHRASE, TOKENS)).toMatch(/amount/);
    expect(x402Problem({ ...usdc, amount: "1.5" }, PASSPHRASE, TOKENS)).toMatch(/amount/);
    expect(x402Problem({ ...usdc, payTo: "0xabc" }, PASSPHRASE, TOKENS)).toMatch(/recipient/);
    expect(chooseX402(required, PASSPHRASE, TOKENS)?.token).toBe("USDC");
    expect(chooseX402(required, PASSPHRASE, TOKENS, (c) => c.token === "XLM")?.requirement).toBe(xlm);
    expect(chooseX402({ x402Version: 2, accepts: [{ ...usdc, network: "eip155:8453" }] }, PASSPHRASE, TOKENS)).toBeNull();
  });
});

describe("x402 payments", () => {
  it("signs exactly the transfer, valid for the timeout, in a transaction anyone can settle", async () => {
    const payment = await createX402Payment(required, { requirement: usdc, token: "USDC" }, opts);
    expect(payment.x402Version).toBe(2);
    expect(payment.accepted).toBe(usdc);
    expect(payment.resource).toEqual(required.resource);
    const tx = TransactionBuilder.fromXDR(payment.payload.transaction, PASSPHRASE);
    if ("innerTransaction" in tx) throw new Error("fee bump");
    expect(tx.source).toBe(X402_NULL_ACCOUNT);
    expect(tx.operations).toHaveLength(1);
    const entry = x402AuthEntry(payment, PASSPHRASE);
    const creds = entry.credentials.type === "sorobanCredentialsAddress" ? entry.credentials.address : null;
    expect(creds?.signatureExpirationLedger).toBe(5000 + 12);
    expect(creds?.signature.type).toBe("scvBytes");
    // The vault checks this exact signature on-chain with the owner's ML-DSA-65 key.
    const raw = creds!.signature.type === "scvBytes" ? (creds!.signature.bytes as unknown) : null;
    const sig = raw instanceof Uint8Array ? raw : ((raw as { value: Uint8Array }).value ?? new Uint8Array());
    expect(sig.length).toBe(3309);
    expect(verifyPayload(sig, authPayload(entry, 5000 + 12, PASSPHRASE), owner.publicKey)).toBe(true);
    expect(entry.rootInvocation.subInvocations).toHaveLength(0);
  });

  it("signs with an agent key too", async () => {
    const agent = keypairFromSeed(generateAgentSeed());
    const payment = await createX402Payment(required, { requirement: xlm, token: "XLM" }, { ...opts, signer: { agent } });
    const entry = x402AuthEntry(payment, PASSPHRASE);
    expect(entry.credentials.type === "sorobanCredentialsAddress" && entry.credentials.address.signature.type).toBe("scvMap");
  });

  it("refuses to sign anything but the asked transfer", async () => {
    const choice = { requirement: usdc, token: "USDC" as const };
    const sneaky = (mutate: (a: Action) => Action, signer = VAULT) => async (a: Action): Promise<PrepareResponse> => ({
      authEntries: [unsigned(authorizedInvocation(actionCall(mutate(a), { tokens: TOKENS })), signer)],
      latestLedger: 5000,
    });
    const more = (a: Action) => ({ ...a, amount: "999999999" }) as Action;
    const elsewhere = (a: Action) => ({ ...a, to: Keypair.random().publicKey() }) as Action;
    await expect(createX402Payment(required, choice, { ...opts, prepare: sneaky(more) })).rejects.toThrow(/Nothing was signed/);
    await expect(createX402Payment(required, choice, { ...opts, prepare: sneaky(elsewhere) })).rejects.toThrow(/Nothing was signed/);
    await expect(
      createX402Payment(required, choice, { ...opts, prepare: sneaky((a) => a, StrKey.encodeContract(Buffer.alloc(32, 2))) }),
    ).rejects.toThrow(/Nothing was signed/);
    const nested = async (a: Action): Promise<PrepareResponse> => {
      const call = actionCall(a, { tokens: TOKENS });
      return { authEntries: [unsigned(authorizedInvocation({ ...call, sub: [call] }))], latestLedger: 5000 };
    };
    await expect(createX402Payment(required, choice, { ...opts, prepare: nested })).rejects.toThrow(/Nothing was signed/);
    const two = async (a: Action) => ({ ...(await honestPrepare(a)), authEntries: [...(await honestPrepare(a)).authEntries, ...(await honestPrepare(a)).authEntries] });
    await expect(createX402Payment(required, choice, { ...opts, prepare: two })).rejects.toThrow(/number of signatures/);
    await expect(createX402Payment(required, { requirement: { ...usdc, payTo: VAULT }, token: "USDC" }, opts)).rejects.toThrow(/itself/);
  });
});

describe("fetchWithX402", () => {
  const paidFetch = (calls: RequestInit[]) =>
    (async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push(init ?? {});
      const header = new Headers(init?.headers).get(X402_HEADERS.payment);
      if (!header) {
        return new Response(JSON.stringify(required), { status: 402, headers: { [X402_HEADERS.required]: encodeX402(required) } });
      }
      const payment = decodeX402<PaymentPayload>(header);
      const settle = { success: true, transaction: "ab".repeat(32), network: "stellar:testnet", payer: VAULT };
      return new Response(JSON.stringify({ paid: payment.accepted.amount }), {
        status: 200,
        headers: { [X402_HEADERS.response]: encodeX402(settle) },
      });
    }) as typeof fetch;

  it("pays the first affordable option and retries with the payment", async () => {
    const calls: RequestInit[] = [];
    const res = await fetchWithX402("https://shop.example/data", {}, { ...opts, fetch: paidFetch(calls), maxAmount: { USDC: "50000" } });
    expect(calls).toHaveLength(2);
    expect(res.response.status).toBe(200);
    expect(res.paid?.token).toBe("XLM");
    expect(res.paid?.settlement?.success).toBe(true);
    expect(await res.response.json()).toEqual({ paid: "1000000" });
  });

  it("pays nothing when no option fits", async () => {
    const calls: RequestInit[] = [];
    const res = await fetchWithX402("https://shop.example/data", {}, { ...opts, fetch: paidFetch(calls), maxAmount: { USDC: "1", XLM: "1" } });
    expect(calls).toHaveLength(1);
    expect(res.response.status).toBe(402);
    expect(res.required?.accepts).toHaveLength(2);
    expect(res.paid).toBeUndefined();
  });

  it("passes through answers that need no payment", async () => {
    const plain = (async () => new Response("free", { status: 200 })) as typeof fetch;
    const res = await fetchWithX402("https://shop.example/free", {}, { ...opts, fetch: plain });
    expect(await res.response.text()).toBe("free");
    expect(res.paid).toBeUndefined();
  });
});
