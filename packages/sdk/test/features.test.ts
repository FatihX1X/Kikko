import { describe, expect, it } from "vitest";
import { Address, Keypair, nativeToScVal, scValToNative, StrKey, xdr } from "@stellar/stellar-sdk";
import {
  actionCall,
  actionSigner,
  authorizedInvocation,
  entryMatchesAction,
  isLowOnLiquidity,
  mostSwappable,
  openCall,
  pairOf,
  pairTokens,
  toBase64 as toBase64Key,
  type Action,
  AGENT_CONTEXT,
  agentSignatureScVal,
  applyTreasuryApprovals,
  authPayload,
  decodeAgentKey,
  encodeAgentKey,
  generateAgentSeed,
  hashDocument,
  keyHash,
  keypairFromSeed,
  prepareAgentSignatures,
  scStruct,
  signAuthEntryAsAgent,
  signDocument,
  signTreasuryApproval,
  toHex,
  TREASURY_CONTEXT,
  treasuryPayloads,
  verifyDocumentProof,
  verifyPayload,
  verifyTreasuryApproval,
} from "../src/index.js";

const PASSPHRASE = "Test SDF Network ; September 2015";
const VAULT = StrKey.encodeContract(Buffer.alloc(32, 1));
const TOKEN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

function entryFor(address: string, nonce = 1n): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({
        address: new Address(address).toScAddress(),
        nonce,
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(TOKEN).toScAddress(),
          functionName: "transfer",
          args: [
            nativeToScVal(address, { type: "address" }),
            nativeToScVal(Keypair.random().publicKey(), { type: "address" }),
            nativeToScVal(10n, { type: "i128" }),
          ],
        }),
      ),
      subInvocations: [],
    }),
  });
}

function signatureOf(entry: xdr.SorobanAuthorizationEntry): xdr.ScVal {
  const c = entry.credentials;
  if (c.type !== "sorobanCredentialsAddressV2") throw new Error(c.type);
  return c.addressV2.signature;
}

const seed = (n: number) => new Uint8Array(32).fill(n);

describe("contract values", () => {
  it("encodes structs with sorted symbol keys", () => {
    const v = scStruct({ signer: xdr.ScVal.scvU32(1), amount: xdr.ScVal.scvU32(2), token: xdr.ScVal.scvU32(3) });
    if (v.type !== "scvMap") throw new Error(v.type);
    expect(v.map!.map((e) => e.key.toString())).toEqual(
      ["amount", "signer", "token"].map((k) => xdr.ScVal.scvSymbol(k).toString()),
    );
  });
});

describe("agent keys", () => {
  it("round-trips the text form and refuses anything else", () => {
    const s = generateAgentSeed();
    const text = encodeAgentKey(VAULT, s);
    const decoded = decodeAgentKey(`  ${text}\n`);
    expect(decoded.vault).toBe(VAULT);
    expect(decoded.seed).toEqual(s);
    expect(decoded.keypair.publicKey).toEqual(keypairFromSeed(s).publicKey);
    expect(decoded.id).toBe(toHex(keyHash(decoded.keypair.publicKey)));
    expect(() => decodeAgentKey(text.replace("kikko-agent-1", "other"))).toThrow();
    expect(() => decodeAgentKey(text.slice(0, -2))).toThrow();
    expect(() => decodeAgentKey(`${text}:extra`)).toThrow();
    expect(() => encodeAgentKey("GABC", s)).toThrow();
  });

  it("signs a vault entry with the agent context", async () => {
    const agent = keypairFromSeed(seed(7));
    const entry = entryFor(VAULT);
    const signed = await signAuthEntryAsAgent(entry, agent, 500, PASSPHRASE);
    const sig = signatureOf(signed);
    if (sig.type !== "scvMap") throw new Error(sig.type);
    const [agentField, signatureField] = sig.map!;
    expect(agentField.key.toString()).toBe(xdr.ScVal.scvSymbol("agent").toString());
    expect(agentField.val.toString()).toBe(xdr.ScVal.scvBytes(keyHash(agent.publicKey)).toString());
    const raw = signatureField.val;
    if (raw.type !== "scvBytes") throw new Error(raw.type);
    const payload = authPayload(signed, 500, PASSPHRASE);
    expect(verifyPayload(new Uint8Array(raw.bytes.value), payload, agent.publicKey, AGENT_CONTEXT)).toBe(true);
    // An owner-context check must not accept it.
    expect(verifyPayload(new Uint8Array(raw.bytes.value), payload, agent.publicKey)).toBe(false);
    expect(agentSignatureScVal(agent.publicKey, new Uint8Array(raw.bytes.value)).toXdr("base64")).toBe(sig.toXdr("base64"));
  });

  it("refuses to sign for another vault", async () => {
    const other = StrKey.encodeContract(Buffer.alloc(32, 2));
    const prep = { authEntries: [entryFor(other).toXdr("base64")], latestLedger: 100 };
    await expect(prepareAgentSignatures(prep, VAULT, keypairFromSeed(seed(7)), PASSPHRASE)).rejects.toThrow();
  });
});

describe("treasury approvals", () => {
  const TREASURY = StrKey.encodeContract(Buffer.alloc(32, 9));
  const signers = [1, 2, 3].map((n) => keypairFromSeed(seed(n)));
  const entries = [entryFor(TREASURY, 5n).toXdr("base64")];

  it("verifies only the signer's own approval of this proposal", () => {
    const a = signTreasuryApproval(entries, 900, PASSPHRASE, signers[0]);
    expect(a.signer).toBe(toHex(keyHash(signers[0].publicKey)));
    expect(verifyTreasuryApproval(entries, 900, PASSPHRASE, signers[0].publicKey, a)).toBe(true);
    // Another key, another expiration, another proposal or a missing signature all fail.
    expect(verifyTreasuryApproval(entries, 900, PASSPHRASE, signers[1].publicKey, a)).toBe(false);
    expect(verifyTreasuryApproval(entries, 901, PASSPHRASE, signers[0].publicKey, a)).toBe(false);
    const other = [entryFor(TREASURY, 6n).toXdr("base64")];
    expect(verifyTreasuryApproval(other, 900, PASSPHRASE, signers[0].publicKey, a)).toBe(false);
    expect(verifyTreasuryApproval(entries, 900, PASSPHRASE, signers[0].publicKey, { ...a, signatures: [] })).toBe(false);
    expect(
      verifyTreasuryApproval(entries, 900, PASSPHRASE, signers[0].publicKey, { ...a, signatures: ["!!"] }),
    ).toBe(false);
  });

  it("puts approvals on the entry sorted by signer, with the treasury context", async () => {
    const approvals = [signers[2], signers[0]].map((s) => signTreasuryApproval(entries, 900, PASSPHRASE, s));
    const [signed] = await applyTreasuryApprovals(entries, 900, PASSPHRASE, approvals);
    const entry = xdr.SorobanAuthorizationEntry.fromXdr(signed, "base64");
    const sig = signatureOf(entry);
    if (sig.type !== "scvVec") throw new Error(sig.type);
    const ids = sig.vec!.map((a) => {
      if (a.type !== "scvMap") throw new Error(a.type);
      const signer = a.map!.find((f) => f.key.toString() === xdr.ScVal.scvSymbol("signer").toString())!.val;
      if (signer.type !== "scvBytes") throw new Error(signer.type);
      return toHex(new Uint8Array(signer.bytes.value));
    });
    expect(ids).toEqual([...approvals.map((a) => a.signer)].sort());
    const [payload] = treasuryPayloads(entries, 900, PASSPHRASE);
    expect(authPayload(entry, 900, PASSPHRASE)).toEqual(payload);
    const first = sig.vec![0];
    if (first.type !== "scvMap") throw new Error(first.type);
    const raw = first.map!.find((f) => f.key.toString() === xdr.ScVal.scvSymbol("signature").toString())!.val;
    if (raw.type !== "scvBytes") throw new Error(raw.type);
    const key = signers.find((s) => toHex(keyHash(s.publicKey)) === ids[0])!;
    expect(verifyPayload(new Uint8Array(raw.bytes.value), payload, key.publicKey, TREASURY_CONTEXT)).toBe(true);
  });
});

describe("document proofs", () => {
  it("proves who signed which file, offline", () => {
    const kp = keypairFromSeed(seed(4));
    const file = new TextEncoder().encode("contract v1");
    const doc = hashDocument(file);
    const proof = signDocument(doc, kp, VAULT);
    expect(proof.signer).toBe(VAULT);
    expect(verifyDocumentProof(proof)).toBe(true);
    expect(verifyDocumentProof(proof, doc)).toBe(true);
    // A changed file, a swapped key or an edited hash do not pass.
    expect(verifyDocumentProof(proof, hashDocument(new TextEncoder().encode("contract v2")))).toBe(false);
    const other = keypairFromSeed(seed(5));
    expect(verifyDocumentProof({ ...proof, publicKey: signDocument(doc, other).publicKey })).toBe(false);
    expect(verifyDocumentProof({ ...proof, document: toHex(new Uint8Array(32)) })).toBe(false);
    expect(verifyDocumentProof(JSON.parse("{}"))).toBe(false);
    expect(() => signDocument(new Uint8Array(10), kp)).toThrow();
  });
});

describe("swap checks", () => {
  const XLM_ID = StrKey.encodeContract(Buffer.alloc(32, 2));
  const USDC_ID = StrKey.encodeContract(Buffer.alloc(32, 3));
  const POOL = StrKey.encodeContract(Buffer.alloc(32, 5));
  const EURC_ID = StrKey.encodeContract(Buffer.alloc(32, 4));
  const EURC_POOL = StrKey.encodeContract(Buffer.alloc(32, 6));
  const ctx = { tokens: { XLM: XLM_ID, USDC: USDC_ID, EURC: EURC_ID }, pools: { "XLM/USDC": POOL, "EURC/XLM": EURC_POOL } };
  const swap: Action = { type: "swap", account: VAULT, tokenIn: "USDC", tokenOut: "XLM", amountIn: "500", minOut: "200" };

  function entry(root: xdr.SorobanAuthorizedInvocation, signer = VAULT) {
    return new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
        new xdr.SorobanAddressCredentials({
          address: new Address(signer).toScAddress(),
          nonce: 3n,
          signatureExpirationLedger: 0,
          signature: xdr.ScVal.scvVoid(),
        }),
      ),
      rootInvocation: root,
    }).toXdr("base64");
  }

  it("signs the swap together with the payment into the pool, and nothing else", () => {
    const call = actionCall(swap, ctx);
    expect(call.contract).toBe(POOL);
    expect(call.fn).toBe("swap");
    expect(call.sub).toHaveLength(1);
    expect(call.sub![0].contract).toBe(USDC_ID);
    expect(call.sub![0].fn).toBe("transfer");
    expect(entryMatchesAction(entry(authorizedInvocation(call)), swap, ctx)).toBe(true);

    // Without the payment, with a bigger payment, to someone else, or a lower floor: refused.
    expect(entryMatchesAction(entry(authorizedInvocation({ ...call, sub: [] })), swap, ctx)).toBe(false);
    const other = actionCall({ ...swap, amountIn: "501" } as Action, ctx);
    expect(entryMatchesAction(entry(authorizedInvocation({ ...call, sub: other.sub })), swap, ctx)).toBe(false);
    const thief = Keypair.random().publicKey();
    const stolen = { ...call.sub![0], args: [call.sub![0].args[0], nativeToScVal(thief, { type: "address" }), call.sub![0].args[2]] };
    expect(entryMatchesAction(entry(authorizedInvocation({ ...call, sub: [stolen] })), swap, ctx)).toBe(false);
    expect(entryMatchesAction(entry(authorizedInvocation(actionCall({ ...swap, minOut: "1" } as Action, ctx))), swap, ctx)).toBe(false);
    expect(entryMatchesAction(entry(authorizedInvocation(call), StrKey.encodeContract(Buffer.alloc(32, 9))), swap, ctx)).toBe(false);
    // No pool on this deployment: nothing matches.
    expect(entryMatchesAction(entry(authorizedInvocation(call)), swap, { tokens: ctx.tokens })).toBe(false);
  });

  it("each pair has its own pool, whichever way the swap goes", () => {
    const buy: Action = { type: "swap", account: VAULT, tokenIn: "XLM", tokenOut: "EURC", amountIn: "500", minOut: "80" };
    const sell: Action = { ...buy, tokenIn: "EURC", tokenOut: "XLM" };
    for (const [a, paid] of [[buy, XLM_ID], [sell, EURC_ID]] as const) {
      const call = actionCall(a, ctx);
      expect(call.contract).toBe(EURC_POOL);
      expect(call.sub![0].contract).toBe(paid);
      expect(entryMatchesAction(entry(authorizedInvocation(call)), a, ctx)).toBe(true);
    }
    // A swap for EURC never matches one at the other pool: that would pay out USDC.
    expect(entryMatchesAction(entry(authorizedInvocation(actionCall({ ...buy, tokenOut: "USDC" }, ctx))), buy, ctx)).toBe(false);
    // An order names its pool too.
    const order: Action = { type: "placeOrder", account: VAULT, tokenIn: "XLM", tokenOut: "EURC", amountIn: "5", minOut: "1", expiresAt: 9 };
    expect(scValToNative(actionCall(order, ctx).args[0])).toBe(EURC_POOL);
    // No pool for the pair, or no such pair: nothing to sign.
    expect(() => actionCall({ ...buy, tokenIn: "USDC" }, ctx)).toThrow();
    expect(() => actionCall({ ...buy, tokenOut: "XLM" }, ctx)).toThrow();
  });

  it("names a pair the same way round, whichever token comes first", () => {
    expect(pairOf("USDC", "EURC")).toBe("EURC/USDC");
    expect(pairOf("EURC", "USDC")).toBe("EURC/USDC");
    expect(pairOf("XLM", "EURC")).toBe("EURC/XLM");
    expect(pairOf("XLM", "XLM")).toBeNull();
    expect(pairTokens("EURC/XLM")).toEqual(["EURC", "XLM"]);
  });

  it("a deposit approves only the tokens it puts in, into the pool", () => {
    const both: Action = { type: "addLiquidity", account: VAULT, pair: "XLM/USDC", amountA: "70", amountB: "30", minShares: "5" };
    const call = actionCall(both, ctx);
    expect(call.fn).toBe("deposit");
    expect(call.sub!.map((c) => c.contract)).toEqual([XLM_ID, USDC_ID]);
    expect(entryMatchesAction(entry(authorizedInvocation(call)), both, ctx)).toBe(true);
    // A deposit of one token approves only that one.
    const usdcOnly: Action = { ...both, amountA: "0" } as Action;
    expect(actionCall(usdcOnly, ctx).sub!.map((c) => c.contract)).toEqual([USDC_ID]);
    expect(entryMatchesAction(entry(authorizedInvocation(call)), usdcOnly, ctx)).toBe(false);
    // A payment to someone other than the pool is refused.
    const thief = Keypair.random().publicKey();
    const stolen = call.sub!.map((c) => ({ ...c, args: [c.args[0], nativeToScVal(thief, { type: "address" }), c.args[2]] }));
    expect(entryMatchesAction(entry(authorizedInvocation({ ...call, sub: stolen })), both, ctx)).toBe(false);
  });

  it("a withdrawal approves nothing under it", () => {
    const out: Action = { type: "removeLiquidity", account: VAULT, pair: "XLM/USDC", shares: "9", minA: "1", minB: "0" };
    const call = actionCall(out, ctx);
    expect(call.fn).toBe("withdraw");
    expect(call.sub ?? []).toHaveLength(0);
    expect(entryMatchesAction(entry(authorizedInvocation(call)), out, ctx)).toBe(true);
    const sneaky = { ...call, sub: actionCall(swap, ctx).sub };
    expect(entryMatchesAction(entry(authorizedInvocation(sneaky)), out, ctx)).toBe(false);
  });
});

describe("small pools", () => {
  const usd = (cents: bigint) => (cents * 10n ** 16n).toString();
  // 11.95 EURC at $1.07 and 2,040 XLM at $0.12
  const small = { pair: "EURC/XLM" as const, reserves: ["119500000", "20400000000"] as [string, string], prices: [usd(107n), usd(12n)] as [string, string], feePerMille: 3 };

  it("are called low on liquidity until both sides are worth $500", () => {
    expect(isLowOnLiquidity(small)).toBe(true);
    expect(isLowOnLiquidity({ ...small, reserves: ["6000000000", "20400000000"] })).toBe(true);
    expect(isLowOnLiquidity({ ...small, reserves: ["6000000000", "50000000000"] })).toBe(false);
  });

  it("can swap no more than what they can pay out", () => {
    const out = (amountIn: bigint, priceIn: string, priceOut: string) => (amountIn * BigInt(priceIn) * 997n) / (BigInt(priceOut) * 1000n);
    const xlm = mostSwappable(small, "XLM");
    const paid = out(xlm, small.prices[1], small.prices[0]);
    expect(paid <= 119_500_000n && paid >= 118_000_000n).toBe(true);
    const eurc = mostSwappable(small, "EURC");
    const got = out(eurc, small.prices[0], small.prices[1]);
    expect(got <= 20_400_000_000n && got >= 20_100_000_000n).toBe(true);
    expect(mostSwappable(small, "USDC")).toBe(0n);
    expect(mostSwappable({ ...small, prices: ["0", "0"] }, "XLM")).toBe(0n);
  });
});

describe("action checks", () => {
  const ctx = { tokens: { XLM: TOKEN, USDC: StrKey.encodeContract(Buffer.alloc(32, 3)) }, records: StrKey.encodeContract(Buffer.alloc(32, 4)) };
  const TREASURY = StrKey.encodeContract(Buffer.alloc(32, 9));
  const pk = toBase64Key(keypairFromSeed(seed(3)).publicKey);
  const actions: Action[] = [
    { type: "transfer", token: "XLM", from: VAULT, to: Keypair.random().publicKey(), amount: "15" },
    { type: "rotate", account: VAULT, newPublicKey: pk },
    {
      type: "addAgent",
      account: VAULT,
      publicKey: pk,
      limits: [{ token: "USDC", amount: "100" }],
      recipients: [Keypair.random().publicKey()],
      periodLedgers: 17_280,
      expiresLedger: 99_999,
    },
    { type: "revokeAgent", account: VAULT, agent: "ab".repeat(32) },
    { type: "signDocument", signer: VAULT, document: "cd".repeat(32) },
    { type: "revokeDocument", signer: TREASURY, document: "cd".repeat(32) },
    { type: "addSigner", treasury: TREASURY, publicKey: pk },
    { type: "removeSigner", treasury: TREASURY, signer: "ef".repeat(32) },
    { type: "replaceSigner", treasury: TREASURY, signer: "ef".repeat(32), publicKey: pk },
    { type: "setThreshold", treasury: TREASURY, threshold: 2 },
    { type: "setGuard", account: VAULT, limits: [{ token: "XLM", amount: "1000" }], delay: 86_400 },
    { type: "setGuard", account: VAULT, limits: [], delay: 0 },
    { type: "cancelGuardChange", account: VAULT },
    { type: "scheduleTransfer", account: VAULT, token: "USDC", to: Keypair.random().publicKey(), amount: "500" },
    { type: "cancelTransfer", account: VAULT, id: "3" },
    { type: "setGuardians", account: VAULT, guardians: [TREASURY], threshold: 1, delay: 3600 },
    { type: "approveRecovery", account: TREASURY, vault: VAULT, keyHash: "ab".repeat(32) },
    { type: "withdrawApproval", account: TREASURY, vault: VAULT },
    { type: "cancelRecovery", account: VAULT },
    { type: "cancelGuardiansChange", account: VAULT },
    { type: "setBackup", account: VAULT, data: toBase64Key(new Uint8Array(61).fill(7)) },
    { type: "upgradeVault", account: VAULT, wasmHash: "cd".repeat(32) },
  ];

  function entryOf(action: Action, opts: { signer?: string; sub?: boolean } = {}) {
    const call = actionCall(action, ctx);
    const invocation = (args: xdr.ScVal[]) =>
      new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({ contractAddress: new Address(call.contract).toScAddress(), functionName: call.fn, args }),
        ),
        subInvocations: [],
      });
    const root = invocation(call.args);
    const withSub = opts.sub
      ? new xdr.SorobanAuthorizedInvocation({ function: root.function, subInvocations: [invocation([])] })
      : root;
    return new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
        new xdr.SorobanAddressCredentials({
          address: new Address(opts.signer ?? actionSigner(action)).toScAddress(),
          nonce: 3n,
          signatureExpirationLedger: 0,
          signature: xdr.ScVal.scvVoid(),
        }),
      ),
      rootInvocation: withSub,
    }).toXdr("base64");
  }

  it("accepts exactly the action's own call", () => {
    for (const a of actions) {
      expect(entryMatchesAction(entryOf(a), a, ctx), a.type).toBe(true);
      // Wrong signer or a nested call is refused.
      expect(entryMatchesAction(entryOf(a, { signer: Keypair.random().publicKey() }), a, ctx), a.type).toBe(false);
      expect(entryMatchesAction(entryOf(a, { sub: true }), a, ctx), a.type).toBe(false);
    }
  });

  it("refuses a call that differs in any argument", () => {
    const [transfer, , addAgent, , sign, , , , , threshold] = actions;
    expect(entryMatchesAction(entryOf({ ...transfer, amount: "16" } as Action), transfer, ctx)).toBe(false);
    expect(entryMatchesAction(entryOf({ ...transfer, token: "USDC" } as Action), transfer, ctx)).toBe(false);
    expect(
      entryMatchesAction(entryOf({ ...addAgent, limits: [{ token: "USDC", amount: "1000" }] } as Action), addAgent, ctx),
    ).toBe(false);
    expect(entryMatchesAction(entryOf({ ...addAgent, recipients: [] } as Action), addAgent, ctx)).toBe(false);
    expect(entryMatchesAction(entryOf({ ...sign, type: "revokeDocument" } as Action), sign, ctx)).toBe(false);
    expect(entryMatchesAction(entryOf({ ...threshold, threshold: 1 } as Action), threshold, ctx)).toBe(false);
    expect(entryMatchesAction("not xdr", transfer, ctx)).toBe(false);
    // Document actions need the registry.
    expect(entryMatchesAction(entryOf(sign), sign, { tokens: ctx.tokens })).toBe(false);
  });

  it("checks security actions argument by argument", () => {
    const find = (type: string) => actions.find((a) => a.type === type)!;
    const guard = find("setGuard");
    expect(entryMatchesAction(entryOf({ ...guard, delay: 60 } as Action), guard, ctx)).toBe(false);
    expect(entryMatchesAction(entryOf({ ...guard, limits: [{ token: "XLM", amount: "1001" }] } as Action), guard, ctx)).toBe(false);
    const scheduled = find("scheduleTransfer");
    expect(entryMatchesAction(entryOf({ ...scheduled, amount: "501" } as Action), scheduled, ctx)).toBe(false);
    expect(entryMatchesAction(entryOf({ ...scheduled, to: Keypair.random().publicKey() } as Action), scheduled, ctx)).toBe(false);
    const approve = find("approveRecovery");
    // The guardian signs, but the call goes to the vault being recovered.
    expect(actionSigner(approve)).toBe(TREASURY);
    expect(actionCall(approve, ctx).contract).toBe(VAULT);
    expect(entryMatchesAction(entryOf({ ...approve, keyHash: "cd".repeat(32) } as Action), approve, ctx)).toBe(false);
    const guardians = find("setGuardians");
    expect(entryMatchesAction(entryOf({ ...guardians, threshold: 2 } as Action), guardians, ctx)).toBe(false);
  });

  it("builds the calls anyone may make without a signature", () => {
    const pk = toBase64Key(keypairFromSeed(seed(5)).publicKey);
    expect(openCall({ fn: "execute_transfer", vault: VAULT, id: "4" })).toMatchObject({ contract: VAULT, fn: "execute_transfer" });
    expect(openCall({ fn: "finish_guard_change", vault: VAULT }).args).toHaveLength(0);
    expect(openCall({ fn: "finish_guardians_change", vault: VAULT })).toMatchObject({ contract: VAULT, fn: "finish_guardians_change", args: [] });
    const finish = openCall({ fn: "finish_recovery", vault: VAULT, newPublicKey: pk });
    expect(finish.fn).toBe("finish_recovery");
    expect((scValToNative(finish.args[0]) as Uint8Array).length).toBe(1952);
    expect(() => openCall({ fn: "upgrade", vault: VAULT } as never)).toThrow(/Unsupported/);
  });
});
