import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Address, Keypair, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import {
  actionCall,
  authorizedInvocation,
  decodeAgentKey,
  decodeX402,
  encodeAgentKey,
  encodeX402,
  generateAgentSeed,
  X402_HEADERS,
  type Action,
  type AgentsResponse,
  type PaymentPayload,
  type PaymentRequired,
  LostReplyError,
} from "@kikko/sdk";
import { createServer, everyText, leftToSpend, orderMinOut, resolveRecipient, type KikkoApi, type ResourceFetch } from "../src/server.js";

const VAULT = "CDACKFKYCDY22E534XP5ECW7ZR3QBX74RLZMKPZJKNMCZX5ZGGKDEL3T";
const key = decodeAgentKey(encodeAgentKey(VAULT, generateAgentSeed()));
const MOM = Keypair.random().publicKey();
const STRANGER = Keypair.random().publicKey();
const X = (n: number) => BigInt(Math.round(n * 1e7)).toString();
const POOL = "CCD5WRXTCU3EIZG42ST65LCA6BHAECQO7V7F5M77G6VLF2CVYWHWUEME";
const EURC_XLM = "CBDPZ6IEVTY26ZGJNCEOWEHW5DLKN477FSNIQ565ADH62MRH42UXVFU4";
const TOKENS = {
  XLM: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
  USDC: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  EURC: "CCUUDM434BMZMYWYDITHFXHDMIVTGGD6T2I5UKNX5BSLXLW7HVR4MCGZ",
};

function fakeApi(over: Partial<AgentsResponse["agents"][number]> = {}) {
  const sent: Action[] = [];
  const agents: AgentsResponse = {
    vault: VAULT,
    latestLedger: 1000,
    agents: [
      {
        id: key.id,
        limits: [
          { token: "USDC", tokenContract: "C1", amount: X(50), spent: X(20) },
          { token: "XLM", tokenContract: "C2", amount: X(60), spent: "0" },
        ],
        recipients: [],
        periodLedgers: 17280,
        expiresLedger: 100000,
        periodStart: 900,
        expired: false,
        ...over,
      },
    ],
  };
  const api: KikkoApi = {
    info: async () =>
      ({
        network: "testnet",
        networkPassphrase: "Test SDF Network ; September 2015",
        explorer: "https://explorer",
        tokens: TOKENS,
        pools: { "XLM/USDC": POOL, "EURC/XLM": EURC_XLM },
        features: { swap: true, plans: true },
      }) as never,
    account: async () => ({ address: VAULT, isKikko: true, balances: { XLM: X(100), USDC: X(40), EURC: "0" } }),
    activity: async () => ({ items: [], oldestLedger: 0 }),
    agents: async () => agents,
    plans: async () => ({ vault: VAULT, now: 0, supported: true, recurring: [], orders: [] }),
    swapQuote: async () => ({ tokenIn: "XLM", tokenOut: "USDC", amountIn: X(10), amountOut: X(4), feePerMille: 3 }) as never,
    swapPool: async (pair) =>
      ({
        pair,
        // The XLM/USDC pool is a big one ($5 and $6 a token here), the EURC one is not.
        reserves: [X(1000), X(100)],
        prices: pair === "XLM/USDC" ? ["5000000000000000000", "6000000000000000000"] : ["1070000000000000000", "120000000000000000"],
        feePerMille: 3,
        totalShares: "1000",
        account: { address: VAULT, shares: pair === "XLM/USDC" ? "200" : "0", withdraw: [X(20), X(2)] },
      }) as never,
    depositQuote: async () => ({ shares: "100" }),
    prices: async () => ({ prices: { XLM: "120000000000000000", USDC: "1000000000000000000" }, updated: { XLM: 1, USDC: 1 } }),
    executeAsAgent: async (action) => {
      sent.push(action);
      return { hash: "abc", pending: false } as never;
    },
    prepare: async (action) => ({
      authEntries: [
        new xdr.SorobanAuthorizationEntry({
          credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
            new xdr.SorobanAddressCredentials({
              address: new Address(VAULT).toScAddress(),
              nonce: 9n,
              signatureExpirationLedger: 0,
              signature: xdr.ScVal.scvVoid(),
            }),
          ),
          rootInvocation: authorizedInvocation(actionCall(action, { tokens: TOKENS })),
        }).toXDR("base64"),
      ],
      latestLedger: 1000,
    }),
  };
  return { api, sent };
}

async function connect(api: KikkoApi, fetch?: ResourceFetch) {
  const server = createServer({ api, key, appUrl: "https://app.example/", contacts: { Mom: MOM }, fetch });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    return { text: r.content.map((c) => c.text).join("\n"), isError: !!r.isError };
  };
  return { client, call };
}

describe("Kikko MCP server", () => {
  it("lists its tools", async () => {
    const { client } = await connect(fakeApi().api);
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "kikko_add_liquidity",
      "kikko_add_recurring",
      "kikko_balances",
      "kikko_cancel_order",
      "kikko_cancel_recurring",
      "kikko_overview",
      "kikko_payment_link",
      "kikko_place_order",
      "kikko_plans",
      "kikko_pool",
      "kikko_prices",
      "kikko_recent_activity",
      "kikko_remove_liquidity",
      "kikko_send",
      "kikko_swap",
      "kikko_swap_price",
      "kikko_x402_pay",
      "kikko_x402_quote",
    ]);
  });

  it("shows balances and what is left to spend", async () => {
    const { call } = await connect(fakeApi().api);
    const r = await call("kikko_overview");
    expect(r.isError).toBe(false);
    expect(r.text).toContain("100 XLM");
    expect(r.text).toContain("30 USDC left of 50 USDC");
  });

  it("pays a contact by name within the limit", async () => {
    const f = fakeApi();
    const { call } = await connect(f.api);
    const r = await call("kikko_send", { to: "mom", amount: "12.5", token: "USDC" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("Paid: 12.5 USDC");
    expect(f.sent).toEqual([{ type: "transfer", token: "USDC", from: VAULT, to: MOM, amount: X(12.5) }]);
  });

  it("refuses over the limit, other tokens, unknown names and disallowed recipients", async () => {
    const f = fakeApi();
    const { call } = await connect(f.api);
    expect((await call("kikko_send", { to: MOM, amount: "31", token: "USDC" })).text).toMatch(/Over the limit/);
    expect((await call("kikko_send", { to: MOM, amount: "1", token: "EURC" })).text).toMatch(/may not spend EURC/);
    expect((await call("kikko_send", { to: "Bob", amount: "1", token: "USDC" })).isError).toBe(true);
    expect(f.sent).toHaveLength(0);

    const g = fakeApi({ recipients: [MOM] });
    const c2 = await connect(g.api);
    expect((await c2.call("kikko_send", { to: STRANGER, amount: "1", token: "USDC" })).text).toMatch(/did not allow/);
    expect(g.sent).toHaveLength(0);
  });

  it("says a payment may have gone through when the answer is lost", async () => {
    const lost: KikkoApi = { ...fakeApi().api, executeAsAgent: () => Promise.reject(new LostReplyError()) };
    const r = await (await connect(lost)).call("kikko_send", { to: MOM, amount: "5", token: "USDC" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/may have gone through/);
    expect(r.text).not.toMatch(/did not go through/);
  });

  it("makes a payment link", async () => {
    const { call } = await connect(fakeApi().api);
    const r = await call("kikko_payment_link", { token: "EURC", amount: "5.50", note: "lunch" });
    expect(r.text).toBe(`https://app.example/#/pay/${VAULT}?token=EURC&amount=5.5&note=lunch`);
  });

  it("values the vault at Chainlink prices", async () => {
    const r = await (await connect(fakeApi().api)).call("kikko_prices");
    expect(r.text).toContain("XLM: $0.1200");
    // 100 XLM × 0.12 + 40 USDC × 1
    expect(r.text).toContain("Vault value: about $52.00");
  });

  it("swaps within the limit with a floor on what comes back", async () => {
    const f = fakeApi();
    const { call } = await connect(f.api);
    const r = await call("kikko_swap", { tokenIn: "XLM", tokenOut: "USDC", amount: "10" });
    expect(r.isError).toBe(false);
    expect(f.sent).toEqual([{ type: "swap", account: VAULT, tokenIn: "XLM", tokenOut: "USDC", amountIn: X(10), minOut: X(3.96) }]);
    expect((await call("kikko_swap", { tokenIn: "XLM", tokenOut: "EURC", amount: "61" })).text).toMatch(/Over the limit/);
    // No such pair, and a pair this service has no pool for.
    expect((await call("kikko_swap", { tokenIn: "XLM", tokenOut: "XLM", amount: "1" })).text).toMatch(/no swap pool for that pair/);
    expect((await call("kikko_swap", { tokenIn: "USDC", tokenOut: "EURC", amount: "1" })).text).toMatch(/no swap pool for that pair/);
    expect(f.sent).toHaveLength(1);
    // With a recipient list, the pool must be on it: that very pool.
    const g = fakeApi({ recipients: [MOM, POOL] });
    expect((await (await connect(g.api)).call("kikko_swap", { tokenIn: "XLM", tokenOut: "EURC", amount: "1" })).text).toMatch(/swap pool is not one of them/);
    expect(g.sent).toHaveLength(0);
  });

  it("adds and takes out liquidity", async () => {
    const f = fakeApi();
    const { call } = await connect(f.api);
    expect((await call("kikko_add_liquidity", { pair: "XLM/USDC", first: "5", second: "1" })).isError).toBe(false);
    expect((await call("kikko_remove_liquidity", { pair: "XLM/USDC", percent: 50 })).isError).toBe(false);
    expect(f.sent).toEqual([
      { type: "addLiquidity", account: VAULT, pair: "XLM/USDC", amountA: X(5), amountB: X(1), minShares: "99" },
      { type: "removeLiquidity", account: VAULT, pair: "XLM/USDC", shares: "100", minA: X(9.9), minB: X(0.99) },
    ]);
  });

  it("shows every pool and the vault's part of it", async () => {
    const r = await (await connect(fakeApi().api)).call("kikko_pool");
    expect(r.text).toContain("XLM/USDC: holds 1000 XLM and 100 USDC. The vault has 200 of 1000 shares, worth 20 XLM and 2 USDC if taken out now.\n");
    expect(r.text).toContain("EURC/XLM: holds 1000 EURC and 100 XLM. The vault has no liquidity in it. Low liquidity: it can swap at most about ");
    expect(r.text).not.toContain("EURC/USDC");
  });

  it("sets up repeating payments and price orders within the limit, and stops them", async () => {
    const f = fakeApi();
    const { call } = await connect(f.api);
    const r = await call("kikko_add_recurring", { to: "Mom", token: "USDC", amount: "10", every: "week", times: 4 });
    expect(r.isError).toBe(false);
    expect(f.sent[0]).toMatchObject({ type: "addRecurring", account: VAULT, token: "USDC", to: MOM, amount: X(10), interval: 604800, count: 4 });
    // One payment may not be bigger than the whole limit.
    expect((await call("kikko_add_recurring", { to: "Mom", token: "USDC", amount: "51", every: "day" })).text).toMatch(/at most 50 USDC/);
    expect((await call("kikko_place_order", { pair: "XLM/USDC", side: "sell", amount: "20", price: "0.15" })).isError).toBe(false);
    expect(f.sent[1]).toMatchObject({ type: "placeOrder", account: VAULT, tokenIn: "XLM", tokenOut: "USDC", amountIn: X(20), minOut: X(3) });
    // Buying EURC with 12 XLM at most 6 XLM each: at least 2 EURC.
    expect((await call("kikko_place_order", { pair: "EURC/XLM", side: "buy", amount: "12", price: "6" })).isError).toBe(false);
    expect(f.sent[2]).toMatchObject({ type: "placeOrder", tokenIn: "XLM", tokenOut: "EURC", amountIn: X(12), minOut: X(2) });
    await call("kikko_cancel_recurring", { id: "3" });
    await call("kikko_cancel_order", { id: "4" });
    expect(f.sent.slice(3)).toEqual([
      { type: "cancelRecurring", account: VAULT, id: "3" },
      { type: "cancelOrder", account: VAULT, id: "4" },
    ]);
  });

  it("computes order floors and intervals", () => {
    // Buying XLM with 15 USDC at most 0.15 USDC each: at least 100 XLM.
    expect(orderMinOut("buy", BigInt(X(15)), BigInt(X(0.15)))).toBe(BigInt(X(100)));
    expect(everyText(86_400)).toBe("day");
    expect(everyText(7 * 86_400)).toBe("7 days");
    expect(everyText(3_600)).toBe("hour");
  });

  it("counts a new period as unspent and resolves names", () => {
    const f = { id: "x", limits: [{ token: "USDC" as const, tokenContract: "C", amount: "10", spent: "10" }], recipients: [], periodLedgers: 10, expiresLedger: 99, periodStart: 0, expired: false };
    expect(leftToSpend(f, 5).get("USDC")).toBe(0n);
    expect(leftToSpend(f, 10).get("USDC")).toBe(10n);
    expect(resolveRecipient(` ${MOM} `)).toBe(MOM);
    expect(() => resolveRecipient("nobody")).toThrow();
  });
describe("x402", () => {
    const SHOP = Keypair.random().publicKey();
    const required: PaymentRequired = {
      x402Version: 2,
      resource: { url: "https://shop.example/report", description: "A report" },
      accepts: [
        { scheme: "exact", network: "stellar:testnet", amount: X(0.01), asset: TOKENS.USDC, payTo: SHOP, maxTimeoutSeconds: 60, extra: { areFeesSponsored: true } },
        { scheme: "exact", network: "stellar:testnet", amount: X(0.1), asset: TOKENS.XLM, payTo: SHOP, maxTimeoutSeconds: 60, extra: { areFeesSponsored: true } },
      ],
    };
    /** A shop that wants x402 and serves the report once paid. */
    const shop = () => {
      const payments: PaymentPayload[] = [];
      const fetch: ResourceFetch = async (_url, init) => {
        const header = new Headers(init.headers).get(X402_HEADERS.payment);
        if (!header) return new Response("{}", { status: 402, headers: { [X402_HEADERS.required]: encodeX402(required) } });
        const payment = decodeX402<PaymentPayload>(header);
        payments.push(payment);
        const settle = { success: true, transaction: "ef".repeat(32), network: "stellar:testnet", payer: VAULT };
        return new Response("the report", { status: 200, headers: { [X402_HEADERS.response]: encodeX402(settle) } });
      };
      return { fetch, payments };
    };

    it("tells the price and whether the key can pay it", async () => {
      const r = await (await connect(fakeApi().api, shop().fetch)).call("kikko_x402_quote", { url: "https://shop.example/report" });
      expect(r.isError).toBe(false);
      expect(r.text).toContain("A report");
      expect(r.text).toContain(`0.01 USDC to ${SHOP} (stellar:testnet): can pay`);
      expect(r.text).toContain("0.1 XLM");
      const limited = await (await connect(fakeApi({ recipients: [MOM] }).api, shop().fetch)).call("kikko_x402_quote", { url: "https://shop.example/report" });
      expect(limited.text).toContain("cannot pay: the owner did not allow this recipient");
    });

    it("pays within the asked maximum and returns what the link gives", async () => {
      const s = shop();
      const r = await (await connect(fakeApi().api, s.fetch)).call("kikko_x402_pay", { url: "https://shop.example/report", maxAmount: "0.05", token: "USDC" });
      expect(r.isError).toBe(false);
      expect(r.text).toContain(`Paid 0.01 USDC to ${SHOP}`);
      expect(r.text).toContain("https://explorer/tx/" + "ef".repeat(32));
      expect(r.text).toContain("the report");
      expect(s.payments).toHaveLength(1);
      expect(s.payments[0].accepted.asset).toBe(TOKENS.USDC);
      // The payment is one transfer the agent key signed for the vault.
      const tx = TransactionBuilder.fromXDR(s.payments[0].payload.transaction, "Test SDF Network ; September 2015");
      const op = (tx as unknown as { operations: { auth: xdr.SorobanAuthorizationEntry[] }[] }).operations[0];
      expect(op.auth).toHaveLength(1);
      expect(op.auth[0].credentials.type === "sorobanCredentialsAddress" && op.auth[0].credentials.address.signature.type).toBe("scvMap");
    });

    it("pays nothing above the maximum, over the limit or to a recipient the owner did not allow", async () => {
      const s = shop();
      const cheap = await (await connect(fakeApi().api, s.fetch)).call("kikko_x402_pay", { url: "https://shop.example/report", maxAmount: "0.005" });
      expect(cheap.isError).toBe(true);
      expect(cheap.text).toMatch(/Nothing was paid/);
      const eurc = await (await connect(fakeApi().api, s.fetch)).call("kikko_x402_pay", { url: "https://shop.example/report", maxAmount: "1", token: "EURC" });
      expect(eurc.isError).toBe(true);
      const g = fakeApi({ recipients: [MOM] });
      expect((await (await connect(g.api, s.fetch)).call("kikko_x402_pay", { url: "https://shop.example/report", maxAmount: "1" })).isError).toBe(true);
      expect(s.payments).toHaveLength(0);
    });

    it("never says nothing was paid once the signed payment has left", async () => {
      const after = (reply: () => Promise<Response>): ResourceFetch => async (url, init) =>
        new Headers(init.headers).has(X402_HEADERS.payment) ? reply() : shop().fetch(url, init);
      const pay = async (reply: () => Promise<Response>) =>
        (await connect(fakeApi().api, after(reply))).call("kikko_x402_pay", { url: "https://shop.example/report", maxAmount: "0.05" });
      const settled = { success: true, transaction: "ef".repeat(32), network: "stellar:testnet", payer: VAULT };

      const lost = await pay(async () => {
        throw new Error("The operation was aborted due to timeout");
      });
      expect(lost.isError).toBe(true);
      expect(lost.text).toMatch(/may have been paid/);
      const broken = await pay(async () => new Response("oops", { status: 500, headers: { [X402_HEADERS.response]: encodeX402(settled) } }));
      expect(broken.text).toMatch(/Do not pay again/);
      expect(broken.text).toContain("ef".repeat(32));
      const silent = await pay(async () => new Response("oops", { status: 500 }));
      expect(silent.text).toMatch(/kikko_recent_activity/);
      for (const r of [lost, broken, silent]) expect(r.text).not.toMatch(/nothing was paid/i);
    });

    it("pays nothing for links that are free or not web links", async () => {
      const free: ResourceFetch = async () => new Response("free stuff", { status: 200 });
      const r = await (await connect(fakeApi().api, free)).call("kikko_x402_pay", { url: "https://shop.example/free", maxAmount: "1" });
      expect(r.text).toMatch(/does not ask for payment/);
      expect(r.text).toContain("free stuff");
      const bad = await (await connect(fakeApi().api)).call("kikko_x402_pay", { url: "ftp://shop.example/x", maxAmount: "1" });
      expect(bad.isError).toBe(true);
      const plain = await (await connect(fakeApi().api)).call("kikko_x402_quote", { url: "http://shop.example/x" });
      expect(plain.text).toMatch(/Only https/);
    });
  });
});
