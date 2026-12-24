import type { TokenSymbol } from "@kikko/sdk";
import { CoinLogo } from "./CoinLogo";

/** A small token picker that sits inside an amount field. */
export function TokenPick({
  value,
  options,
  onChange,
  label,
}: {
  value: TokenSymbol;
  options: readonly TokenSymbol[];
  onChange: (t: TokenSymbol) => void;
  label: string;
}) {
  return (
    <span className="token-pick">
      <CoinLogo symbol={value} size={20} decorative />
      <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value as TokenSymbol)}>
        {options.map((t) => (
          <option key={t} value={t}>
            {t}
          </option>
        ))}
      </select>
    </span>
  );
}
