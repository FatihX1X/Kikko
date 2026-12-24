import { describe, expect, it, vi } from "vitest";
import { assertEntriesMatch, keypairFromSeed, type Action, type RelayerInfo } from "@kikko/sdk";
import { SentUnsure, signOwnerAction, type ActionRelayer } from "./signing";
import { CTX, entryFor, PASSPHRASE, TOKENS, VAULT } from "./entries.testutil";

const info = {
  networkPassphrase: PASSPHRASE,
  tokens: TOKENS,
  records: CTX.records,
} as unknown as RelayerInfo;
const keypair = keypairFromSeed(new Uint8Array(32).fill(5));
const revoke: Action = { type: "revokeAgent", account: VAULT, agent: "ab".repeat(32) };

function relayerWith(entries: string[], submit = vi.fn(async () => ({ hash: "h", ledger: 1 }))): ActionRelayer & { submit: typeof submit } {
  return { prepare: vi.fn(async () => ({ authEntries: entries, latestLedger: 100 })), submit };
}

describe("assertEntriesMatch", () => {
  it("accepts the exact call", () => {
    expect(() => assertEntriesMatch([entryFor(revoke)], revoke, CTX)).not.toThrow();
  });
  it("refuses a different action, nested calls and no entries", () => {
    const other: Action = { ...revoke, agent: "cd".repeat(32) };
    expect(() => assertEntriesMatch([entryFor(other)], revoke, CTX)).toThrow(/does not match/);
    expect(() => assertEntriesMatch([entryFor(revoke, CTX, true)], revoke, CTX)).toThrow(/does not match/);
    expect(() => assertEntriesMatch([], revoke, CTX)).toThrow(/nothing to sign/);
    // The same action twice is two approvals.
    expect(() => assertEntriesMatch([entryFor(revoke), entryFor(revoke)], revoke, CTX)).toThrow(/more than one/);
  });
});

describe("signOwnerAction", () => {
  it("signs and submits a matching entry", async () => {
    const r = relayerWith([entryFor(revoke)]);
    const res = await signOwnerAction({ relayer: r, action: revoke, signer: VAULT, keypair, info });
    expect(res.hash).toBe("h");
    expect(r.submit).toHaveBeenCalledTimes(1);
    const sent = (r.submit.mock.calls[0] as unknown[])[1] as string[];
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toBe(entryFor(revoke)); // it carries a signature now
  });

  it("refuses a tampered entry and never submits", async () => {
    const tampered = entryFor({ ...revoke, agent: "cd".repeat(32) });
    const r = relayerWith([tampered]);
    await expect(signOwnerAction({ relayer: r, action: revoke, signer: VAULT, keypair, info })).rejects.toThrow(/does not match/);
    expect(r.submit).not.toHaveBeenCalled();
  });

  it("does not sign when cancelled", async () => {
    const r = relayerWith([entryFor(revoke)]);
    await expect(
      signOwnerAction({
        relayer: r,
        action: revoke,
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
    const r = relayerWith([entryFor(revoke)], submit as never);
    await expect(signOwnerAction({ relayer: r, action: revoke, signer: VAULT, keypair, info })).rejects.toBeInstanceOf(SentUnsure);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("asks again once when the signature expired", async () => {
    let n = 0;
    const submit = vi.fn(async () => {
      if (n++ === 0) throw new Error("Signature expired");
      return { hash: "h2", ledger: 2 };
    });
    const r = relayerWith([entryFor(revoke)], submit as never);
    const res = await signOwnerAction({ relayer: r, action: revoke, signer: VAULT, keypair, info });
    expect(res.hash).toBe("h2");
    expect(r.prepare).toHaveBeenCalledTimes(2);
  });
});
