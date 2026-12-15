import { describe, expect, it, vi } from "vitest";
import { keypairFromSeed, toBase64, type Action, type RelayerInfo } from "@kikko/sdk";
import { assertEntriesMatch, SentUnsure, signOwnerAction, type ActionRelayer } from "./signing";
import { CTX, entryFor, PASSPHRASE, TOKENS, VAULT } from "./entries.testutil";

const info = {
  networkPassphrase: PASSPHRASE,
  tokens: TOKENS,
} as unknown as RelayerInfo;
const keypair = keypairFromSeed(new Uint8Array(32).fill(5));
const otherKey = toBase64(keypairFromSeed(new Uint8Array(32).fill(7)).publicKey);
const rotate: Action = { type: "rotate", account: VAULT, newPublicKey: toBase64(keypairFromSeed(new Uint8Array(32).fill(6)).publicKey) };

function relayerWith(entries: string[], submit = vi.fn(async () => ({ hash: "h", ledger: 1 }))): ActionRelayer & { submit: typeof submit } {
  return { prepare: vi.fn(async () => ({ authEntries: entries, latestLedger: 100 })), submit };
}

describe("assertEntriesMatch", () => {
  it("accepts the exact call", () => {
    expect(() => assertEntriesMatch([entryFor(rotate)], rotate, CTX)).not.toThrow();
  });
  it("refuses a different action, nested calls and no entries", () => {
    const other: Action = { ...rotate, newPublicKey: otherKey };
    expect(() => assertEntriesMatch([entryFor(other)], rotate, CTX)).toThrow(/does not match/);
    expect(() => assertEntriesMatch([entryFor(rotate, CTX, true)], rotate, CTX)).toThrow(/does not match/);
    expect(() => assertEntriesMatch([], rotate, CTX)).toThrow(/nothing to sign/);
  });
});

describe("signOwnerAction", () => {
  it("signs and submits a matching entry", async () => {
    const r = relayerWith([entryFor(rotate)]);
    const res = await signOwnerAction({ relayer: r, action: rotate, signer: VAULT, keypair, info });
    expect(res.hash).toBe("h");
    expect(r.submit).toHaveBeenCalledTimes(1);
    const sent = (r.submit.mock.calls[0] as unknown[])[1] as string[];
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toBe(entryFor(rotate)); // it carries a signature now
  });

  it("refuses a tampered entry and never submits", async () => {
    const tampered = entryFor({ ...rotate, newPublicKey: otherKey });
    const r = relayerWith([tampered]);
    await expect(signOwnerAction({ relayer: r, action: rotate, signer: VAULT, keypair, info })).rejects.toThrow(/does not match/);
    expect(r.submit).not.toHaveBeenCalled();
  });

  it("does not sign when cancelled", async () => {
    const r = relayerWith([entryFor(rotate)]);
    await expect(
      signOwnerAction({
        relayer: r,
        action: rotate,
        signer: VAULT,
        keypair,
        info,
        beforeSign: () => {
          throw new Error("Cancelled");
        },
      }),
    ).rejects.toThrow("Cancelled");
    expect(r.submit).not.toHaveBeenCalled();
  });

  it("reports a lost reply as SentUnsure without signing twice", async () => {
    const submit = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    const r = relayerWith([entryFor(rotate)], submit as never);
    await expect(signOwnerAction({ relayer: r, action: rotate, signer: VAULT, keypair, info })).rejects.toBeInstanceOf(SentUnsure);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("asks again once when the signature expired", async () => {
    let n = 0;
    const submit = vi.fn(async () => {
      if (n++ === 0) throw new Error("Signature expired");
      return { hash: "h2", ledger: 2 };
    });
    const r = relayerWith([entryFor(rotate)], submit as never);
    const res = await signOwnerAction({ relayer: r, action: rotate, signer: VAULT, keypair, info });
    expect(res.hash).toBe("h2");
    expect(r.prepare).toHaveBeenCalledTimes(2);
  });
});
