import { useEffect, useState } from "react";
import type { SwapPair, SwapPoolResponse } from "@kikko/sdk";
import { relayer } from "./config";

/** What the pair's pool holds now, read again whenever `key` changes. Null until known, and never another pair's. */
export function usePool(pair: SwapPair, key: unknown = null): SwapPoolResponse | null {
  const [pool, setPool] = useState<SwapPoolResponse | null>(null);
  useEffect(() => {
    let off = false;
    relayer
      .swapPool(pair)
      .then((p) => !off && setPool(p))
      .catch(() => undefined); // only a hint: the quote itself says what is wrong
    return () => {
      off = true;
    };
  }, [pair, key]);
  return pool?.pair === pair ? pool : null;
}
