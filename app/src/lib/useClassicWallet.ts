import { useCallback, useEffect, useRef, useState } from "react";
import type { RelayerInfo } from "@kikko/sdk";
import { connectWallet, disconnectWallet } from "./wallet";
import {
  fundWithFriendbot,
  loadClassicAccount,
  spendable,
  type ClassicAccount,
  type Spendable,
} from "./horizon";
import { errorMessage } from "./format";

/**
 * Connects a classic (G...) wallet through Stellar Wallets Kit and reads its
 * balances from Horizon. `account === null` after loading means the account
 * does not exist on the network yet (Friendbot can create it on testnet).
 */
export function useClassicWallet(info: RelayerInfo) {
  const [address, setAddress] = useState<string | null>(null);
  const [account, setAccount] = useState<ClassicAccount | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const load = useCallback(
    async (g: string) => {
      setBusy(true);
      setError(null);
      try {
        const acc = await loadClassicAccount(g, info.usdcIssuer, info.issuers?.EURC);
        if (!alive.current) return;
        setAccount(acc);
        setLoaded(true);
      } catch (e) {
        if (alive.current) setError(errorMessage(e));
      } finally {
        if (alive.current) setBusy(false);
      }
    },
    [info.usdcIssuer, info.issuers?.EURC],
  );

  const connect = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const g = await connectWallet();
      if (!alive.current) return;
      setAddress(g);
      setLoaded(false);
      await load(g);
    } catch (e) {
      if (alive.current) {
        setError(errorMessage(e));
        setBusy(false);
      }
    }
  }, [load]);

  const refresh = useCallback(async () => {
    if (address) await load(address);
  }, [address, load]);

  const fund = useCallback(async () => {
    if (!address) return;
    setBusy(true);
    setError(null);
    try {
      await fundWithFriendbot(address);
      await load(address);
    } catch (e) {
      if (alive.current) {
        setError(errorMessage(e));
        setBusy(false);
      }
    }
  }, [address, load]);

  const disconnect = useCallback(async () => {
    await disconnectWallet();
    setAddress(null);
    setAccount(null);
    setLoaded(false);
    setError(null);
  }, []);

  const amounts: Spendable | null = account ? spendable(account) : null;

  return { address, account, loaded, busy, error, amounts, connect, refresh, fund, disconnect };
}

export type ClassicWallet = ReturnType<typeof useClassicWallet>;
