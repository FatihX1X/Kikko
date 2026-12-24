import { useCallback, useEffect, useState } from "react";
import {
  encodeAgentKey,
  generateAgentSeed,
  keypairFromSeed,
  toBase64,
  type AgentsResponse,
  type TokenSymbol,
  TOKEN_SYMBOLS,
} from "@kikko/sdk";
import { useApp } from "../state";
import { Alert, BackLink, Button, CopyButton, ExplorerLink, Field, Icon, Spinner } from "../components/ui";
import { displayAmount, errorMessage, shortAddress } from "../lib/format";
import { formatId } from "../lib/describe";
import { offeredVaultCode } from "../lib/chainRead";
import { relayer } from "../lib/config";
import { poolName, poolsOf } from "../lib/swap";
import { useMounted } from "../lib/useMounted";
import { useOwnerAction } from "../lib/useOwnerAction";
import { ClaudeSetup } from "./Claude";
import {
  buildAddAgentAction,
  expiryText,
  MAX_RECIPIENTS,
  parseLimits,
  parseRecipients,
  periodName,
  PERIODS,
  VALIDITY_DAYS,
} from "../lib/agents";

/** Agent keys section of Settings: list, remove and create. */
export function AgentKeys({ onBack }: { onBack?: () => void } = {}) {
  const { session, info, go } = useApp();
  const mounted = useMounted();
  const vault = session!.address;
  const [data, setData] = useState<AgentsResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [removedNote, setRemovedNote] = useState<{ pending: boolean; hash: string } | null>(null);
  const revoke = useOwnerAction();

  const load = useCallback(async () => {
    try {
      const res = await relayer.agents(vault);
      if (!mounted.current) return null;
      setData(res);
      setLoadError(null);
      return res;
    } catch (e) {
      if (mounted.current) setLoadError(errorMessage(e));
      return null;
    }
  }, [vault, mounted]);

  useEffect(() => {
    void load();
  }, [load]);

  async function remove(id: string) {
    const res = await revoke.run({ type: "revokeAgent", account: vault, agent: id });
    setConfirmId(null);
    if (res) {
      setRemovedNote(res);
      void load();
    }
  }

  if (creating) {
    return (
      <NewAgentKey
        onClose={() => {
          setCreating(false);
          void load();
        }}
        loadLatest={load}
      />
    );
  }

  return (
    <section className="panel stack">
      {onBack && <BackLink onClick={onBack}>Settings</BackLink>}
      <div className="panel-head">
        {onBack ? <h2>Agent keys</h2> : <h3>Agent keys</h3>}
        <p className="muted">
          Let a program, such as Claude, use this vault within limits you set: send, swap, add or take out pool
          liquidity, and set up its own repeating payments and price orders. Your keys, trusted people and safety
          settings stay with you. You can remove a key at any time.
        </p>
      </div>

      <VaultUpdateNote />
      <button type="button" className="text-btn claude-link" onClick={() => go("claude")}>
        <Icon name="spark" size={15} /> How to use an agent key with Claude
      </button>

      {!data && !loadError && <Spinner size={18} />}
      {loadError && <Alert kind="error">{loadError}</Alert>}

      {data && data.agents.length === 0 && <p className="muted small">No agent keys yet.</p>}

      {data && data.agents.length > 0 && (
        <ul className="plain-list">
          {data.agents.map((a) => {
            const expired = expiryText(a, data.latestLedger) === "Expired";
            return (
              <li key={a.id} className="list-card stack-sm">
                <div className="row list-head">
                  <strong>
                    <Icon name="key" size={15} /> <code>{formatId(a.id)}</code>
                  </strong>
                  <span className={expired ? "tag tag-bad" : "tag"}>{expiryText(a, data.latestLedger)}</span>
                </div>
                {a.limits.map((l) => (
                  <div className="kv" key={l.tokenContract}>
                    <span>Limit</span>
                    <span>
                      {displayAmount(l.spent)} of {displayAmount(l.amount)} {l.token ?? "token"} per{" "}
                      {periodName(a.periodLedgers)}
                    </span>
                  </div>
                ))}
                <div className="kv kv-wrap">
                  <span>Can send to</span>
                  <span className="break right">
                    {a.recipients.length === 0
                      ? "Anyone"
                      : a.recipients.map((r) => poolName(info, r) ?? shortAddress(r, 6, 6)).join(", ")}
                  </span>
                </div>
                {confirmId === a.id ? (
                  <div className="row">
                    <span className="muted small">Remove this key for good?</span>
                    <Button variant="ghost" onClick={() => setConfirmId(null)} disabled={revoke.busy}>
                      Cancel
                    </Button>
                    <Button variant="danger" busy={revoke.busy} onClick={() => void remove(a.id)}>
                      Yes, remove
                    </Button>
                  </div>
                ) : (
                  <div>
                    <Button
                      variant="ghost"
                      onClick={() => {
                        revoke.reset();
                        setRemovedNote(null);
                        setConfirmId(a.id);
                      }}
                      disabled={revoke.busy}
                    >
                      Remove
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {revoke.error && <Alert kind="error">{revoke.error}</Alert>}
      {revoke.unsure && (
        <Alert kind="warn">
          Your signature was sent, but the reply was lost. Refresh the list in a moment to see whether the key
          was removed. Do not sign it again until you have checked.
        </Alert>
      )}
      {removedNote && (
        <Alert kind="success">
          {removedNote.pending ? "Removal submitted. Waiting for confirmation." : "Agent key removed."}{" "}
          {info && <ExplorerLink href={`${info.explorer}/tx/${removedNote.hash}`}>View</ExplorerLink>}
        </Alert>
      )}

      <div className="row">
        <Button
          variant="ghost"
          onClick={() => {
            setRemovedNote(null);
            revoke.reset();
            setCreating(true);
          }}
        >
          <Icon name="key" size={16} /> New agent key
        </Button>
        <Button variant="quiet" onClick={() => void load()}>
          <Icon name="refresh" size={16} /> Refresh
        </Button>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ */

function NewAgentKey({
  onClose,
  loadLatest,
}: {
  onClose: () => void;
  loadLatest: () => Promise<AgentsResponse | null>;
}) {
  const { session, info } = useApp();
  const mounted = useMounted();
  const add = useOwnerAction();
  const [limitText, setLimitText] = useState<Record<TokenSymbol, string>>({ XLM: "", USDC: "", EURC: "" });
  const [period, setPeriod] = useState<number>(PERIODS[1].ledgers);
  const [days, setDays] = useState<number>(30);
  const [recipientText, setRecipientText] = useState("");
  const [allowPool, setAllowPool] = useState(true);
  const [formError, setFormError] = useState<string | null>(null);
  const [agentKey, setAgentKey] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [hash, setHash] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const limits = parseLimits(limitText);
  const parsed = parseRecipients(recipientText);
  const pools = poolsOf(info);
  // With a recipient list, swaps and pool liquidity need the pools on it.
  const missing = allowPool && parsed.recipients.length > 0 ? pools.filter((p) => !parsed.recipients.includes(p)) : [];
  const recips =
    parsed.recipients.length + missing.length > MAX_RECIPIENTS
      ? { ...parsed, error: parsed.error ?? `At most ${MAX_RECIPIENTS - pools.length} addresses when the swap pools are allowed too` }
      : { ...parsed, recipients: [...parsed.recipients, ...missing] };

  async function submit() {
    setFormError(null);
    if (limits.error) return setFormError(limits.error);
    if (recips.error) return setFormError(recips.error);
    if (!session) return;
    const latest = await loadLatest();
    if (!latest) return setFormError("Could not reach the Kikko service. Try again in a moment.");

    const seed = generateAgentSeed();
    const kp = keypairFromSeed(seed);
    try {
      const action = buildAddAgentAction({
        account: session.address,
        publicKey: toBase64(kp.publicKey),
        limits: limits.limits,
        recipients: recips.recipients,
        periodLedgers: period,
        validityDays: days,
        latestLedger: latest.latestLedger,
      });
      const text = encodeAgentKey(session.address, seed);
      const res = await add.run(action);
      if (res && mounted.current) {
        setAgentKey(text);
        setHash(res.hash);
        setPending(res.pending ? "Waiting for confirmation. The key works once it is confirmed." : null);
      }
    } catch (e) {
      setFormError(errorMessage(e));
    } finally {
      // The secret exists only as the text shown once; wipe the raw bytes.
      seed.fill(0);
      kp.secretKey.fill(0);
    }
  }

  function done() {
    setAgentKey(null);
    setSaved(true);
    onClose();
  }

  if (agentKey) {
    return (
      <section className="panel stack">
        <div className="panel-head">
          <h3>Agent key created</h3>
          <p className="muted">Give this text to your agent program. Then close this view.</p>
        </div>
        <Alert kind="warn" title="Shown only once">
          Anyone with this key can spend up to these limits until it expires or you remove it. It is shown
          only once.
        </Alert>
        <textarea readOnly rows={4} value={agentKey} onFocus={(e) => e.currentTarget.select()} aria-label="Agent key" />
        <div className="row">
          <CopyButton text={agentKey} label="Copy key" />
          {info && hash && <ExplorerLink href={`${info.explorer}/tx/${hash}`}>View transaction</ExplorerLink>}
        </div>
        {pending && <Alert kind="info">{pending}</Alert>}
        <details className="claude-setup">
          <summary>Use this key with Claude</summary>
          <p className="muted small">
            Kikko comes with an MCP server, so Claude can check your balances and prices, pay, swap, use the pool and
            set up repeating payments and price orders within these limits when you ask. The key is already filled in
            below.
          </p>
          <ClaudeSetup agentKey={agentKey} />
        </details>
        <div>
          <Button onClick={done}>I have saved it</Button>
        </div>
      </section>
    );
  }

  return (
    <section className="panel stack">
      <div className="panel-head">
        <h3>New agent key</h3>
        <p className="muted">Set what the agent may spend. Leave a token empty to give no access to it.</p>
      </div>

      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="grid-3">
          {TOKEN_SYMBOLS.map((t) => (
            <Field key={t} label={`${t} limit`}>
              <input
                inputMode="decimal"
                value={limitText[t]}
                onChange={(e) => setLimitText({ ...limitText, [t]: e.target.value })}
                placeholder="0.0"
                autoComplete="off"
              />
            </Field>
          ))}
        </div>

        <div className="field">
          <span className="field-label">Limit resets every</span>
          <div className="segmented" role="radiogroup" aria-label="Period">
            {PERIODS.map((p) => (
              <button
                key={p.ledgers}
                type="button"
                role="radio"
                aria-checked={period === p.ledgers}
                className={period === p.ledgers ? "on" : ""}
                onClick={() => setPeriod(p.ledgers)}
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>

        <div className="field">
          <span className="field-label">Key works for</span>
          <div className="segmented" role="radiogroup" aria-label="Validity">
            {VALIDITY_DAYS.map((d) => (
              <button
                key={d}
                type="button"
                role="radio"
                aria-checked={days === d}
                className={days === d ? "on" : ""}
                onClick={() => setDays(d)}
              >
                {d === 1 ? "1 day" : `${d} days`}
              </button>
            ))}
          </div>
        </div>

        <Field
          label="Allowed recipients (optional)"
          hint={`One address per line, up to ${MAX_RECIPIENTS}. Empty means the agent can send to anyone.`}
          error={recipientText.trim() ? recips.error : null}
        >
          <textarea
            rows={3}
            value={recipientText}
            onChange={(e) => setRecipientText(e.target.value)}
            placeholder="G… or C…"
            spellCheck={false}
            autoCapitalize="characters"
          />
        </Field>
        {pools.length > 0 && parsed.recipients.length > 0 && (
          <label className="check-row">
            <input type="checkbox" checked={allowPool} onChange={(e) => setAllowPool(e.target.checked)} />
            <span>Also let it swap and use the pools (adds the swap pools to this list)</span>
          </label>
        )}

        {(formError || add.error) && <Alert kind="error">{formError ?? add.error}</Alert>}
        {add.unsure && (
          <Alert kind="warn">
            Your signature was sent, but the reply was lost, so the key may have been added. Its secret was
            not kept. Close this view, check the list, and remove any key you do not recognize.
          </Alert>
        )}

        <div className="row">
          <Button variant="ghost" type="button" onClick={onClose} disabled={add.busy || saved}>
            Cancel
          </Button>
          <Button type="submit" busy={add.busy} disabled={add.unsure}>
            <Icon name="shield" size={16} /> Sign &amp; create
          </Button>
        </div>
      </form>
    </section>
  );
}

/** Offers the vault code update when the factory has newer code, which agent keys need to swap and plan. */
export function VaultUpdateNote() {
  const { session, info } = useApp();
  const mounted = useMounted();
  const update = useOwnerAction();
  const [needed, setNeeded] = useState(false);
  const [done, setDone] = useState(false);
  const address = session!.address;
  useEffect(() => {
    relayer
      .security(address)
      .then((s) => mounted.current && setNeeded(!s.upToDate))
      .catch(() => undefined);
  }, [address, mounted]);
  if (done) return <Alert kind="success">Your vault runs the newest code.</Alert>;
  if (!needed) return null;
  return (
    <Alert kind="info" title="Update your vault">
      <span className="stack-sm">
        <span>Agent keys can only send on older vault code. Update it so they can also swap, use the pools and set up plans.</span>
        <span>
          <Button
            variant="ghost"
            busy={update.busy}
            onClick={async () => {
              const res = await update.run(async () => ({ type: "upgradeVault", account: address, wasmHash: await offeredVaultCode(info!) }));
              if (res && mounted.current) setDone(true);
            }}
          >
            <Icon name="refresh" size={16} /> Update my vault
          </Button>
        </span>
        {update.error && <span className="error-text">{update.error}</span>}
      </span>
    </Alert>
  );
}
