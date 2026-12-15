import { describe, expect, it } from "vitest";
import { Address, Keypair, nativeToScVal, StrKey, xdr } from "@stellar/stellar-sdk";
import {
  actionCall,
  actionSigner,
  entryMatchesAction,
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
});
