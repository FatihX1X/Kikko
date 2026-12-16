import { describe, expect, it } from "vitest";
import { parseMoveAmount } from "./migrate";
import { walletSignError } from "./wallet";

const MAX = 99_980_000_000n; // 9,998 XLM

describe("parseMoveAmount", () => {
  it("treats an empty field as nothing to move", () => {
    expect(parseMoveAmount("", MAX, "XLM")).toEqual({ value: 0n, error: null });
  });
  it("reads a part of the balance", () => {
    expect(parseMoveAmount("100", MAX, "XLM")).toEqual({ value: 1_000_000_000n, error: null });
    expect(parseMoveAmount("2,5", MAX, "XLM")).toEqual({ value: 25_000_000n, error: null });
  });
  it("allows exactly the maximum", () => {
    expect(parseMoveAmount("9998", MAX, "XLM").error).toBeNull();
  });
  it("refuses more than can leave the account", () => {
    const r = parseMoveAmount("9998.0000001", MAX, "XLM");
    expect(r.value).toBe(0n);
    expect(r.error).toMatch(/More than you can move/);
  });
  it("refuses text that is not a number", () => {
    expect(parseMoveAmount("abc", MAX, "XLM").error).toBeTruthy();
  });
});

describe("walletSignError", () => {
  it("explains a wallet that cannot sign on testnet", () => {
    const msg = walletSignError(new Error("Unknown network passphrase: Test SDF Network ; September 2015"));
    expect(msg).toMatch(/cannot sign on the Stellar test network/);
  });
  it("explains a wallet error object with a code", () => {
    expect(walletSignError({ code: -4, message: "Unknown network passphrase: x" })).toMatch(/different wallet/);
  });
  it("explains a declined request", () => {
    expect(walletSignError({ code: -1, message: "User rejected the request" })).toMatch(/declined/);
  });
});
