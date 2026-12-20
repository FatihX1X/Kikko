import { useCallback, useEffect, useState } from "react";
import { StrKey } from "@stellar/stellar-sdk";
import { fromStroops, toStroops, type Action, type SecurityResponse, type TokenSymbol, TOKEN_SYMBOLS } from "@kikko/sdk";
import { useApp } from "../state";
import { AddressChip, Alert, BackLink, BusyPanel, Button, ExplorerLink, Field, Icon, Page, Spinner } from "../components/ui";
import { relayer } from "../lib/config";
import { displayAmount, errorMessage, normalizeAmount, shortAddress } from "../lib/format";
import { DELAY_CHOICES, durationText, timeLeft } from "../lib/security";
import { passkeysAvailable } from "../lib/passkey";
import { useMounted } from "../lib/useMounted";
import { useOwnerAction } from "../lib/useOwnerAction";

const TOKENS: readonly TokenSymbol[] = TOKEN_SYMBOLS;

/** Waiting period, scheduled sends, trusted people, passkey and code updates. */
export function Security() {
  const { session, info, go, offline } = useApp();
  const address = session!.address;
  const owner = useOwnerAction();
  const mounted = useMounted();
  const [sec, setSec] = useState<SecurityResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; hash?: string } | null>(null);
  const [openBusy, setOpenBusy] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  // Ticks the countdowns.
  const [, setTick] = useState(0);

  const load = useCallback(async () => {
    try {
      const s = await relayer.security(address);
      if (mounted.current) {
        setSec(s);
        setLoadError(null);
      }
    } catch (e) {
      if (mounted.current) setLoadError(errorMessage(e));
    }
  }, [address, mounted]);

  useEffect(() => {
    void load();
    const id = window.setInterval(() => setTick((t) => t + 1), 15_000);
    return () => window.clearInterval(id);
  }, [load]);

  /** The relayer's clock, moved forward by the time since it answered. */
  const [loadedAt, setLoadedAt] = useState(Date.now());
  useEffect(() => setLoadedAt(Date.now()), [sec]);
  const now = sec ? sec.now + Math.floor((Date.now() - loadedAt) / 1000) : 0;

  async function sign(action: Action, done: string) {
    setNotice(null);
    const res = await owner.run(action);
    if (res && mounted.current) {
      setNotice({ text: done, hash: res.hash });
      await load();
    }
  }

  async function runOpen(call: Parameters<typeof relayer.runOpen>[0], done: string) {
    setOpenBusy(true);
    setOpenError(null);
    setNotice(null);
    try {
      const res = await relayer.runOpen(call);
      if (mounted.current) setNotice({ text: done, hash: res.hash });
      await load();
    } catch (e) {
      if (mounted.current) setOpenError(errorMessage(e));
    } finally {
      if (mounted.current) setOpenBusy(false);
    }
  }

  if (owner.busy || openBusy) {
    return (
      <Page>
        <div className="panel stack">
          <BusyPanel title="Signing and sending…" detail="Signing with your post-quantum key, then the relayer submits it to Stellar." />
        </div>
      </Page>
    );
  }

  const blocked = offline;

  return (
    <Page>
      <div className="stack">
        <div className="panel stack">
          <BackLink onClick={() => go("home")} />
          <div className="panel-head">
            <h2>Security</h2>
            <p className="muted">
              Extra protection on top of your post-quantum key: a waiting period for large sends, trusted people who
              can help you get back in, and unlocking with your fingerprint or face.
            </p>
          </div>
          {notice && info && (
            <Alert kind="success" title="Done">
              {notice.text}{" "}
              {notice.hash && <ExplorerLink href={`${info.explorer}/tx/${notice.hash}`}>View transaction</ExplorerLink>}
            </Alert>
          )}
          {owner.error && <Alert kind="error">{owner.error}</Alert>}
          {openError && <Alert kind="error">{openError}</Alert>}
          {owner.unsure && (
            <Alert kind="warn">Your signature was sent, but the reply was lost. It may still go through; this page updates once it does.</Alert>
          )}
          {loadError && <Alert kind="error">{loadError}</Alert>}
          {!sec && !loadError && (
            <div className="inline-busy">
              <Spinner size={16} /> Loading your vault's settings…
            </div>
          )}
        </div>

        {sec && (sec.recovery || sec.votes.length > 0) && (
          <RecoveryWarning sec={sec} now={now} disabled={blocked} onCancel={() => void sign({ type: "cancelRecovery", account: address }, "The recovery was stopped and all approvals cleared.")} />
        )}

        <PasskeySection
          sec={sec}
          disabled={blocked}
          onBackup={(data) =>
            void sign(
              { type: "setBackup", account: address, data },
              data ? "Your phrase is backed up on your vault, sealed with your passkey." : "The passkey backup was removed.",
            )
          }
        />

        {sec && (
          <GuardSection
            // A fresh form whenever the settings on chain change.
            key={JSON.stringify([sec.guard?.limits.map((l) => [l.token, l.amount]), sec.guard?.delay])}
            sec={sec}
            now={now}
            disabled={blocked}
            onSave={(limits, delay, looser) =>
              void sign(
                { type: "setGuard", account: address, limits, delay },
                limits.length === 0
                  ? `The waiting period turns off in ${durationText(sec.guard?.delay ?? 0)}, unless you cancel it.`
                  : looser
                    ? `The looser setting applies in ${durationText(sec.guard?.delay ?? 0)}, unless you cancel it.`
                    : "The daily limit and waiting period are on.",
              )
            }
            onCancelChange={() => void sign({ type: "cancelGuardChange", account: address }, "The change was cancelled.")}
            onFinishChange={() => void runOpen({ fn: "finish_guard_change", vault: address }, "The new setting is in effect.")}
          />
        )}

        {sec && sec.scheduled.length > 0 && (
          <section className="panel stack">
            <div className="panel-head">
              <h3>Scheduled sends</h3>
              <p className="muted">Sends over your daily limit wait here. Cancel any you did not make.</p>
            </div>
            <ul className="plain-list">
              {sec.scheduled.map((t) => {
                const wait = timeLeft(t.readyAt, now);
                return (
                  <li key={t.id} className="scheduled-item">
                    <div>
                      <strong>
                        {displayAmount(t.amount)} {t.token ?? shortAddress(t.tokenContract)}
                      </strong>{" "}
                      to {shortAddress(t.to, 6, 6)}
                      <div className="muted small">{wait ? `Goes out in ${wait}` : "Ready to go out"}</div>
                    </div>
                    <div className="row">
                      <Button
                        variant="ghost"
                        disabled={blocked}
                        onClick={() => void sign({ type: "cancelTransfer", account: address, id: t.id }, "The scheduled send was cancelled.")}
                      >
                        Cancel
                      </Button>
                      {!wait && (
                        <Button
                          disabled={blocked}
                          onClick={() => void runOpen({ fn: "execute_transfer", vault: address, id: t.id }, "The scheduled send went out.")}
                        >
                          Send now
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {sec && (
          <GuardiansSection
            key={JSON.stringify(sec.guardians)}
            sec={sec}
            self={address}
            disabled={blocked}
            onSave={(guardians, threshold, delay) =>
              void sign(
                { type: "setGuardians", account: address, guardians, threshold, delay },
                guardians.length === 0 ? "Your trusted people were removed." : "Your trusted people are saved.",
              )
            }
          />
        )}

        {sec && !sec.upToDate && (
          <section className="panel stack">
            <div className="panel-head">
              <h3>Vault update available</h3>
              <p className="muted">
                Kikko offers newer code for vaults. Updating keeps your address, funds and settings. Only code Kikko
                publishes can be installed, and only with your signature.
              </p>
            </div>
            <div>
              <Button disabled={blocked} onClick={() => void sign({ type: "upgradeVault", account: address }, "Your vault runs the newest code.")}>
                <Icon name="refresh" size={16} /> Update my vault
              </Button>
            </div>
          </section>
        )}
      </div>
    </Page>
  );
}

/* ------------------------------------------------------------------ */

function RecoveryWarning({
  sec,
  now,
  disabled,
  onCancel,
}: {
  sec: SecurityResponse;
  now: number;
  disabled: boolean;
  onCancel: () => void;
}) {
  const wait = sec.recovery ? timeLeft(sec.recovery.readyAt, now) : null;
  return (
    <section className="panel stack">
      <Alert kind="warn" title="Someone is recovering this vault">
        {sec.votes.length} of your trusted people approved handing this vault to a new key.{" "}
        {sec.recovery
          ? wait
            ? `It can be finished in ${wait}.`
            : "It can be finished now."
          : "Not enough of them yet."}{" "}
        If you did not ask for this, stop it now.
      </Alert>
      <div>
        <Button variant="danger" disabled={disabled} onClick={onCancel}>
          Stop the recovery
        </Button>
      </div>
    </section>
  );
}

function PasskeySection({ sec, disabled, onBackup }: { sec: SecurityResponse | null; disabled: boolean; onBackup: (data: string) => void }) {
  const { vault, enablePasskey, disablePasskey } = useApp();
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useMounted();
  const supported = passkeysAvailable();

  async function turnOn() {
    setBusy(true);
    setError(null);
    try {
      await enablePasskey(password);
      if (mounted.current) setPassword("");
    } catch (e) {
      if (mounted.current) setError(errorMessage(e));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <section className="panel stack">
      <div className="panel-head">
        <h3>Fingerprint, face or passkey</h3>
        <p className="muted">
          Unlock with your device's own lock instead of typing your password. Your phrase is sealed with a secret only
          your passkey can produce; nothing about it leaves this device unless you back it up below.
        </p>
      </div>
      {vault?.passkey ? (
        <>
          <p className="status-line">
            <Icon name="check" size={16} /> This device unlocks with your passkey.
          </p>
          <div className="stack">
            <h4>Back up to your vault</h4>
            <p className="muted small">
              Store your phrase on your vault, sealed with your passkey, so on a new phone or computer your passkey
              alone brings the vault back. Without the passkey the backup cannot be opened.
            </p>
            {sec?.hasBackup ? (
              <div className="row">
                <span className="status-line">
                  <Icon name="check" size={16} /> Backed up
                </span>
                <Button variant="ghost" disabled={disabled} onClick={() => onBackup("")}>
                  Remove backup
                </Button>
              </div>
            ) : (
              <div>
                <Button disabled={disabled || !sec} onClick={() => onBackup(vault.passkey!.sealed)}>
                  <Icon name="shield" size={16} /> Back up with my passkey
                </Button>
              </div>
            )}
          </div>
          {!vault.passkeyOnly && (
            <div>
              <button type="button" className="text-btn" onClick={disablePasskey}>
                Stop unlocking with a passkey on this device
              </button>
            </div>
          )}
        </>
      ) : !supported ? (
        <Alert kind="info">This browser does not support passkeys.</Alert>
      ) : (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            if (password && !busy) void turnOn();
          }}
        >
          <Field label="Your password" hint="Needed once, to seal your phrase with the passkey">
            <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </Field>
          {error && <Alert kind="error">{error}</Alert>}
          <div>
            <Button type="submit" busy={busy} disabled={!password}>
              <Icon name="key" size={16} /> Turn on
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}

/** A decimal amount the person typed, as stroops; "" means no limit for that token. */
function parseLimit(v: string): { stroops: string | null; error: string | null } {
  if (!v.trim()) return { stroops: null, error: null };
  try {
    const stroops = toStroops(normalizeAmount(v));
    if (BigInt(stroops) < 0n) return { stroops: null, error: "Cannot be negative" };
    return { stroops, error: null };
  } catch (e) {
    return { stroops: null, error: errorMessage(e) };
  }
}

function GuardSection({
  sec,
  now,
  disabled,
  onSave,
  onCancelChange,
  onFinishChange,
}: {
  sec: SecurityResponse;
  now: number;
  disabled: boolean;
  onSave: (limits: { token: TokenSymbol; amount: string }[], delay: number, looser: boolean) => void;
  onCancelChange: () => void;
  onFinishChange: () => void;
}) {
  const current = sec.guard;
  const limitOf = (t: TokenSymbol) => current?.limits.find((l) => l.token === t);
  const [inputs, setInputs] = useState<Record<TokenSymbol, string>>(
    () => Object.fromEntries(TOKENS.map((t) => [t, limitOf(t) ? fromStroops(limitOf(t)!.amount) : ""])) as Record<TokenSymbol, string>,
  );
  const [delay, setDelay] = useState(current?.delay ?? 24 * 60 * 60);
  const [confirmOff, setConfirmOff] = useState(false);

  const parsed = Object.fromEntries(TOKENS.map((t) => [t, parseLimit(inputs[t])])) as Record<TokenSymbol, ReturnType<typeof parseLimit>>;
  const limits = TOKENS.filter((t) => parsed[t].stroops !== null).map((t) => ({ token: t, amount: parsed[t].stroops! }));
  const invalid = TOKENS.some((t) => parsed[t].error);
  // Looser than now: a shorter wait, or a guarded token given more or dropped.
  const looser =
    !!current &&
    (delay < current.delay ||
      current.limits.some((l) => {
        const next = limits.find((n) => n.token === l.token);
        return !next || BigInt(next.amount) > BigInt(l.amount);
      }));
  const change = sec.guardChange;
  const changeWait = change ? timeLeft(change.readyAt, now) : null;
  const delayChoices = DELAY_CHOICES.some((c) => c.seconds === delay)
    ? DELAY_CHOICES
    : [...DELAY_CHOICES, { seconds: delay, label: durationText(delay) }];

  return (
    <section className="panel stack">
      <div className="panel-head">
        <h3>Waiting period for large sends</h3>
        <p className="muted">
          Choose how much can leave your vault in 24 hours. Anything more waits before it goes out, and you can
          cancel it until then. If someone gets into your vault, they can take at most one day's limit before you
          notice.
        </p>
      </div>

      {current ? (
        <div className="review-list">
          {current.limits.map((l) => (
            <div className="kv" key={l.tokenContract}>
              <span>{l.token ?? shortAddress(l.tokenContract)} per 24 hours</span>
              <span>
                {displayAmount(l.amount)} · {displayAmount(l.spent)} used
              </span>
            </div>
          ))}
          <div className="kv">
            <span>Larger sends wait</span>
            <span>{durationText(current.delay)}</span>
          </div>
        </div>
      ) : (
        <p className="muted small">Off. Any amount can be sent at once.</p>
      )}

      {change && (
        <Alert kind="warn" title={change.limits.length === 0 ? "Turning off is waiting" : "A looser setting is waiting"}>
          {changeWait ? `It applies in ${changeWait}.` : "Its wait is over; it can be applied now."} If you did not ask
          for this, cancel it.
          <div className="row">
            <Button variant="danger" disabled={disabled} onClick={onCancelChange}>
              Cancel the change
            </Button>
            {!changeWait && (
              <Button disabled={disabled} onClick={onFinishChange}>
                Apply now
              </Button>
            )}
          </div>
        </Alert>
      )}

      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (limits.length > 0 && !invalid) onSave(limits, delay, looser);
        }}
      >
        <div className="grid-3">
          {TOKENS.map((t) => (
            <Field key={t} label={`${t} per 24 hours`} error={parsed[t].error} hint="Empty: no limit for this token">
              <input inputMode="decimal" value={inputs[t]} placeholder="No limit" onChange={(e) => setInputs({ ...inputs, [t]: e.target.value })} autoComplete="off" />
            </Field>
          ))}
        </div>
        <Field label="Larger sends wait">
          <select value={delay} onChange={(e) => setDelay(Number(e.target.value))}>
            {delayChoices.map((c) => (
              <option key={c.seconds} value={c.seconds}>
                {c.label}
              </option>
            ))}
          </select>
        </Field>
        {looser && (
          <Alert kind="info">
            This is looser than now, so it waits {durationText(current!.delay)} before it applies. Stricter settings
            apply at once.
          </Alert>
        )}
        {current && (
          <Alert kind="info">While the waiting period is on, your key cannot be changed. Turn it off first; that waits too.</Alert>
        )}
        <div className="row">
          <Button type="submit" disabled={disabled || invalid || limits.length === 0}>
            <Icon name="shield" size={16} /> {current ? "Save" : "Turn on"}
          </Button>
          {current && !confirmOff && (
            <Button variant="ghost" disabled={disabled} onClick={() => setConfirmOff(true)}>
              Turn off
            </Button>
          )}
        </div>
        {confirmOff && current && (
          <div className="stack confirm-box">
            <Alert kind="warn" title="Turn off the waiting period?">
              It turns off in {durationText(current.delay)}. Until then you can cancel.
            </Alert>
            <div className="row">
              <Button variant="ghost" onClick={() => setConfirmOff(false)}>
                Keep it
              </Button>
              <Button
                variant="danger"
                onClick={() => {
                  setConfirmOff(false);
                  onSave([], 0, true);
                }}
              >
                Turn off
              </Button>
            </div>
          </div>
        )}
      </form>
    </section>
  );
}

function GuardiansSection({
  sec,
  self,
  disabled,
  onSave,
}: {
  sec: SecurityResponse;
  self: string;
  disabled: boolean;
  onSave: (guardians: string[], threshold: number, delay: number) => void;
}) {
  const current = sec.guardians;
  const [text, setText] = useState(current?.guardians.join("\n") ?? "");
  const [threshold, setThreshold] = useState(current?.threshold ?? 2);
  const [delay, setDelay] = useState(current?.delay ?? 24 * 60 * 60);
  const [editing, setEditing] = useState(!current);

  const list = text
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const error = list.some((a) => !StrKey.isValidContract(a))
    ? "Each trusted person must be a Kikko vault address (starts with C)"
    : list.includes(self)
      ? "Your own vault cannot be your trusted person"
      : new Set(list).size !== list.length
        ? "The same vault is listed twice"
        : list.length > 5
          ? "At most 5 trusted people"
          : null;
  const need = Math.min(Math.max(1, threshold), Math.max(1, list.length));

  return (
    <section className="panel stack">
      <div className="panel-head">
        <h3>Trusted people</h3>
        <p className="muted">
          If you lose your 24 words, people you trust can together hand your vault to a new key. They need their own
          Kikko vault, so their approvals are post-quantum signatures too. A recovery waits before it finishes, and
          you can stop it until then.
        </p>
      </div>

      {current && !editing && (
        <>
          <ul className="plain-list">
            {current.guardians.map((g) => (
              <li key={g}>
                <AddressChip address={g} />
              </li>
            ))}
          </ul>
          <div className="review-list">
            <div className="kv">
              <span>Approvals needed</span>
              <span>
                {current.threshold} of {current.guardians.length}
              </span>
            </div>
            <div className="kv">
              <span>A recovery waits</span>
              <span>{durationText(Math.max(current.delay, sec.guard?.delay ?? 0))}</span>
            </div>
          </div>
          <div className="row">
            <Button variant="ghost" onClick={() => setEditing(true)}>
              Change
            </Button>
            <Button variant="ghost" disabled={disabled} onClick={() => onSave([], 0, 0)}>
              Remove all
            </Button>
          </div>
        </>
      )}

      {editing && (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            if (!error && list.length > 0) onSave(list, need, delay);
          }}
        >
          <Field label="Their Kikko vault addresses" hint="One per line, up to 5. Ask them to copy it from their vault." error={list.length ? error : null}>
            <textarea rows={4} value={text} onChange={(e) => setText(e.target.value)} placeholder="C…" spellCheck={false} autoCapitalize="characters" />
          </Field>
          <div className="grid-2">
            <Field label="Approvals needed">
              <select value={need} onChange={(e) => setThreshold(Number(e.target.value))} disabled={list.length === 0}>
                {Array.from({ length: Math.max(1, list.length) }, (_, i) => i + 1).map((n) => (
                  <option key={n} value={n}>
                    {n} of {Math.max(1, list.length)}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="A recovery waits">
              <select value={delay} onChange={(e) => setDelay(Number(e.target.value))}>
                {DELAY_CHOICES.map((c) => (
                  <option key={c.seconds} value={c.seconds}>
                    {c.label}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <div className="row">
            <Button type="submit" disabled={disabled || !!error || list.length === 0}>
              <Icon name="users" size={16} /> Save
            </Button>
            {current && (
              <Button variant="ghost" onClick={() => setEditing(false)}>
                Cancel
              </Button>
            )}
          </div>
        </form>
      )}
    </section>
  );
}
