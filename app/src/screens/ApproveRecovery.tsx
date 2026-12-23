import { useEffect, useState } from "react";
import type { SecurityResponse } from "@kikko/sdk";
import { useApp } from "../state";
import { AddressChip, Alert, BackLink, BusyPanel, Button, ExplorerLink, Icon, Page, Spinner } from "../components/ui";
import { relayer } from "../lib/config";
import { formatId } from "../lib/describe";
import { errorMessage } from "../lib/format";
import { approvalsFor, outranksKey } from "../lib/security";
import { useMounted } from "../lib/useMounted";
import { useOwnerAction } from "../lib/useOwnerAction";

/** A trusted person approves handing someone's vault to a new key, from a recovery link. */
export function ApproveRecovery() {
  const { session, info, go, recoverRoute } = useApp();
  const owner = useOwnerAction();
  const mounted = useMounted();
  const [sec, setSec] = useState<SecurityResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const me = session!.address;

  useEffect(() => {
    if (!recoverRoute) return;
    relayer
      .security(recoverRoute.vault)
      .then((s) => mounted.current && setSec(s))
      .catch((e) => mounted.current && setError(errorMessage(e)));
  }, [recoverRoute, mounted, owner.result]);

  if (!recoverRoute) {
    return (
      <Page>
        <div className="panel stack">
          <BackLink onClick={() => go("home")} />
          <Alert kind="error">This recovery link is broken. Ask for it again.</Alert>
        </div>
      </Page>
    );
  }
  if (owner.busy) {
    return (
      <Page>
        <div className="panel stack">
          <BusyPanel title="Signing…" detail="Signing with your post-quantum key." />
        </div>
      </Page>
    );
  }

  const isGuardian = !!sec?.guardians?.guardians.includes(me);
  const mine = sec?.votes.find((v) => v.guardian === me);
  const approved = mine?.keyHash === recoverRoute.keyHash;
  const count = sec ? approvalsFor(sec, recoverRoute.keyHash) : null;

  return (
    <Page>
      <div className="panel stack">
        <BackLink onClick={() => go("home")} />
        <div className="panel-head">
          <h2>Help recover a vault</h2>
          <p className="muted">Someone asks you, as their trusted person, to hand this vault to a new key.</p>
        </div>
        <div className="review-list">
          <div className="kv">
            <span>Vault</span>
            <AddressChip address={recoverRoute.vault} />
          </div>
          <div className="kv">
            <span>New key</span>
            <code>{formatId(recoverRoute.keyHash)}</code>
          </div>
          {count && (
            <div className="kv">
              <span>Approvals so far</span>
              <span>
                {count.have} of {count.need}
              </span>
            </div>
          )}
        </div>

        {error && <Alert kind="error">{error}</Alert>}
        {!sec && !error && (
          <div className="inline-busy">
            <Spinner size={16} /> Checking the vault…
          </div>
        )}
        {sec && !isGuardian && (
          <Alert kind="warn" title="You are not a trusted person of this vault">
            Only the vaults its owner named can approve. Make sure you opened the link in the right Kikko vault.
          </Alert>
        )}

        {sec && isGuardian && !approved && (
          <>
            <Alert kind="warn" title="Only approve if you are sure">
              Call or meet the owner and check it is really them. Whoever holds the new key gets the vault and its funds.
              {outranksKey(sec, sec.guardians!.threshold)
                ? " Once enough of you approve, the vault locks and its old key cannot stop it. Only you can, by taking back your approval."
                : " The owner can still stop it during the waiting time."}
            </Alert>
            {owner.error && <Alert kind="error">{owner.error}</Alert>}
            <Button
              block
              onClick={() =>
                void owner.run({ type: "approveRecovery", account: me, vault: recoverRoute.vault, keyHash: recoverRoute.keyHash })
              }
            >
              <Icon name="shield" size={16} /> Sign &amp; approve
            </Button>
          </>
        )}

        {approved && owner.error && <Alert kind="error">{owner.error}</Alert>}
        {approved && (
          <Alert kind="success" title="You approved">
            Your approval is recorded on the vault.{" "}
            {owner.result && info && <ExplorerLink href={`${info.explorer}/tx/${owner.result.hash}`}>View transaction</ExplorerLink>}
          </Alert>
        )}
        {approved && sec?.changesWait && (
          <div className="stack">
            <p className="muted small">Was it not really the owner? Take your approval back before the waiting time is over.</p>
            <div>
              <Button variant="danger" onClick={() => void owner.run({ type: "withdrawApproval", account: me, vault: recoverRoute.vault })}>
                Take back my approval
              </Button>
            </div>
          </div>
        )}
        {owner.unsure && <Alert kind="warn">Your signature was sent, but the reply was lost. Reload this page in a moment.</Alert>}
      </div>
    </Page>
  );
}
