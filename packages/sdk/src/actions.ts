import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { pairOf, pairTokens, type Action, type OpenCall, type SwapPair, type TokenSymbol } from "./api.js";
import { decodeAuthEntry, entrySigner, scStruct } from "./auth.js";
import { fromBase64, fromHex } from "./keys.js";

/** The contract ids an action refers to by name. */
export interface ActionContext {
  /** Token contract ids; a deployment may not have every token yet. */
  tokens: Partial<Record<TokenSymbol, string>>;
  /** The signed-records registry, for document actions. */
  records?: string;
  /** The swap pool of each pair, for swaps. */
  pools?: Partial<Record<SwapPair, string>>;
}

/** The contract call an action makes. */
export interface ActionCall {
  contract: string;
  fn: string;
  args: xdr.ScVal[];
  /** Calls made under this one that the signer must approve too. */
  sub?: ActionCall[];
}

const address = (a: string) => nativeToScVal(a, { type: "address" });

/** The contract id of a token, or an error when the deployment has no such token. */
export function tokenContract(ctx: ActionContext, symbol: TokenSymbol): string {
  const id = ctx.tokens[symbol];
  if (!id) throw new Error("Unsupported token");
  return id;
}

/** The contract id of a pair's swap pool, or an error when the deployment has none. */
export function poolContract(ctx: Pick<ActionContext, "pools">, pair: SwapPair | null): string {
  const id = pair && ctx.pools?.[pair];
  if (!id) throw new Error("No swap pool for this pair on this deployment");
  return id;
}
const i128 = (v: string) => nativeToScVal(BigInt(v), { type: "i128" });
const u64 = (v: string | number) => nativeToScVal(BigInt(v), { type: "u64" });
const bytes32 = (hex: string) => {
  const b = fromHex(hex.toLowerCase());
  if (b.length !== 32) throw new Error("Expected 32 bytes");
  return xdr.ScVal.scvBytes(b);
};

/** The Kikko vault or treasury whose authorization the action needs. */
export function actionSigner(action: Action): string {
  switch (action.type) {
    case "transfer":
      return action.from;
    case "swap":
    case "addLiquidity":
    case "removeLiquidity":
    case "setGuard":
    case "cancelGuardChange":
    case "scheduleTransfer":
    case "cancelTransfer":
    case "setGuardians":
    case "approveRecovery":
    case "withdrawApproval":
    case "cancelRecovery":
    case "cancelGuardiansChange":
    case "setBackup":
    case "upgradeVault":
    case "upgradeLegacyVault":
    case "addRecurring":
    case "cancelRecurring":
    case "placeOrder":
    case "cancelOrder":
    case "rotate":
    case "addAgent":
    case "revokeAgent":
      return action.account;
    case "signDocument":
    case "revokeDocument":
      return action.signer;
    default:
      return action.treasury;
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
        contract: tokenContract(ctx, action.token),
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
            action.limits.map((l) => scStruct({ amount: i128(l.amount), token: address(tokenContract(ctx, l.token)) })),
          ),
          xdr.ScVal.scvVec(action.recipients.map(address)),
          xdr.ScVal.scvU32(action.periodLedgers),
          xdr.ScVal.scvU32(action.expiresLedger),
        ],
      };
    case "revokeAgent":
      return { contract: action.account, fn: "revoke_agent", args: [bytes32(action.agent)] };
    case "signDocument":
    case "revokeDocument":
      if (!ctx.records) throw new Error("No signed-records registry on this deployment");
      return {
        contract: ctx.records,
        fn: action.type === "signDocument" ? "sign" : "revoke",
        args: [address(action.signer), bytes32(action.document)],
      };
    case "addSigner":
      return {
        contract: action.treasury,
        fn: "add_signer",
        args: [xdr.ScVal.scvBytes(fromBase64(action.publicKey))],
      };
    case "removeSigner":
      return { contract: action.treasury, fn: "remove_signer", args: [bytes32(action.signer)] };
    case "replaceSigner":
      return {
        contract: action.treasury,
        fn: "replace_signer",
        args: [bytes32(action.signer), xdr.ScVal.scvBytes(fromBase64(action.publicKey))],
      };
    case "setThreshold":
      return { contract: action.treasury, fn: "set_threshold", args: [xdr.ScVal.scvU32(action.threshold)] };
    case "swap": {
      const pool = poolContract(ctx, pairOf(action.tokenIn, action.tokenOut));
      const tokenIn = tokenContract(ctx, action.tokenIn);
      return {
        contract: pool,
        fn: "swap",
        args: [address(action.account), address(tokenIn), i128(action.amountIn), i128(action.minOut)],
        // The pool takes what the vault pays in, which the vault approves under the swap.
        sub: [
          {
            contract: tokenIn,
            fn: "transfer",
            args: [address(action.account), address(pool), i128(action.amountIn)],
          },
        ],
      };
    }
    case "addLiquidity": {
      const pool = poolContract(ctx, action.pair);
      const [a, b] = pairTokens(action.pair);
      // The pool takes each token it is given, in pool order, under the deposit.
      const legs: [string, string][] = [
        [tokenContract(ctx, a), action.amountA],
        [tokenContract(ctx, b), action.amountB],
      ];
      return {
        contract: pool,
        fn: "deposit",
        args: [address(action.account), i128(action.amountA), i128(action.amountB), i128(action.minShares)],
        sub: legs
          .filter(([, amount]) => BigInt(amount) > 0n)
          .map(([token, amount]) => ({
            contract: token,
            fn: "transfer",
            args: [address(action.account), address(pool), i128(amount)],
          })),
      };
    }
    case "removeLiquidity":
      // The pool pays out on its own authority: the vault approves nothing under it.
      return {
        contract: poolContract(ctx, action.pair),
        fn: "withdraw",
        args: [address(action.account), i128(action.shares), i128(action.minA), i128(action.minB)],
      };
    case "setGuard":
      return {
        contract: action.account,
        fn: "set_guard",
        args: [
          xdr.ScVal.scvVec(
            action.limits.map((l) => scStruct({ amount: i128(l.amount), token: address(tokenContract(ctx, l.token)) })),
          ),
          u64(action.delay),
        ],
      };
    case "cancelGuardChange":
      return { contract: action.account, fn: "cancel_guard_change", args: [] };
    case "scheduleTransfer":
      return {
        contract: action.account,
        fn: "schedule_transfer",
        args: [address(tokenContract(ctx, action.token)), address(action.to), i128(action.amount)],
      };
    case "cancelTransfer":
      return { contract: action.account, fn: "cancel_transfer", args: [u64(action.id)] };
    case "setGuardians":
      return {
        contract: action.account,
        fn: "set_guardians",
        args: [
          xdr.ScVal.scvVec(action.guardians.map(address)),
          xdr.ScVal.scvU32(action.threshold),
          u64(action.delay),
        ],
      };
    case "approveRecovery":
      return {
        contract: action.vault,
        fn: "approve_recovery",
        args: [address(action.account), bytes32(action.keyHash)],
      };
    case "withdrawApproval":
      return { contract: action.vault, fn: "withdraw_approval", args: [address(action.account)] };
    case "cancelGuardiansChange":
      return { contract: action.account, fn: "cancel_guardians_change", args: [] };
    case "cancelRecovery":
      return { contract: action.account, fn: "cancel_recovery", args: [] };
    case "setBackup":
      return { contract: action.account, fn: "set_backup", args: [xdr.ScVal.scvBytes(fromBase64(action.data))] };
    case "upgradeVault":
      return { contract: action.account, fn: "upgrade", args: [bytes32(action.wasmHash)] };
    case "upgradeLegacyVault":
      return { contract: action.account, fn: "upgrade", args: [] };
    case "addRecurring": {
      const token = tokenContract(ctx, action.token);
      return {
        contract: action.account,
        fn: "add_recurring",
        args: [
          address(token),
          address(action.to),
          i128(action.amount),
          u64(action.interval),
          u64(action.firstAt),
          xdr.ScVal.scvU32(action.count),
        ],
      };
    }
    case "cancelRecurring":
      return { contract: action.account, fn: "cancel_recurring", args: [u64(action.id)] };
    case "placeOrder": {
      const pool = poolContract(ctx, pairOf(action.tokenIn, action.tokenOut));
      const tokenIn = tokenContract(ctx, action.tokenIn);
      return {
        contract: action.account,
        fn: "place_order",
        args: [address(pool), address(tokenIn), i128(action.amountIn), i128(action.minOut), u64(action.expiresAt)],
      };
    }
    case "cancelOrder":
      return { contract: action.account, fn: "cancel_order", args: [u64(action.id)] };
    default:
      throw new Error("Unsupported action");
  }
}

/** The vault call for an open call (one that needs no signature). */
export function openCall(call: OpenCall): ActionCall {
  switch (call.fn) {
    case "execute_transfer":
      return { contract: call.vault, fn: "execute_transfer", args: [u64(call.id)] };
    case "finish_guard_change":
      return { contract: call.vault, fn: "finish_guard_change", args: [] };
    case "finish_guardians_change":
      return { contract: call.vault, fn: "finish_guardians_change", args: [] };
    case "finish_recovery":
      return {
        contract: call.vault,
        fn: "finish_recovery",
        args: [xdr.ScVal.scvBytes(fromBase64(call.newPublicKey))],
      };
    case "pay_recurring":
      return { contract: call.vault, fn: "pay_recurring", args: [u64(call.id)] };
    case "fill_order":
      return { contract: call.vault, fn: "fill_order", args: [u64(call.id)] };
    default:
      throw new Error("Unsupported call");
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

/** The authorization tree that approves `call` and the calls under it, and nothing else. */
export function authorizedInvocation(call: ActionCall): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(call.contract).toScAddress(),
        functionName: call.fn,
        args: call.args,
      }),
    ),
    subInvocations: (call.sub ?? []).map(authorizedInvocation),
  });
}

/**
 * True only when an authorization entry asks the action's signer to approve
 * exactly this action's call, with nothing nested under it beyond what the
 * action itself needs (a swap's payment into the pool). Check this before
 * signing anything a relayer hands over.
 */
export function entryMatchesAction(
  entry: xdr.SorobanAuthorizationEntry | string,
  action: Action,
  ctx: ActionContext,
): boolean {
  try {
    const e = typeof entry === "string" ? decodeAuthEntry(entry) : entry;
    if (entrySigner(e) !== actionSigner(action)) return false;
    return e.rootInvocation.equals(authorizedInvocation(actionCall(action, ctx)));
  } catch {
    return false;
  }
}

/**
 * Throws unless a relayer asks for exactly one signature, for exactly this
 * action. Two entries for the same action would be two approvals, each good
 * for running it once, so more than one is refused too.
 */
export function assertEntriesMatch(
  entries: readonly (xdr.SorobanAuthorizationEntry | string)[],
  action: Action,
  ctx: ActionContext,
): void {
  if (!Array.isArray(entries) || entries.length === 0) throw new Error("The relayer returned nothing to sign");
  if (entries.length > 1) throw new Error("The relayer asked for more than one signature. Nothing was signed.");
  if (!entryMatchesAction(entries[0], action, ctx)) {
    throw new Error("What the relayer asked you to sign does not match your request. Nothing was signed.");
  }
}
