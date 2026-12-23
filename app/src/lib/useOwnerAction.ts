import { useCallback, useRef, useState } from "react";
import type { Action } from "@kikko/sdk";
import { useApp } from "../state";
import { relayer } from "./config";
import { errorMessage } from "./format";
import { SentUnsure, signOwnerAction } from "./signing";
import { useMounted } from "./useMounted";

export interface OwnerActionResult {
  hash: string;
  pending: boolean;
}

/**
 * Runs one owner-signed action (prepare, verify, sign, submit) with busy,
 * error, pending and "reply lost" handling. One action at a time. An action
 * that needs something from the network first can be passed as a function.
 */
export function useOwnerAction() {
  const { session, info, networkMismatch, offline } = useApp();
  const mounted = useMounted();
  const inflight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<OwnerActionResult | null>(null);
  const [unsure, setUnsure] = useState(false);

  const run = useCallback(
    async (wanted: Action | (() => Promise<Action>)): Promise<OwnerActionResult | null> => {
      if (inflight.current || !session || !info) return null;
      if (networkMismatch) {
        setError("This Kikko service points to a different network. Sending is turned off.");
        return null;
      }
      if (offline) {
        setError("The sponsor service is unavailable right now. Try again in a moment.");
        return null;
      }
      inflight.current = true;
      setBusy(true);
      setError(null);
      setUnsure(false);
      setResult(null);
      try {
        const action = typeof wanted === "function" ? await wanted() : wanted;
        const res = await signOwnerAction({
          relayer,
          action,
          signer: session.address,
          keypair: session.keypair,
          info,
          beforeSign: () => {
            if (!mounted.current) throw new Error("Cancelled");
          },
        });
        const out = { hash: res.hash, pending: !!res.pending };
        if (mounted.current) setResult(out);
        return out;
      } catch (e) {
        if (mounted.current) {
          if (e instanceof SentUnsure) setUnsure(true);
          else setError(errorMessage(e));
        }
        return null;
      } finally {
        inflight.current = false;
        if (mounted.current) setBusy(false);
      }
    },
    [session, info, networkMismatch, offline, mounted],
  );

  const reset = useCallback(() => {
    setError(null);
    setResult(null);
    setUnsure(false);
  }, []);

  return { run, busy, error, result, unsure, reset };
}
