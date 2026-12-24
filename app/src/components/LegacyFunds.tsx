import { useEffect, useState } from "react";
import { TOKEN_SYMBOLS } from "@kikko/sdk";
import { useApp } from "../state";
import { Alert, Button, ExplorerLink, Icon } from "./ui";
import { checkLegacyCode, movesFreely, readLimit } from "../lib/chainRead";
import { relayer } from "../lib/config";
import { displayAmount, errorMessage, shortAddress } from "../lib/format";
import { earns, holdsAnything, moveLegacyVault, type LegacyVault, type MoveResult } from "../lib/legacy";
import { SentUnsure, signOwnerAction } from "../lib/signing";
import { useMounted } from "../lib/useMounted";

/**
 * Kikko was redeployed: the same recovery phrase now opens a new vault, and
 * the vault made before the update still holds its funds, some of them maybe
 * in the swap pool. This offers to move it all over, signed with the same key.
 */
export function LegacyFunds({ onMoved }: { onMoved: () => void }) {
  const { session, info, offline, networkMismatch } = useApp();
  const mounted = useMounted();
  const [vaults, setVaults] = useState<LegacyVault[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string[]>([]);
  const [result, setResult] = useState<MoveResult>("done");
  const [limited, setLimited] = useState(false);

  const load = () =>
    session &&
    relayer
      .legacyVaults(session.keypair.publicKey)
      .then((r) => mounted.current && setVaults(r.vaults.filter(holdsAnything)))
      .catch(() => undefined);

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.address]);

  // Whether an earlier vault has a daily limit, to say what becomes of it.
  useEffect(() => {
    if (!info || vaults.length === 0) return;
    let cancelled = false;
    Promise.all(vaults.map((v) => readLimit(info, v.address)))
      .then((all) => !cancelled && setLimited(all.some((l) => l.limits.length > 0)))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [info, vaults]);

  if (!session || !info || vaults.length === 0) {
    return done.length > 0 && info ? (
      <Alert kind="success" title="Moved">
        Your funds from before the update are in this vault now.{" "}
        {result === "notPooled" &&
          "Your pool share arrived as coins. If Earn does not show it, add it again under Swap, Provide liquidity. "}
        {result === "overLimit" &&
          "Your daily limit came along, and your pool share is more than it lets out in a day, so it arrived as coins. Add it again under Swap, Provide liquidity, a part each day, or after raising the limit in Security. "}
        <ExplorerLink href={`${info.explorer}/tx/${done[done.length - 1]}`}>View transaction</ExplorerLink>
      </Alert>
    ) : null;
  }

  async function move() {
    if (!session || !info) return;
    setBusy(true);
    setError(null);
    try {
      for (const v of vaults) {
        const ended = await moveLegacyVault(v, session.address, {
          run: async (action, signer) => {
            const res = await signOwnerAction({
              relayer,
              action,
              signer,
              keypair: session.keypair,
              info,
              beforeSign: () => {
                if (!mounted.current) throw new Error("Cancelled");
              },
            });
            if (mounted.current) setDone((d) => [...d, res.hash]);
            return res;
          },
          balances: async (address) => (await relayer.account(address)).balances,
          shares: async (xlm, usdc) => (await relayer.depositQuote("XLM/USDC", xlm, usdc)).shares,
          limit: (address) => readLimit(info, address),
          movesFreely: (vault, to) => movesFreely(info, vault, to),
          checkCode: (vault) => checkLegacyCode(info, vault),
          wait: (ms) => new Promise((r) => setTimeout(r, ms)),
        });
        if (ended !== "done" && mounted.current) setResult(ended);
      }
      onMoved();
      await load();
    } catch (e) {
      if (!mounted.current) return;
      setError(e instanceof SentUnsure ? "The reply was lost after sending. Refresh in a moment to see whether it moved." : errorMessage(e));
      void load();
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <Alert kind="info" title="You have funds in your vault from before the update">
      Kikko was updated and your recovery phrase now opens this new vault. Your earlier vault{" "}
      {vaults.map((v) => shortAddress(v.address, 6, 4)).join(", ")} still holds{" "}
      {vaults
        .flatMap((v) => [
          ...TOKEN_SYMBOLS.filter((t) => BigInt(v.balances[t] ?? "0") > 0n).map((t) => `${displayAmount(v.balances[t])} ${t}`),
          ...(v.earn && earns(v) ? [`${displayAmount(v.earn.withdraw[0])} XLM + ${displayAmount(v.earn.withdraw[1])} USDC in the swap pool`] : []),
        ])
        .join(", ")}
      . Only your key can move it; one tap signs each step and brings it all here.
      {vaults.some(earns) && " Your pool share goes back into the pool from this vault, less the pool's usual 0.3% deposit fee."}
      {limited && " Your daily limit does not hold this back: this vault gets the same limit first, then everything moves at once."}
      {error && <div className="legacy-error">{error}</div>}
      <div className="row">
        <Button busy={busy} disabled={offline || networkMismatch} onClick={() => void move()}>
          <Icon name="move" size={16} /> Move to this vault
        </Button>
      </div>
    </Alert>
  );
}
