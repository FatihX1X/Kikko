import { useCallback, useEffect, useRef, useState } from "react";
import type { AccountResponse, ActivityItem } from "@kikko/sdk";
import { relayer } from "./config";
import { readBalancesDirect } from "./chainRead";
import { errorMessage } from "./format";
import { useApp } from "../state";

export const ACTIVITY_LIMIT = 10;

/**
 * Loads a Kikko account's balances (and optionally its recent activity) and
 * keeps them fresh. Balances come from the relayer; when it cannot be reached
 * they are read straight from the Stellar RPC (`readOnly` is then true).
 */
export function useAccount(address: string, opts: { intervalMs?: number; activity?: boolean } = {}) {
  const { intervalMs = 10_000, activity: wantActivity = false } = opts;
  const { info } = useApp();
  const [data, setData] = useState<AccountResponse | null>(null);
  const [activity, setActivity] = useState<ActivityItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [readOnly, setReadOnly] = useState(false);
  const alive = useRef(true);
  const seq = useRef(0);
  const running = useRef<Promise<void> | null>(null);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    setLoading(true);

    const loadActivity = async () => {
      if (!wantActivity) return;
      try {
        const res = await relayer.activity(address, ACTIVITY_LIMIT);
        if (alive.current && mine === seq.current && Array.isArray(res.items)) setActivity(res.items);
      } catch {
        /* the list is optional: keep whatever we had, never break the screen */
      }
    };

    const loadBalances = async () => {
      try {
        const res = await relayer.account(address);
        if (!alive.current || mine !== seq.current) return;
        setData(res);
        setReadOnly(false);
        setError(null);
      } catch (e) {
        if (!alive.current || mine !== seq.current) return;
        if (info) {
          try {
            const direct = await readBalancesDirect(info, address);
            if (!alive.current || mine !== seq.current) return;
            setData(direct);
            setReadOnly(true);
            setError(null);
            return;
          } catch {
            /* fall through to the relayer's error */
          }
        }
        setError(errorMessage(e));
      }
    };

    try {
      await Promise.all([loadBalances(), loadActivity()]);
    } finally {
      if (alive.current) setLoading(false);
    }
  }, [address, info, wantActivity]);

  /** Reads everything again. A read already under way may be older than what the caller just did, so it goes after it. */
  const refresh = useCallback(async () => {
    while (running.current) await running.current;
    if (!alive.current) return;
    const run = load().finally(() => {
      running.current = null;
    });
    running.current = run;
    await run;
  }, [load]);

  useEffect(() => {
    alive.current = true;
    void refresh();
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible" && !running.current) void refresh();
    }, intervalMs);
    return () => {
      alive.current = false;
      window.clearInterval(id);
    };
  }, [refresh, intervalMs]);

  return { data, activity, error, loading, readOnly, refresh };
}
