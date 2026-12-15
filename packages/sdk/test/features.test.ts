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
  authPayload,
  decodeAgentKey,
  encodeAgentKey,
  generateAgentSeed,
  keyHash,
  keypairFromSeed,
  prepareAgentSignatures,
  scStruct,
  signAuthEntryAsAgent,
  toHex,
  verifyPayload,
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

describe("action checks", () => {
  const ctx = { tokens: { XLM: TOKEN, USDC: StrKey.encodeContract(Buffer.alloc(32, 3)) } };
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
    const [transfer, , addAgent] = actions;
    expect(entryMatchesAction(entryOf({ ...transfer, amount: "16" } as Action), transfer, ctx)).toBe(false);
    expect(entryMatchesAction(entryOf({ ...transfer, token: "USDC" } as Action), transfer, ctx)).toBe(false);
    expect(
      entryMatchesAction(entryOf({ ...addAgent, limits: [{ token: "USDC", amount: "1000" }] } as Action), addAgent, ctx),
    ).toBe(false);
    expect(entryMatchesAction(entryOf({ ...addAgent, recipients: [] } as Action), addAgent, ctx)).toBe(false);
    expect(entryMatchesAction("not xdr", transfer, ctx)).toBe(false);
  });
});
