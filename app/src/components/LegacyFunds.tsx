import { useEffect, useState } from "react";
import { TOKEN_SYMBOLS, type LegacyVaultsResponse, type TokenSymbol } from "@kikko/sdk";
import { useApp } from "../state";
import { Alert, Button, ExplorerLink, Icon } from "./ui";
import { relayer } from "../lib/config";
import { displayAmount, errorMessage, shortAddress } from "../lib/format";
import { SentUnsure, signOwnerAction } from "../lib/signing";
import { useMounted } from "../lib/useMounted";

type Vault = LegacyVaultsResponse["vaults"][number];
const TOKENS: readonly TokenSymbol[] = TOKEN_SYMBOLS;

const hasFunds = (v: Vault) => TOKENS.some((t) => BigInt(v.balances[t] ?? "0") > 0n);

/**
 * Kikko was redeployed: the same recovery phrase now opens a new vault, and
 * the vault made before the update still holds its funds. This offers to
 * move them over, signed with the same key.
 */
export function LegacyFunds({ onMoved }: { onMoved: () => void }) {
  const { session, info, offline, networkMismatch } = useApp();
  const mounted = useMounted();
  const [vaults, setVaults] = useState<Vault[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string[]>([]);

  const load = () =>
    session &&
    relayer
      .legacyVaults(session.keypair.publicKey)
      .then((r) => mounted.current && setVaults(r.vaults.filter(hasFunds)))
      .catch(() => undefined);

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.address]);

  if (!session || !info || vaults.length === 0) {
    return done.length > 0 && info ? (
      <Alert kind="success" title="Moved">
        Your funds from before the update are in this vault now.{" "}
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
        for (const token of TOKENS) {
          const amount = v.balances[token];
          if (!amount || BigInt(amount) <= 0n) continue;
          const res = await signOwnerAction({
            relayer,
            action: { type: "transfer", token, from: v.address, to: session.address, amount },
            signer: v.address,
            keypair: session.keypair,
            info,
            beforeSign: () => {
              if (!mounted.current) throw new Error("Cancelled");
            },
          });
          if (mounted.current) setDone((d) => [...d, res.hash]);
        }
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
        .flatMap((v) => TOKENS.filter((t) => BigInt(v.balances[t] ?? "0") > 0n).map((t) => `${displayAmount(v.balances[t])} ${t}`))
        .join(" and ")}
      . Only your key can move it; one signature per token brings it here.
      {error && <div className="legacy-error">{error}</div>}
      <div className="row">
        <Button busy={busy} disabled={offline || networkMismatch} onClick={() => void move()}>
          <Icon name="move" size={16} /> Move to this vault
        </Button>
      </div>
    </Alert>
  );
}
