import { TOKEN_SYMBOLS, type RelayerInfo, type TokenSymbol } from "@kikko/sdk";

/** The tokens this Kikko service knows a contract for, in display order. */
export function tokensOf(info: Pick<RelayerInfo, "tokens"> | null | undefined): TokenSymbol[] {
  if (!info) return ["XLM", "USDC"];
  return TOKEN_SYMBOLS.filter((t) => Boolean((info.tokens as Partial<Record<TokenSymbol, string>>)[t]));
}

export const TOKEN_NAMES: Record<TokenSymbol, string> = {
  XLM: "Stellar Lumens",
  USDC: "USD Coin",
  EURC: "Euro Coin",
};
