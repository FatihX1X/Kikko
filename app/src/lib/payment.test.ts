import { describe, expect, it } from "vitest";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { cleanNote, MAX_NOTE, parsePayHash, payHashFor, payLinkFor, type PayRequest } from "./payment";

const VAULT = StrKey.encodeContract(Buffer.alloc(32, 1));

describe("payment links", () => {
  it("round-trips a request through a link", () => {
    const req: PayRequest = { to: VAULT, token: "USDC", amount: "105000000", note: "Lunch & coffee" };
    const hash = payHashFor(req);
    expect(hash).toBe(`#/pay/${VAULT}?token=USDC&amount=10.5&note=Lunch+%26+coffee`);
    expect(parsePayHash(hash)).toEqual({ request: req, invalid: false });
    expect(payLinkFor(req, "https://example.org/#/verify")).toBe(`https://example.org/${hash}`);
  });

  it("allows a request without an amount, to a classic account", () => {
    const to = Keypair.random().publicKey();
    const route = parsePayHash(payHashFor({ to, token: "XLM", amount: null, note: "" }));
    expect(route).toEqual({ request: { to, token: "XLM", amount: null, note: "" }, invalid: false });
  });

  it("ignores other pages and refuses broken links", () => {
    expect(parsePayHash("")).toBeNull();
    expect(parsePayHash("#/verify")).toBeNull();
    for (const bad of [
      "#/pay/",
      "#/pay/GABC?token=XLM",
      "#/pay/%E0%A4%A",
      `#/pay/${VAULT}%`,
      `#/pay/${VAULT}?token=BTC`,
      `#/pay/${VAULT}?amount=0`,
      `#/pay/${VAULT}?amount=-1`,
      `#/pay/${VAULT}?amount=1.12345678`,
      `#/pay/${VAULT}?amount=1e3`,
      `#/pay/${VAULT}?amount=abc`,
    ]) {
      expect(parsePayHash(bad), bad).toEqual({ request: null, invalid: true });
    }
  });

  it("keeps notes to one short, plain line", () => {
    expect(cleanNote("  Rent\n\tMarch‮  ")).toBe("Rent March");
    expect(cleanNote("x".repeat(200))).toHaveLength(MAX_NOTE);
    const route = parsePayHash(`#/pay/${VAULT}?note=${encodeURIComponent("a\u0000b")}`);
    expect(route?.request?.note).toBe("a b");
  });
});
