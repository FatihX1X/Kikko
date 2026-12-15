import { describe, expect, it } from "vitest";
import { Address, Keypair, StrKey, xdr } from "@stellar/stellar-sdk";
import {
  actionCall,
  actionSigner,
  entryMatchesAction,
  toBase64 as toBase64Key,
  type Action,
  keypairFromSeed,
} from "../src/index.js";

const VAULT = StrKey.encodeContract(Buffer.alloc(32, 1));
const TOKEN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const seed = (n: number) => new Uint8Array(32).fill(n);

describe("action checks", () => {
  const ctx = { tokens: { XLM: TOKEN, USDC: StrKey.encodeContract(Buffer.alloc(32, 3)) } };
  const pk = toBase64Key(keypairFromSeed(seed(3)).publicKey);
  const actions: Action[] = [
    { type: "transfer", token: "XLM", from: VAULT, to: Keypair.random().publicKey(), amount: "15" },
    { type: "rotate", account: VAULT, newPublicKey: pk },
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
    const [transfer, rotate] = actions;
    expect(entryMatchesAction(entryOf({ ...transfer, amount: "16" } as Action), transfer, ctx)).toBe(false);
    expect(entryMatchesAction(entryOf({ ...transfer, token: "USDC" } as Action), transfer, ctx)).toBe(false);
    const otherKey = toBase64Key(keypairFromSeed(seed(4)).publicKey);
    expect(entryMatchesAction(entryOf({ ...rotate, newPublicKey: otherKey } as Action), rotate, ctx)).toBe(false);
    expect(entryMatchesAction("not xdr", transfer, ctx)).toBe(false);
  });
});
