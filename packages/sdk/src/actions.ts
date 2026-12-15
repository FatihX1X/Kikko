import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { Action, TokenSymbol } from "./api.js";
import { decodeAuthEntry, entrySigner, scStruct } from "./auth.js";
import { fromBase64, fromHex } from "./keys.js";

/** The contract ids an action refers to by name. */
export interface ActionContext {
  tokens: Record<TokenSymbol, string>;
}

/** The contract call an action makes. */
export interface ActionCall {
  contract: string;
  fn: string;
  args: xdr.ScVal[];
}

const address = (a: string) => nativeToScVal(a, { type: "address" });
const i128 = (v: string) => nativeToScVal(BigInt(v), { type: "i128" });
const bytes32 = (hex: string) => {
  const b = fromHex(hex.toLowerCase());
  if (b.length !== 32) throw new Error("Expected 32 bytes");
  return xdr.ScVal.scvBytes(b);
};

/** The Kikko vault whose authorization the action needs. */
export function actionSigner(action: Action): string {
  switch (action.type) {
    case "transfer":
      return action.from;
    case "rotate":
    case "addAgent":
    case "revokeAgent":
      return action.account;
    default:
      throw new Error("Unsupported action");
  }
}

/**
 * The exact contract call for an action. The relayer builds transactions
 * with it and the wallet checks what it signs against it, so both always
 * agree on what an action means.
 */
export function actionCall(action: Action, ctx: ActionContext): ActionCall {
  switch (action.type) {
    case "transfer":
      return {
        contract: ctx.tokens[action.token],
        fn: "transfer",
        args: [address(action.from), address(action.to), i128(action.amount)],
      };
    case "rotate":
      return {
        contract: action.account,
        fn: "rotate_key",
        args: [xdr.ScVal.scvBytes(fromBase64(action.newPublicKey))],
      };
    case "addAgent":
      return {
        contract: action.account,
        fn: "add_agent",
        args: [
          xdr.ScVal.scvBytes(fromBase64(action.publicKey)),
          xdr.ScVal.scvVec(
            action.limits.map((l) => scStruct({ amount: i128(l.amount), token: address(ctx.tokens[l.token]) })),
          ),
          xdr.ScVal.scvVec(action.recipients.map(address)),
          xdr.ScVal.scvU32(action.periodLedgers),
          xdr.ScVal.scvU32(action.expiresLedger),
        ],
      };
    case "revokeAgent":
      return { contract: action.account, fn: "revoke_agent", args: [bytes32(action.agent)] };
    default:
      throw new Error("Unsupported action");
  }
}

/** The host function that runs `call`. */
export function callHostFunction(call: ActionCall): xdr.HostFunction {
  return xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({
      contractAddress: new Address(call.contract).toScAddress(),
      functionName: call.fn,
      args: call.args,
    }),
  );
}

/**
 * True only when an authorization entry asks the action's signer to approve
 * exactly this action's call, with nothing nested under it. Check this
 * before signing anything a relayer hands over.
 */
export function entryMatchesAction(
  entry: xdr.SorobanAuthorizationEntry | string,
  action: Action,
  ctx: ActionContext,
): boolean {
  try {
    const e = typeof entry === "string" ? decodeAuthEntry(entry) : entry;
    if (entrySigner(e) !== actionSigner(action)) return false;
    const call = actionCall(action, ctx);
    const expected = new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(call.contract).toScAddress(),
          functionName: call.fn,
          args: call.args,
        }),
      ),
      subInvocations: [],
    });
    return e.rootInvocation.equals(expected);
  } catch {
    return false;
  }
}
