import { describe, expect, it, vi } from "vitest";
import { Address, nativeToScVal, StrKey, xdr } from "@stellar/stellar-sdk";
import {
  decodeX402,
  encodeX402,
  generateMnemonic,
  keypairFromMnemonic,
  X402_HEADERS,
  x402AuthEntry,
  type Action,
  type PaymentPayload,
  type PaymentRequired,
  type RelayerInfo,
  type SettleResponse,
} from "@kikko/sdk";
import { askPrice, parsePageUrl, payPage, PaymentUnsure } from "./webpay";

const PASSPHRASE = "Test SDF Network ; September 2015";
const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const VAULT = contract(8);
const PAGE = contract(9);
const XLM = contract(1);
const USDC = contract(2);
const info = { networkPassphrase: PASSPHRASE, tokens: { XLM, USDC, EURC: contract(3) } } as unknown as RelayerInfo;
const keypair = keypairFromMnemonic(generateMnemonic());
const URL_ = "https://news.example/story";

const price = (asset: string, amount: string, payTo = PAGE) => ({
  scheme: "exact",
  network: "stellar:testnet",
  amount,
  asset,
  payTo,
  maxTimeoutSeconds: 60,
  extra: { areFeesSponsored: true },
});
const required: PaymentRequired = { x402Version: 2, accepts: [price(XLM, "1000000"), price(USDC, "100000"), price(XLM, "9000000")] };
const ask402 = (r: PaymentRequired = required, headers: Record<string, string> = {}) =>
  new Response("{}", { status: 402, headers: { [X402_HEADERS.required]: encodeX402(r), ...headers } });

/** The relayer's answer to `prepare`: the transfer entry, with `amount` if it lies. */
const prepare = (amount?: string) =>
  vi.fn(async (wanted: Action) => {
    const action = wanted as { from: string; to: string; amount: string };
    return {
      latestLedger: 1000,
      authEntries: [
        new xdr.SorobanAuthorizationEntry({
          credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
            new xdr.SorobanAddressCredentials({
              address: new Address(VAULT).toScAddress(),
              nonce: 5n,
              signatureExpirationLedger: 0,
              signature: xdr.ScVal.scvVoid(),
            }),
          ),
          rootInvocation: new xdr.SorobanAuthorizedInvocation({
            function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
              new xdr.InvokeContractArgs({
                contractAddress: new Address(XLM).toScAddress(),
                functionName: "transfer",
                args: [
                  nativeToScVal(action.from, { type: "address" }),
                  nativeToScVal(action.to, { type: "address" }),
                  nativeToScVal(BigInt(amount ?? action.amount), { type: "i128" }),
                ],
              }),
            ),
            subInvocations: [],
          }),
        }).toXDR("base64") as string,
      ],
    };
  });

async function priced() {
  const res = await askPrice(URL_, info, async () => ask402());
  if (res.kind !== "price") throw new Error(res.kind);
  return res;
}

describe("asking a page for its price", () => {
  it("shows the first price per coin the vault can pay", async () => {
    const page = await priced();
    expect(page.choices.map((c) => [c.token, c.requirement.amount])).toEqual([["XLM", "1000000"], ["USDC", "100000"]]);
  });

  it("opens a free page without paying", async () => {
    expect(await askPrice(URL_, info, async () => new Response("hello"))).toEqual({ kind: "open", content: { text: "hello" } });
  });

  it("explains pages it cannot pay", async () => {
    const other = { ...required, accepts: [price(contract(7), "5")] };
    await expect(askPrice(URL_, info, async () => ask402(other))).rejects.toThrow(/does not accept any coin/);
    await expect(askPrice(URL_, info, async () => new Response("pay", { status: 402 }))).rejects.toThrow(/not in a way Kikko can pay/);
    await expect(askPrice(URL_, info, async () => new Response("", { status: 500 }))).rejects.toThrow(/500/);
    await expect(askPrice(URL_, info, async () => Promise.reject(new TypeError("Failed to fetch")))).rejects.toThrow(/could not be opened/);
  });

  it("only takes https links, or this computer", () => {
    expect(parsePageUrl(" https://a.example/x ")).toBe("https://a.example/x");
    expect(parsePageUrl("http://localhost:8787/x402/demo")).toBe("http://localhost:8787/x402/demo");
    for (const bad of ["a.example", "http://a.example", "javascript:alert(1)", "https://me:pw@a.example"]) {
      expect(() => parsePageUrl(bad), bad).toThrow();
    }
  });
});

describe("paying for a page", () => {
  const settled: SettleResponse = { success: true, transaction: "ab".repeat(32), network: "stellar:testnet", payer: VAULT };

  it("signs the price that was shown and opens the page", async () => {
    const page = await priced();
    const doFetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const payment = decodeX402<PaymentPayload>((init!.headers as Record<string, string>)[X402_HEADERS.payment]);
      expect(payment.accepted).toEqual(required.accepts[0]);
      expect(x402AuthEntry(payment, PASSPHRASE).credentials.type).toBe("sorobanCredentialsAddress");
      return new Response(JSON.stringify({ story: 1 }), { status: 200, headers: { [X402_HEADERS.response]: encodeX402(settled) } });
    });
    const paid = await payPage({ page, token: "XLM", vault: VAULT, keypair, info, prepare: prepare(), fetch: doFetch as typeof fetch });
    expect(paid.content).toEqual({ json: { story: 1 } });
    expect(paid.settlement?.transaction).toBe(settled.transaction);
  });

  it("signs nothing when the relayer swaps the amount", async () => {
    const page = await priced();
    const doFetch = vi.fn();
    await expect(payPage({ page, token: "XLM", vault: VAULT, keypair, info, prepare: prepare("9000000"), fetch: doFetch })).rejects.toThrow(/Nothing was signed/);
    expect(doFetch).not.toHaveBeenCalled();
  });

  it("tells a refused payment from one that may have gone through", async () => {
    const page = await priced();
    const pay = (reply: () => Promise<Response>) => payPage({ page, token: "XLM", vault: VAULT, keypair, info, prepare: prepare(), fetch: reply as typeof fetch });
    const failed = (errorReason: string) => encodeX402({ success: false, errorReason, transaction: "", network: "stellar:testnet" });
    await expect(pay(async () => ask402(required, { [X402_HEADERS.response]: failed("insufficient_funds") }))).rejects.toThrow(/not have enough XLM.*Nothing was paid/);
    await expect(pay(async () => ask402(required, { [X402_HEADERS.response]: failed("invalid_transaction_state") }))).rejects.toThrow(/Nothing was paid/);
    await expect(pay(async () => ask402(required, { [X402_HEADERS.response]: failed("settlement_pending") }))).rejects.toBeInstanceOf(PaymentUnsure);
    await expect(pay(async () => Promise.reject(new TypeError("Failed to fetch")))).rejects.toBeInstanceOf(PaymentUnsure);
  });
});
