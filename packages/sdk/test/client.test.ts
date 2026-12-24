import { afterEach, describe, expect, it, vi } from "vitest";
import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import {
  actionCall,
  authorizedInvocation,
  isLostReply,
  keypairFromSeed,
  LostReplyError,
  readPaymentRequired,
  RelayerClient,
  type Action,
} from "../src/index.js";

const PASSPHRASE = "Test SDF Network ; September 2015";
const VAULT = StrKey.encodeContract(Buffer.alloc(32, 1));
const SHOP = StrKey.encodeContract(Buffer.alloc(32, 2));
const THIEF = StrKey.encodeContract(Buffer.alloc(32, 3));
const TOKENS = { XLM: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC" };
const owner = keypairFromSeed(new Uint8Array(32).fill(7));
const pay = (to: string): Action => ({ type: "transfer", token: "XLM", from: VAULT, to, amount: "10" });

const entryFor = (action: Action) =>
  new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(VAULT).toScAddress(),
        nonce: 1n,
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: authorizedInvocation(actionCall(action, { tokens: TOKENS })),
  }).toXDR("base64");

/** A relayer that hands over `entries` to sign and answers submits with `submit`. */
function relayer(entries: string[], submit: () => Response | Promise<Response> = () => Response.json({ hash: "ab", ledger: 1 })) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    const path = new URL(url).pathname;
    calls.push(path);
    if (path === "/api/info") return Response.json({ tokens: TOKENS });
    if (path === "/api/prepare") return Response.json({ authEntries: entries, latestLedger: 100 });
    return submit();
  });
  return { client: new RelayerClient("https://relayer.example"), calls };
}
afterEach(() => vi.unstubAllGlobals());

describe("RelayerClient", () => {
  it("signs only the action asked for, once", async () => {
    const good = relayer([entryFor(pay(SHOP))]);
    expect(await good.client.execute(pay(SHOP), VAULT, owner, PASSPHRASE)).toEqual({ hash: "ab", ledger: 1 });
    for (const entries of [[], [entryFor(pay(THIEF))], [entryFor(pay(SHOP)), entryFor(pay(SHOP))]]) {
      const bad = relayer(entries);
      await expect(bad.client.execute(pay(SHOP), VAULT, owner, PASSPHRASE)).rejects.toThrow(/sign/);
      await expect(bad.client.executeAsAgent(pay(SHOP), VAULT, owner, PASSPHRASE)).rejects.toThrow(/sign/);
      expect(bad.calls).not.toContain("/api/submit");
    }
  });

  it("checks against the caller's own contract ids when given", async () => {
    const { client, calls } = relayer([entryFor(pay(SHOP))]);
    const other = { tokens: { XLM: THIEF } };
    await expect(client.execute(pay(SHOP), VAULT, owner, PASSPHRASE, other)).rejects.toThrow(/does not match/);
    expect(calls).toEqual(["/api/prepare"]);
  });

  it("tells a lost answer from a refusal after signing", async () => {
    const gateway = relayer([entryFor(pay(SHOP))], () => new Response("<html>", { status: 504 }));
    await expect(gateway.client.execute(pay(SHOP), VAULT, owner, PASSPHRASE)).rejects.toBeInstanceOf(LostReplyError);
    const cut = relayer([entryFor(pay(SHOP))], () => Promise.reject(new TypeError("fetch failed")));
    await expect(cut.client.execute(pay(SHOP), VAULT, owner, PASSPHRASE)).rejects.toBeInstanceOf(LostReplyError);
    const refused = relayer([entryFor(pay(SHOP))], () => Response.json({ error: "Not enough balance" }, { status: 400 }));
    await expect(refused.client.execute(pay(SHOP), VAULT, owner, PASSPHRASE)).rejects.toThrow("Not enough balance");
    expect(isLostReply(new Error("Not enough balance"))).toBe(false);
  });
});

describe("readPaymentRequired", () => {
  it("reads a price list, and gives up on an endless one", async () => {
    const list = { x402Version: 2, accepts: [] };
    expect(await readPaymentRequired(Response.json(list, { status: 402 }))).toEqual(list);
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(c) {
        sent++;
        c.enqueue(new Uint8Array(16_000).fill(32));
      },
    });
    expect(await readPaymentRequired(new Response(endless, { status: 402 }))).toBeNull();
    expect(sent).toBeLessThan(20);
  });
});
