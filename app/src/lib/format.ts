import { fromStroops } from "@kikko/sdk";

export function shortAddress(address: string, head = 6, tail = 6): string {
  if (address.length <= head + tail + 1) return address;
  return `${address.slice(0, head)}…${address.slice(-tail)}`;
}

/** True for "could not reach the server" failures (as opposed to an HTTP error reply). */
export function isNetworkError(e: unknown): boolean {
  if (e instanceof TypeError) return true;
  const m = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  return /failed to fetch|networkerror|load failed|network request failed|fetch failed|econnrefused/i.test(m);
}

/** Makes known technical messages readable. */
function friendly(msg: string): string {
  if (/failed to fetch|networkerror|load failed|network request failed|fetch failed|econnrefused/i.test(msg)) {
    return "Cannot reach the Kikko service. Check your connection and try again.";
  }
  if (/too many requests|rate limit/i.test(msg) || /\b429\b/.test(msg)) {
    return "Too many requests. Please wait a minute and try again.";
  }
  if (/cannot send to yourself/i.test(msg)) {
    return "You cannot send to your own vault. Enter a different recipient.";
  }
  if (/^invalid amount$/i.test(msg)) return "Enter a number such as 12.5";
  return msg;
}

/** Turns anything that was thrown (Error, wallet error object, string) into readable text. */
export function errorMessage(e: unknown): string {
  if (e instanceof Error) return friendly(e.message || "Something went wrong");
  if (typeof e === "string") return friendly(e);
  if (e && typeof e === "object") {
    const o = e as { message?: unknown; error?: unknown; ext?: unknown };
    if (typeof o.message === "string" && o.message) {
      return friendly(typeof o.ext === "string" && o.ext ? `${o.message} (${o.ext})` : o.message);
    }
    if (typeof o.error === "string") return friendly(o.error);
  }
  return "Something went wrong";
}

/** Retries only when the server could not be reached (safe for idempotent reads). */
export async function withRetry<T>(fn: () => Promise<T>, tries = 3, delayMs = 700): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (!isNetworkError(e) || i === tries - 1) throw e;
      await sleep(delayMs * (i + 1));
    }
  }
  throw last;
}

/**
 * "12,5" / "5." / " 3 " -> "12.5" / "5" / "3". Leaves anything else for toStroops to reject.
 * Throws for thousands separators ("1,000", "12,345,678"): they are ambiguous, and
 * reading "1,000" as 1.0 could move a very different amount than the user meant.
 */
export function normalizeAmount(input: string): string {
  let s = input.trim();
  if (s.includes(",")) {
    const parts = s.split(",");
    const [head, tail] = parts;
    const thousands =
      parts.length > 2 ||
      s.includes(".") ||
      (/^[1-9]\d{0,2}$/.test(head) && /^\d{3}$/.test(tail));
    if (thousands) throw new Error("Use a dot or a single comma for decimals (no thousands separators)");
    s = `${head}.${tail}`;
  }
  return s.replace(/\.$/, "");
}

/**
 * True when a failed submit may still have reached the network (connection lost,
 * gateway error, timeout). Signing again could then send the same action twice.
 */
export function isAmbiguousSubmitError(e: unknown): boolean {
  if (isNetworkError(e)) return true;
  const m = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  return /\b(502|503|504)\b|bad gateway|service unavailable|gateway time-?out|timed? ?out|timeout|aborted/i.test(m);
}

/** "3 minutes ago", "yesterday", or a date for anything older than a week. */
export function relativeTime(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const s = Math.round((now - t) / 1000);
  if (s < 45) return "just now";
  const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
  if (s < 3600) return rtf.format(-Math.round(s / 60), "minute");
  if (s < 86_400) return rtf.format(-Math.round(s / 3600), "hour");
  if (s < 7 * 86_400) return rtf.format(-Math.round(s / 86_400), "day");
  return new Date(t).toLocaleDateString("en", { year: "numeric", month: "short", day: "numeric" });
}

/** "12345678901" stroops -> "1,234.5678901". */
export function displayAmount(stroops: string | bigint, maxDecimals = 7): string {
  const plain = fromStroops(stroops);
  const neg = plain.startsWith("-");
  const [whole, frac = ""] = (neg ? plain.slice(1) : plain).split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const f = frac.slice(0, maxDecimals);
  return `${neg ? "-" : ""}${grouped}${f ? `.${f}` : ""}`;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Lets the browser paint a spinner before a CPU-heavy step starts. */
export const nextPaint = () => sleep(50);
