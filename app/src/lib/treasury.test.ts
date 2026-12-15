import { describe, expect, it } from "vitest";
import { keypairFromSeed, toBase64, toHex, keyHash, type Action, type Proposal } from "@kikko/sdk";
import {
  assertProposalSafe,
  buildProposalAction,
  canApprove,
  canRetry,
  decodePublicKey,
  MAX_VALIDITY_AHEAD,
  parseSignerKeys,
  signerIdOf,
} from "./treasury";
import { CTX, entryFor, TREASURY } from "./entries.testutil";

const kp = (n: number) => keypairFromSeed(new Uint8Array(32).fill(n));
const own = kp(1).publicKey;
const k2 = toBase64(kp(2).publicKey);
const k3 = toBase64(kp(3).publicKey);

describe("parseSignerKeys", () => {
  it("puts your key first and accepts pasted keys", () => {
    const r = parseSignerKeys(`${k2}\n  ${k3}\n`, own);
    expect(r.error).toBeNull();
    expect(r.keys).toHaveLength(3);
    expect(toBase64(r.keys[0])).toBe(toBase64(own));
  });
  it("works with no other keys", () => {
    expect(parseSignerKeys("", own).keys).toHaveLength(1);
  });
  it("rejects bad length, junk and duplicates, and skips your own key", () => {
    expect(parseSignerKeys(toBase64(new Uint8Array(10)), own).error).toMatch(/wrong length/);
    expect(parseSignerKeys("key!!", own).error).toMatch(/not a valid key/);
    expect(parseSignerKeys(`${k2} ${k2}`, own).error).toMatch(/twice/);
    expect(parseSignerKeys(toBase64(own), own)).toEqual({ keys: [own], error: null });
  });
  it("allows at most 10 signers in total", () => {
    const nine = Array.from({ length: 9 }, (_, i) => toBase64(kp(10 + i).publicKey)).join("\n");
    expect(parseSignerKeys(nine, own).error).toBeNull();
    const ten = `${nine}\n${toBase64(kp(40).publicKey)}`;
    expect(parseSignerKeys(ten, own).error).toMatch(/At most 10/);
  });
});

describe("buildProposalAction", () => {
  const signers = [signerIdOf(toBase64(own)), signerIdOf(k2)];
  it("validates sends", () => {
    expect(() => buildProposalAction({ kind: "send", treasury: TREASURY, token: "XLM", to: "nope", amount: "1" })).toThrow(/valid Stellar/);
    const to = "GDATKIQPAOAAJ5JXLVQWLT7VNGZHCAH2A2PYVZ3FPU6N3JV5RF7KGC5B";
    expect(() => buildProposalAction({ kind: "send", treasury: TREASURY, token: "XLM", to, amount: "0" })).toThrow(/greater than zero/);
    expect(() => buildProposalAction({ kind: "send", treasury: TREASURY, token: "XLM", to, amount: "x" })).toThrow();
    expect(buildProposalAction({ kind: "send", treasury: TREASURY, token: "XLM", to, amount: "1.5" })).toEqual({
      type: "transfer",
      token: "XLM",
      from: TREASURY,
      to,
      amount: "15000000",
    });
  });
  it("validates signer changes", () => {
    expect(() => buildProposalAction({ kind: "addSigner", treasury: TREASURY, publicKey: k2, currentSigners: signers })).toThrow(/already a signer/);
    expect(buildProposalAction({ kind: "addSigner", treasury: TREASURY, publicKey: k3, currentSigners: signers }).type).toBe("addSigner");
    expect(() => buildProposalAction({ kind: "removeSigner", treasury: TREASURY, signer: signers[0], currentSigners: signers, threshold: 2 })).toThrow(/too few/);
    expect(buildProposalAction({ kind: "removeSigner", treasury: TREASURY, signer: signers[0], currentSigners: signers, threshold: 1 }).type).toBe("removeSigner");
    expect(() => buildProposalAction({ kind: "setThreshold", treasury: TREASURY, threshold: 3, signerCount: 2 })).toThrow();
    expect(buildProposalAction({ kind: "setThreshold", treasury: TREASURY, threshold: 2, signerCount: 2 })).toEqual({ type: "setThreshold", treasury: TREASURY, threshold: 2 });
  });
});

function proposal(action: Action, over: Partial<Proposal> = {}): Proposal {
  return {
    id: "p1",
    treasury: TREASURY,
    action,
    authEntries: [entryFor(action)],
    validUntilLedger: 1000,
    threshold: 2,
    approvals: [],
    status: "open",
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
    ...over,
  };
}

describe("assertProposalSafe", () => {
  const action: Action = { type: "setThreshold", treasury: TREASURY, threshold: 2 };
  it("accepts a matching proposal", () => {
    expect(() => assertProposalSafe(proposal(action), { treasury: TREASURY, ctx: CTX, expected: action, latestLedger: 900 })).not.toThrow();
  });
  it("refuses a different treasury, a different action, tampered entries and long validity", () => {
    expect(() => assertProposalSafe(proposal(action, { treasury: "C".padEnd(56, "A") }), { treasury: TREASURY, ctx: CTX })).toThrow(/different treasury/);
    expect(() => assertProposalSafe(proposal(action), { treasury: TREASURY, ctx: CTX, expected: { ...action, threshold: 1 } })).toThrow(/not what you asked/);
    const other: Action = { type: "setThreshold", treasury: TREASURY, threshold: 1 };
    expect(() => assertProposalSafe(proposal(action, { authEntries: [entryFor(other)] }), { treasury: TREASURY, ctx: CTX })).toThrow(/does not match/);
    expect(() => assertProposalSafe(proposal(action, { authEntries: [entryFor(action, CTX, true)] }), { treasury: TREASURY, ctx: CTX })).toThrow(/does not match/);
    expect(() =>
      assertProposalSafe(proposal(action, { validUntilLedger: 1000 + MAX_VALIDITY_AHEAD + 1 }), { treasury: TREASURY, ctx: CTX, latestLedger: 1000 }),
    ).toThrow(/too long/);
  });
});

describe("approval rules", () => {
  const action: Action = { type: "setThreshold", treasury: TREASURY, threshold: 2 };
  const me = toHex(keyHash(own));
  it("lets a signer approve once while open or failed", () => {
    expect(canApprove(proposal(action), me, [me])).toBe(true);
    expect(canApprove(proposal(action), me, [])).toBe(false);
    expect(canApprove(proposal(action, { approvals: [{ signer: me, at: "" }] }), me, [me])).toBe(false);
    expect(canApprove(proposal(action, { status: "executed" }), me, [me])).toBe(false);
    expect(canApprove(proposal(action, { status: "failed" }), me, [me])).toBe(true);
  });
  it("offers a retry only for failed proposals with enough approvals", () => {
    const two = [{ signer: "a", at: "" }, { signer: "b", at: "" }];
    expect(canRetry(proposal(action, { status: "failed", approvals: two }))).toBe(true);
    expect(canRetry(proposal(action, { status: "failed", approvals: two.slice(1) }))).toBe(false);
    expect(canRetry(proposal(action, { status: "open", approvals: two }))).toBe(false);
  });
  it("decodes only 1952-byte keys", () => {
    expect(decodePublicKey(k2)).toHaveLength(1952);
  });
});
