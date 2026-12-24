import { useEffect, useMemo, useState } from "react";
import { encodeAgentKey, generateAgentSeed, keypairFromSeed, toBase64, type TokenSymbol, TOKEN_SYMBOLS } from "@kikko/sdk";
import { connectRequest, rememberConnect, useApp } from "../state";
import { Alert, Button, Icon, LogoMark, Page, Spinner } from "../components/ui";
import { RELAYER_URL, relayer } from "../lib/config";
import { errorMessage, shortAddress } from "../lib/format";
import { buildAddAgentAction, MAX_RECIPIENTS, parseLimits, PERIODS } from "../lib/agents";
import { useContacts } from "../lib/contacts";
import { poolsOf } from "../lib/swap";
import { useMounted } from "../lib/useMounted";
import { useOwnerAction } from "../lib/useOwnerAction";
import { VaultUpdateNote } from "./AgentKeys";

interface RequestInfo {
  clientName: string;
  redirectHost: string;
  trusted: boolean;
}

const DURATIONS = [7, 30, 90] as const;

async function oauth<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${RELAYER_URL}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string; code?: string };
  if (!res.ok) throw Object.assign(new Error(data.error ?? `Kikko service error ${res.status}`), { status: res.status });
  return data;
}

/** Hands the agent key to the sign-in, waiting for it to land on the vault. */
async function approve(req: string, agentKey: string, contacts: Record<string, string>): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      const { redirect } = await oauth<{ redirect: string }>("/oauth/approve", { req, agentKey, contacts });
      return redirect;
    } catch (e) {
      if ((e as { status?: number }).status !== 409 || attempt >= 8) throw e;
      await new Promise((r) => setTimeout(r, 2500));
    }
  }
}

/** Shown before a vault exists on this device: keep the request, make or open one, come back. */
function NeedVault({ request }: { request: RequestInfo | null }) {
  const { go } = useApp();
  return (
    <div className="stack">
      <p className="muted">
        {request?.clientName ?? "Claude"} wants to use a Kikko vault, but there is none on this device yet. Make one in a
        few seconds, then you come right back here.
      </p>
      <div className="stack-sm">
        <Button block onClick={() => go("quick")}>
          <Icon name="key" size={16} /> Quick start with a passkey
        </Button>
        <Button block variant="ghost" onClick={() => go("restore")}>
          I already have a vault
        </Button>
      </div>
    </div>
  );
}

export function Connect() {
  const { go, session, vault, info } = useApp();
  const mounted = useMounted();
  const add = useOwnerAction();
  const { list: contacts } = useContacts();
  const [req] = useState(() => connectRequest());
  const [request, setRequest] = useState<RequestInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [limitText, setLimitText] = useState<Record<TokenSymbol, string>>({ XLM: "100", USDC: "50", EURC: "" });
  const [period, setPeriod] = useState<number>(PERIODS[0].ledgers);
  const [days, setDays] = useState<number>(30);
  const [allowPool, setAllowPool] = useState(true);
  const [onlyContacts, setOnlyContacts] = useState(false);
  const [shareContacts, setShareContacts] = useState(true);
  const [stage, setStage] = useState<"form" | "creating" | "linking" | "done">("form");
  const [error, setError] = useState<string | null>(null);
  const [madeKey, setMadeKey] = useState<string | null>(null);

  useEffect(() => {
    rememberConnect(req);
    if (!req) return setLoadError("This link is missing its sign-in request. Start again from Claude.");
    oauth<RequestInfo>(`/oauth/request?req=${encodeURIComponent(req)}`)
      .then((r) => mounted.current && setRequest(r))
      .catch((e) => mounted.current && setLoadError(errorMessage(e)));
  }, [req, mounted]);

  const pools = poolsOf(info);
  const allowed = allowPool ? pools : [];
  const limits = parseLimits(limitText);
  const contactAddrs = useMemo(() => [...new Set(contacts.map((c) => c.address))], [contacts]);
  const recipientsFit = contactAddrs.length > 0 && contactAddrs.length + allowed.length <= MAX_RECIPIENTS;
  const recipients = onlyContacts && recipientsFit ? [...contactAddrs, ...allowed] : [];
  const sharedContacts = shareContacts ? Object.fromEntries(contacts.map((c) => [c.name, c.address])) : {};

  async function finish(key: string) {
    setStage("linking");
    setError(null);
    try {
      const redirect = await approve(req!, key, sharedContacts);
      rememberConnect(null);
      if (!mounted.current) return;
      setStage("done");
      window.location.assign(redirect);
    } catch (e) {
      if (mounted.current) {
        setError(errorMessage(e));
        setStage("form");
      }
    }
  }

  async function allow() {
    setError(null);
    if (!session || !req) return;
    if (limits.error) return setError(limits.error);
    setStage("creating");
    const seed = generateAgentSeed();
    const kp = keypairFromSeed(seed);
    try {
      const latest = await relayer.agents(session.address);
      const action = buildAddAgentAction({
        account: session.address,
        publicKey: toBase64(kp.publicKey),
        limits: limits.limits,
        recipients,
        periodLedgers: period,
        validityDays: days,
        latestLedger: latest.latestLedger,
      });
      const text = encodeAgentKey(session.address, seed);
      const res = await add.run(action);
      if (!res) {
        if (mounted.current) setStage("form");
        return;
      }
      if (!mounted.current) return;
      setMadeKey(text);
      await finish(text);
    } catch (e) {
      if (mounted.current) {
        setError(errorMessage(e));
        setStage("form");
      }
    } finally {
      seed.fill(0);
      kp.secretKey.fill(0);
    }
  }

  async function deny() {
    rememberConnect(null);
    if (!req) return go("home");
    try {
      const { redirect } = await oauth<{ redirect: string }>("/oauth/deny", { req });
      window.location.assign(redirect);
    } catch {
      go("home");
    }
  }

  const name = request?.clientName ?? "Claude";
  const busy = stage !== "form";

  return (
    <Page>
      <div className="connect">
        <div className="connect-link" aria-hidden="true">
          <span className="connect-node connect-node-claude">
            <Icon name="spark" size={22} />
          </span>
          <span className="connect-wire">
            <span />
          </span>
          <span className="connect-node connect-node-kikko">
            <LogoMark size={34} />
          </span>
        </div>

        <section className="panel stack connect-panel">
          <div className="stack-sm">
            <span className="eyebrow">
              <Icon name="shield" size={14} /> Connect to Kikko
            </span>
            <h1 className="connect-title">{name} wants to use your vault</h1>
            {request && (
              <p className="muted small">
                After you allow it you go back to <b>{request.redirectHost}</b>.
                {session && <> Vault {shortAddress(session.address, 4, 4)}.</>}
              </p>
            )}
          </div>

          {loadError && <Alert kind="error">{loadError}</Alert>}
          {request && !request.trusted && (
            <Alert kind="error" title="This is not Claude">
              The request sends you back to {request.redirectHost}. Only allow it if you started this yourself and trust
              that site.
            </Alert>
          )}

          {!loadError && !request && (
            <div className="row">
              <Spinner /> <span className="muted">Checking the request…</span>
            </div>
          )}

          {request && !vault && <NeedVault request={request} />}

          {request && vault && session && (
            <>
              <VaultUpdateNote />
              <form
                className="stack"
                onSubmit={(e) => {
                  e.preventDefault();
                  void allow();
                }}
              >
                <div className="field">
                  <span className="field-label">How much {name} may spend</span>
                  <div className="grid-3">
                    {TOKEN_SYMBOLS.map((t) => (
                      <label key={t} className="connect-limit">
                        <input
                          inputMode="decimal"
                          value={limitText[t]}
                          onChange={(e) => setLimitText({ ...limitText, [t]: e.target.value })}
                          placeholder="0"
                          aria-label={`${t} limit`}
                          autoComplete="off"
                          disabled={busy}
                        />
                        <span>{t}</span>
                      </label>
                    ))}
                  </div>
                  <span className="field-hint">Leave a token empty to keep {name} away from it.</span>
                </div>

                <div className="connect-row">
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
                          disabled={busy}
                        >
                          {p.label === "30 days" ? "month" : p.label.replace("1 ", "")}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="field">
                    <span className="field-label">Connection lasts</span>
                    <div className="segmented" role="radiogroup" aria-label="Duration">
                      {DURATIONS.map((d) => (
                        <button
                          key={d}
                          type="button"
                          role="radio"
                          aria-checked={days === d}
                          className={days === d ? "on" : ""}
                          onClick={() => setDays(d)}
                          disabled={busy}
                        >
                          {d} days
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="stack-sm">
                  {pools.length > 0 && (
                    <label className="check-row">
                      <input type="checkbox" checked={allowPool} onChange={(e) => setAllowPool(e.target.checked)} disabled={busy} />
                      <span>Let it swap and add to or take from the pools</span>
                    </label>
                  )}
                  <label className="check-row">
                    <input
                      type="checkbox"
                      checked={onlyContacts && recipientsFit}
                      onChange={(e) => setOnlyContacts(e.target.checked)}
                      disabled={busy || !recipientsFit}
                    />
                    <span>
                      Only let it pay people in my address book
                      {!recipientsFit && (
                        <small className="muted">
                          {" "}
                          ({contactAddrs.length === 0 ? "your address book is empty" : `works with up to ${MAX_RECIPIENTS - allowed.length} people`})
                        </small>
                      )}
                    </span>
                  </label>
                  {contacts.length > 0 && (
                    <label className="check-row">
                      <input type="checkbox" checked={shareContacts} onChange={(e) => setShareContacts(e.target.checked)} disabled={busy} />
                      <span>Let it pay my {contacts.length} saved {contacts.length === 1 ? "contact" : "contacts"} by name</span>
                    </label>
                  )}
                </div>

                <ul className="checks connect-terms">
                  <li>
                    <Icon name="check" size={16} />
                    <span>Your vault checks every request on Stellar, so {name} can never go past these limits.</span>
                  </li>
                  <li>
                    <Icon name="check" size={16} />
                    <span>It cannot touch your key, trusted people, waiting period or your own plans.</span>
                  </li>
                  <li>
                    <Icon name="check" size={16} />
                    <span>
                      Disconnect any time: remove its key in <b>Settings → Agent keys</b>.
                    </span>
                  </li>
                </ul>

                {(error || add.error) && <Alert kind="error">{error ?? add.error}</Alert>}

                <div className="row connect-actions">
                  <Button variant="ghost" type="button" onClick={deny} disabled={busy}>
                    Cancel
                  </Button>
                  {madeKey && stage === "form" ? (
                    <Button type="button" onClick={() => void finish(madeKey)}>
                      Try connecting again
                    </Button>
                  ) : (
                    <Button type="submit" busy={busy} disabled={!!loadError || add.unsure}>
                      <Icon name="shield" size={16} />{" "}
                      {stage === "creating" ? "Signing…" : stage === "linking" ? "Connecting…" : stage === "done" ? "Going back…" : "Allow"}
                    </Button>
                  )}
                </div>
              </form>
            </>
          )}
        </section>
      </div>
    </Page>
  );
}
