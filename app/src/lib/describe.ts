import { fromBase64, keyFingerprint, type Action, type InvocationSummary, type RelayerInfo, type TokenSymbol } from "@kikko/sdk";
import { displayAmount, shortAddress } from "./format";

export function tokenSymbolOf(info: RelayerInfo, contract: string): TokenSymbol | null {
  for (const symbol of Object.keys(info.tokens) as TokenSymbol[]) {
    if (info.tokens[symbol] === contract) return symbol;
  }
  return null;
}

const who = (addr: string, self: string) => (addr === self ? "you" : shortAddress(addr, 6, 6));

/** One readable sentence for what a signature would allow. */
export function sentence(s: InvocationSummary, info: RelayerInfo, self: string): string {
  const symbol = tokenSymbolOf(info, s.contract);
  if (s.fn === "transfer" && s.args.length === 3 && symbol) {
    const [from, to, amount] = s.args;
    try {
      return `Transfer ${displayAmount(BigInt(amount as bigint))} ${symbol} from ${who(String(from), self)} to ${who(String(to), self)}`;
    } catch {
      /* fall through to the generic text */
    }
  }
  if (s.fn === "create_contract") return "Create a new contract";
  const target = symbol ?? shortAddress(s.contract, 6, 6);
  return `Call ${s.fn} on ${target}`;
}

/** True only when the authorization is exactly the transfer the user asked for. */
export function matchesTransfer(
  s: InvocationSummary,
  action: Extract<Action, { type: "transfer" }>,
  info: RelayerInfo,
): boolean {
  if (s.contract !== info.tokens[action.token] || s.fn !== "transfer" || s.args.length !== 3) {
    return false;
  }
  // A transfer must not carry any nested calls.
  if (s.subInvocations.length !== 0) return false;
  try {
    return (
      String(s.args[0]) === action.from &&
      String(s.args[1]) === action.to &&
      BigInt(s.args[2] as bigint) === BigInt(action.amount)
    );
  } catch {
    return false;
  }
}

/** JSON for the "technical details" view (bigint-safe). */
export function prettySummary(s: InvocationSummary): string {
  return JSON.stringify(s, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2);
}

/** Seconds per ledger, roughly. */
export const LEDGER_SECONDS = 5;

/** A signer or agent id (hex sha256) as `ABCD-EF01-2345-6789`. */
export function formatId(hex: string): string {
  const h = hex.toLowerCase().replace(/[^0-9a-f]/g, "").slice(0, 16);
  return (h.match(/.{1,4}/g) ?? []).join("-").toUpperCase();
}

/** Estimated date of a ledger, from a ledger number known to be current. */
export function ledgerToDate(ledger: number, latestLedger: number, now = Date.now()): Date {
  return new Date(now + (ledger - latestLedger) * LEDGER_SECONDS * 1000);
}

export function formatDate(d: Date): string {
  return d.toLocaleDateString("en", { year: "numeric", month: "short", day: "numeric" });
}

export function formatDateTime(d: Date): string {
  return d.toLocaleString("en", { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function keyId(publicKeyB64: string): string {
  try {
    return keyFingerprint(fromBase64(publicKeyB64));
  } catch {
    return "unknown key";
  }
}

/** One readable sentence for a vault or treasury action. */
export function describeAction(action: Action): string {
  switch (action.type) {
    case "transfer":
      try {
        return `Send ${displayAmount(action.amount)} ${action.token} to ${shortAddress(action.to, 6, 6)}`;
      } catch {
        return `Send ${action.token} to ${shortAddress(action.to, 6, 6)}`;
      }
    case "addSigner":
      return `Add signer ${keyId(action.publicKey)}`;
    case "removeSigner":
      return `Remove signer ${formatId(action.signer)}`;
    case "replaceSigner":
      return `Replace signer ${formatId(action.signer)} with ${keyId(action.publicKey)}`;
    case "setThreshold":
      return `Require ${action.threshold} ${action.threshold === 1 ? "approval" : "approvals"}`;
    case "addAgent":
      return "Add an agent key";
    case "revokeAgent":
      return `Remove agent key ${formatId(action.agent)}`;
    case "signDocument":
      return `Sign document ${formatId(action.document)}`;
    case "revokeDocument":
      return `Withdraw signature on document ${formatId(action.document)}`;
    case "rotate":
      return "Rotate the owner key";
    case "addLiquidity":
      return "Add liquidity to the swap pool";
    case "removeLiquidity":
      return "Take liquidity out of the swap pool";
    case "setGuard":
      return action.limits.length === 0 ? "Turn off the waiting period" : "Set the daily limit and waiting period";
    case "cancelGuardChange":
      return "Cancel the waiting-period change";
    case "scheduleTransfer":
      try {
        return `Schedule sending ${displayAmount(action.amount)} ${action.token} to ${shortAddress(action.to, 6, 6)}`;
      } catch {
        return `Schedule sending ${action.token}`;
      }
    case "cancelTransfer":
      return "Cancel a scheduled send";
    case "setGuardians":
      return action.guardians.length === 0 ? "Remove your trusted people" : "Set your trusted people";
    case "approveRecovery":
      return `Approve the recovery of ${shortAddress(action.vault, 6, 6)}`;
    case "withdrawApproval":
      return `Take back your approval for ${shortAddress(action.vault, 6, 6)}`;
    case "cancelGuardiansChange":
      return "Cancel the change of trusted people";
    case "cancelRecovery":
      return "Stop a recovery of your vault";
    case "setBackup":
      return action.data ? "Back up your phrase, sealed with your passkey" : "Remove the passkey backup";
    case "upgradeVault":
      return `Update your vault's code to version ${action.wasmHash.slice(0, 8)}`;
    case "upgradeLegacyVault":
      return "Let your earlier vault move to your new one";
    case "swap":
      try {
        return `Swap ${displayAmount(action.amountIn)} ${action.tokenIn} for ${action.tokenIn === "XLM" ? "USDC" : "XLM"}`;
      } catch {
        return `Swap ${action.tokenIn}`;
      }
    case "addRecurring":
      try {
        return `Send ${displayAmount(action.amount)} ${action.token} to ${shortAddress(action.to, 6, 6)} ${everyText(action.interval)}`;
      } catch {
        return `Set up a repeating ${action.token} payment`;
      }
    case "cancelRecurring":
      return "Stop a repeating payment";
    case "placeOrder":
      try {
        return `Swap ${displayAmount(action.amountIn)} ${action.tokenIn} when you get at least ${displayAmount(action.minOut)} ${action.tokenIn === "XLM" ? "USDC" : "XLM"}`;
      } catch {
        return `Place a price order for ${action.tokenIn}`;
      }
    case "cancelOrder":
      return "Cancel a price order";
    default:
      return "Unknown action";
  }
}

/** "every day", "every 30 days", "every 2 hours" … for a repeat interval in seconds. */
export function everyText(seconds: number): string {
  const units: [number, string][] = [
    [7 * 86_400, "week"],
    [86_400, "day"],
    [3_600, "hour"],
    [60, "minute"],
  ];
  for (const [size, name] of units) {
    if (seconds >= size && seconds % size === 0) {
      const n = seconds / size;
      return n === 1 ? `every ${name}` : `every ${n} ${name}s`;
    }
  }
  return `every ${seconds} seconds`;
}
