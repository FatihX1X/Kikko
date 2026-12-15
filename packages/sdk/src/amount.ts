/** XLM and USDC both use 7 decimals on Stellar. */
export const DECIMALS = 7;

/** "12.5" -> "125000000". Throws on malformed input or too many decimals. */
export function toStroops(amount: string): string {
  const s = amount.trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error("Invalid amount");
  const [whole, frac = ""] = s.split(".");
  if (frac.length > DECIMALS) throw new Error(`At most ${DECIMALS} decimals`);
  const value = BigInt(whole) * 10n ** BigInt(DECIMALS) + BigInt(frac.padEnd(DECIMALS, "0"));
  return value.toString();
}

/** "125000000" -> "12.5". */
export function fromStroops(stroops: string | bigint): string {
  const v = BigInt(stroops);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const base = 10n ** BigInt(DECIMALS);
  const whole = abs / base;
  const frac = (abs % base).toString().padStart(DECIMALS, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}
