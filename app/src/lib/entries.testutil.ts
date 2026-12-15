import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import { actionCall, actionSigner, type Action, type ActionContext } from "@kikko/sdk";

export const TOKENS = {
  XLM: StrKey.encodeContract(Buffer.alloc(32, 7)),
  USDC: StrKey.encodeContract(Buffer.alloc(32, 8)),
};
export const RECORDS = StrKey.encodeContract(Buffer.alloc(32, 9));
export const VAULT = StrKey.encodeContract(Buffer.alloc(32, 1));
export const TREASURY = StrKey.encodeContract(Buffer.alloc(32, 2));
export const CTX: ActionContext = { tokens: TOKENS, records: RECORDS };
export const PASSPHRASE = "Test SDF Network ; September 2015";

/** An unsigned authorization entry for `signer` asking to run `action`'s call. */
export function entryFor(action: Action, ctx: ActionContext = CTX, nested = false): string {
  const call = actionCall(action, ctx);
  const root = new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(call.contract).toScAddress(),
        functionName: call.fn,
        args: call.args,
      }),
    ),
    subInvocations: nested
      ? [
          new xdr.SorobanAuthorizedInvocation({
            function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
              new xdr.InvokeContractArgs({
                contractAddress: new Address(call.contract).toScAddress(),
                functionName: "extra",
                args: [],
              }),
            ),
            subInvocations: [],
          }),
        ]
      : [],
  });
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({
        address: new Address(actionSigner(action)).toScAddress(),
        nonce: 1n as never,
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: root,
  }).toXdr("base64");
}
