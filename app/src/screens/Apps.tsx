import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RelayerInfo } from "@kikko/sdk";
import { useApp } from "../state";
import { Alert, BackLink, Button, CopyButton, ExplorerLink, Icon, Page, Spinner } from "../components/ui";
import { CoinLogo } from "../components/CoinLogo";
import { UnlockForm } from "./Unlock";
import {
  answerApp,
  approvePlan,
  closeSoon,
  CODE,
  connectApp,
  isConnected,
  listenForApps,
  openedByApp,
  planRequest,
  RefusedRequest,
  tokenAmount,
  tokenName,
  useAppRequest,
  type AppPlan,
  type AppRequest,
  type TokenName,
} from "../lib/apps";
import { RELAYER_URL, relayer } from "../lib/config";
import { useContacts } from "../lib/contacts";
import { formatDateTime, ledgerToDate, prettySummary, tokenSymbolOf } from "../lib/describe";
import { errorMessage, isAmbiguousSubmitError, nextPaint, shortAddress } from "../lib/format";
import { fundWithFriendbot } from "../lib/horizon";
import { poolsOf } from "../lib/swap";
import { useMounted } from "../lib/useMounted";

/** The example app, served from the relayer's address so that it is a different site than this wallet. */
export const DEMO_APP = import.meta.env.VITE_DEMO_APP_URL || `${RELAYER_URL}/dapp/`;

const hostOf = (origin: string) => new URL(origin).host;

/** `#/apps`: another web app's request when one opened this window, otherwise a page about connecting apps. */
export function Apps() {
  const request = useAppRequest();
  const [waiting, setWaiting] = useState(openedByApp);

  useEffect(() => {
    listenForApps();
    if (request || !waiting) return;
    // Opened from a plain link: nobody is going to ask for anything.
    const t = window.setTimeout(() => setWaiting(false), 4_000);
    return () => window.clearTimeout(t);
  }, [request, waiting]);

  if (request) return <Request key={request.id} request={request} />;
  if (waiting) {
    return (
      <Page>
        <div className="panel inline-busy">
          <Spinner size={16} /> Waiting for the app…
        </div>
      </Page>
    );
  }
  return <AboutApps />;
}

/* ------------------------------------------------------------------ */
/* A request from another site                                         */
/* ------------------------------------------------------------------ */

function Request({ request }: { request: AppRequest }) {
  const { vault } = useApp();
  const host = hostOf(request.origin);
  if (!vault) return <NeedVault request={request} />;
  if (request.method === "connect") return <ConnectSite request={request} vault={vault.address} />;
  if (!isConnected(request.origin, vault.address)) {
    return (
      <Stopped
        request={request}
        title={`${host} is not connected`}
        message="Connect your vault in the app first, then try again. Nothing was signed."
      />
    );
  }
  return <Approve request={request} vault={vault.address} />;
}

function refuse(request: AppRequest, message = "The request was refused in Kikko.", code: number = CODE.refused) {
  answerApp(request, { error: { code, message } });
  closeSoon();
}

function Head({ request, title, children }: { request: AppRequest; title: string; children?: React.ReactNode }) {
  return (
    <div className="stack-sm">
      <div className="app-site">
        <Icon name={request.origin.startsWith("https:") ? "lock" : "globe"} size={14} />
        <span title={request.origin}>{hostOf(request.origin)}</span>
      </div>
      <h1 className="connect-title">{title}</h1>
      {children}
    </div>
  );
}

/** Nothing to approve here: it is broken, or something Kikko never signs. */
function Stopped({ request, title, message, harmful, children }: { request: AppRequest; title: string; message: string; harmful?: boolean; children?: React.ReactNode }) {
  return (
    <Page>
      <section className="panel stack">
        <Head request={request} title={title} />
        <Alert kind={harmful ? "error" : "warn"}>{message}</Alert>
        {children}
        <Button block variant={children ? "ghost" : "primary"} onClick={() => refuse(request, message, CODE.invalid)}>
          Back to {hostOf(request.origin)}
        </Button>
      </section>
    </Page>
  );
}

function NeedVault({ request }: { request: AppRequest }) {
  const { go } = useApp();
  return (
    <Page>
      <section className="panel stack">
        <Head request={request} title="You need a vault first">
          <p className="muted">There is no Kikko vault in this browser yet. Make one in a few seconds, then you come right back here.</p>
        </Head>
        <div className="stack-sm">
          <Button block onClick={() => go("quick")}>
            <Icon name="key" size={16} /> Quick start with a passkey
          </Button>
          <Button block variant="ghost" onClick={() => go("restore")}>
            I already have a vault
          </Button>
          <button type="button" className="text-btn" onClick={() => refuse(request)}>
            Not now
          </button>
        </div>
      </section>
    </Page>
  );
}

function ConnectSite({ request, vault }: { request: AppRequest; vault: string }) {
  const { info } = useApp();
  const armed = useArmed();
  const wrongNetwork = !!request.params.networkPassphrase && request.params.networkPassphrase !== info!.networkPassphrase;
  const known = !wrongNetwork && isConnected(request.origin, vault);

  const connect = useCallback(() => {
    connectApp(request.origin, vault);
    answerApp(request, { result: { address: vault } });
    closeSoon();
  }, [request, vault]);

  // Connected before: the site only needs the address again.
  useEffect(() => {
    if (known) connect();
  }, [known, connect]);

  if (wrongNetwork) {
    return <Stopped request={request} title="Another network" message="This app is on another Stellar network. Your vault is on testnet." />;
  }
  if (known) {
    return (
      <Page>
        <div className="panel inline-busy">
          <Spinner size={16} /> Connected. Going back…
        </div>
      </Page>
    );
  }
  return (
    <Page>
      <section className="panel stack">
        <Head request={request} title="Connect your vault to this app?" />
        <ul className="checks">
          <li>
            <Icon name="check" size={16} /> It sees your vault's address, balances and history
          </li>
          <li>
            <Icon name="check" size={16} /> It can ask you to approve payments and contract calls
          </li>
        </ul>
        <ul className="checks checks-no">
          <li>
            <Icon name="x" size={16} /> It cannot move anything unless you approve it here, each time
          </li>
          <li>
            <Icon name="x" size={16} /> It cannot change your key, your limit or your trusted people
          </li>
        </ul>
        <div className="kv">
          <span>Vault</span>
          <code title={vault}>{shortAddress(vault)}</code>
        </div>
        <div className="app-actions">
          <Button variant="ghost" onClick={() => refuse(request)}>
            Cancel
          </Button>
          <Button disabled={!armed} onClick={connect}>
            Connect
          </Button>
        </div>
      </section>
    </Page>
  );
}

/** False for a moment after this window appears, so a click meant for the page under it cannot approve anything. */
function useArmed(ms = 900): boolean {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    let t = 0;
    const wait = () => {
      setArmed(false);
      window.clearTimeout(t);
      t = window.setTimeout(() => setArmed(true), ms);
    };
    wait();
    window.addEventListener("focus", wait);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener("focus", wait);
    };
  }, [ms]);
  return armed;
}

type Stage = "reading" | "review" | "signing" | "sending" | "done" | "unsure";

function Approve({ request, vault }: { request: AppRequest; vault: string }) {
  const { info, session, offline, networkMismatch } = useApp();
  const mounted = useMounted();
  const armed = useArmed();
  const [stage, setStage] = useState<Stage>("reading");
  const [plan, setPlan] = useState<AppPlan | null>(null);
  const [names, setNames] = useState<Map<string, TokenName | null>>(new Map());
  const [refused, setRefused] = useState<RefusedRequest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hash, setHash] = useState<string | null>(null);
  const [funding, setFunding] = useState(false);
  const inflight = useRef(false);
  const host = hostOf(request.origin);

  const read = useCallback(async () => {
    setStage("reading");
    setError(null);
    setRefused(null);
    try {
      const next = await planRequest(request, vault, info!);
      const tokens = [...new Set([...next.review.outflows.map((o) => o.token), ...next.gains.keys()])];
      const named = await Promise.all(tokens.map(async (t) => [t, await tokenName(info!, t)] as const));
      if (!mounted.current) return;
      setNames(new Map(named));
      setPlan(next);
      setStage("review");
    } catch (e) {
      if (!mounted.current) return;
      if (e instanceof RefusedRequest) setRefused(e);
      else setError(errorMessage(e));
    }
  }, [request, vault, info, mounted]);
  useEffect(() => void read(), [read]);

  async function fund() {
    setFunding(true);
    setError(null);
    try {
      await fundWithFriendbot(vault);
      if (mounted.current) await read();
    } catch (e) {
      if (mounted.current) setError(errorMessage(e));
    } finally {
      if (mounted.current) setFunding(false);
    }
  }

  async function approve() {
    if (!plan || !session || inflight.current) return;
    inflight.current = true;
    setError(null);
    setStage("signing");
    let sent = false;
    try {
      await nextPaint();
      const result = await approvePlan({
        plan,
        vault,
        keypair: session.keypair,
        info: info!,
        submit: (func, entries) => relayer.submitAppCall(func, entries),
        onSigned: () => {
          sent = true;
          if (mounted.current) setStage("sending");
        },
      });
      answerApp(request, { result });
      if (!mounted.current) return;
      setHash("hash" in result && result.hash ? result.hash : null);
      setStage("done");
      closeSoon(sent ? 2_200 : 700);
    } catch (e) {
      if (sent && isAmbiguousSubmitError(e)) {
        answerApp(request, { error: { code: CODE.network, message: "The reply was lost. The call may have gone through: check before trying again." } });
        if (mounted.current) setStage("unsure");
      } else if (mounted.current) {
        setError(errorMessage(e));
        setStage("review");
      }
    } finally {
      inflight.current = false;
    }
  }

  if (refused) {
    return (
      <Stopped
        request={request}
        title={refused.why === "harmful" ? "Kikko stopped this request" : refused.why === "short" ? "Not enough coins" : "This cannot be approved"}
        message={refused.message}
        harmful={refused.why === "harmful"}
      >
        {refused.why === "short" && (
          <>
            {error && <Alert kind="error">{error}</Alert>}
            <Button block busy={funding} onClick={() => void fund()}>
              <Icon name="deposit" size={16} /> Get free test XLM
            </Button>
          </>
        )}
      </Stopped>
    );
  }

  if (stage === "done" || stage === "unsure") {
    return (
      <Page>
        <section className="panel stack center app-done">
          {stage === "done" ? (
            <>
              <div className="success-mark">
                <Icon name="check" size={28} />
              </div>
              <h2>{hash ? "Done" : "Signed"}</h2>
              <p className="muted">This window closes by itself.</p>
            </>
          ) : (
            <Alert kind="warn" title="Did it go through?">
              The connection dropped after this was sent. Check your vault's activity before you try again.
            </Alert>
          )}
          {hash && <ExplorerLink href={`${info!.explorer}/tx/${hash}`}>View transaction</ExplorerLink>}
          <Button block variant="ghost" onClick={() => closeSoon()}>
            Back to {host}
          </Button>
        </section>
      </Page>
    );
  }

  const busy = stage === "signing" || stage === "sending";
  const submits = plan?.kind === "call" && plan.submit;
  return (
    <Page>
      <section className="panel stack">
        <Head request={request} title={titleOf(plan)} />
        {!plan && !error && (
          <div className="inline-busy">
            <Spinner size={16} /> Reading what the app asks for…
          </div>
        )}
        {plan && <ReviewList plan={plan} names={names} vault={vault} info={info!} />}
        {error && <Alert kind="error">{error}</Alert>}
        {submits && offline && <Alert kind="warn">Kikko's service cannot be reached right now, so this cannot be sent.</Alert>}
        {!plan && error && (
          <Button variant="ghost" onClick={() => void read()}>
            Try again
          </Button>
        )}
        {plan && !session && <UnlockForm />}
        <div className="app-actions">
          <Button variant="ghost" disabled={busy} onClick={() => refuse(request)}>
            Refuse
          </Button>
          {plan && session && (
            <Button busy={busy} disabled={!armed || networkMismatch || (submits && offline)} onClick={() => void approve()}>
              {stage === "signing" ? "Signing…" : stage === "sending" ? "Sending…" : "Approve"}
            </Button>
          )}
        </div>
      </section>
    </Page>
  );
}

/** Whether the calls are nothing but plain token transfers. */
const onlyPays = (plan: AppPlan) =>
  plan.review.outflows.length > 0 && plan.review.others.length === 0 && plan.review.outflows.every((o) => o.kind === "pay");

function titleOf(plan: AppPlan | null): string {
  if (!plan) return "This app asks for something";
  if (onlyPays(plan)) return "Approve this payment?";
  return "Approve this request?";
}

function ReviewList({ plan, names, vault, info }: { plan: AppPlan; names: Map<string, TokenName | null>; vault: string; info: RelayerInfo }) {
  const contacts = useContacts();
  const { calls, outflows, others } = plan.review;
  const place = (address: string | null) => {
    if (!address) return "";
    if (address === vault) return "your own vault";
    if (poolsOf(info).includes(address)) return "Kikko's swap pool";
    return contacts.nameOf(address) ?? shortAddress(address);
  };
  const amount = (token: string, value: bigint) => {
    const name = names.get(token);
    return name ? `${tokenAmount(value, name.decimals)} ${name.symbol}` : `${value} units of ${shortAddress(token)}`;
  };
  const strange = [...names].filter(([, n]) => !n?.known).map(([t]) => t);
  const unknown = others.some((c) => !poolsOf(info).includes(c.contract) && !tokenSymbolOf(info, c.contract));

  return (
    <div className="stack">
      <div className="app-moves">
        {outflows.map((o, i) => (
          <Move key={i} out label={o.kind === "allow" ? "It may take up to" : o.kind === "burn" ? "You destroy" : "You send"} token={names.get(o.token)}>
            <strong>{amount(o.token, o.amount)}</strong>
            <span className="muted small" title={o.to ?? undefined}>
              {o.kind === "allow"
                ? `${place(o.to)}, ${o.until && o.until > plan.latestLedger ? `until ${formatDateTime(ledgerToDate(o.until, plan.latestLedger))}` : "this moment only"}`
                : o.kind === "burn"
                  ? "for good"
                  : `to ${place(o.to)}`}
            </span>
          </Move>
        ))}
        {[...plan.gains].map(([token, value]) => (
          <Move key={token} label="You get about" token={names.get(token)}>
            <strong>{amount(token, value)}</strong>
          </Move>
        ))}
        {outflows.length === 0 && plan.gains.size === 0 && <p className="muted">No coins leave your vault with this call itself.</p>}
      </div>

      <div className="app-facts">
        {others.map((c, i) => (
          <div key={i} className="kv">
            <span>Runs</span>
            <span className="right">
              <code>{c.fn}</code> on <span title={c.contract}>{tokenSymbolOf(info, c.contract) ?? place(c.contract)}</span>
            </span>
          </div>
        ))}
        {plan.kind === "call" && (
          <div className="kv">
            <span>Network fee</span>
            <span>{plan.submit ? "0, Kikko pays it" : "Paid by the app"}</span>
          </div>
        )}
      </div>

      {outflows.some((o) => o.kind === "allow") && (
        <Alert kind="warn" title="This lets someone else take coins later">
          The address above can take that amount without asking you again. Approve it only if you know why the app needs it.
        </Alert>
      )}
      {strange.length > 0 && (
        <Alert kind="warn">
          Kikko does not know this coin ({strange.map((t) => shortAddress(t, 4, 4)).join(", ")}). Anyone can make a coin with any name.
        </Alert>
      )}
      {unknown && (
        <Alert kind="warn">
          Kikko does not know this contract and cannot say what else it does. Approve only if you trust the app.
        </Alert>
      )}
      <details className="app-details">
        <summary>Technical details</summary>
        <pre className="tech">{calls.map(prettySummary).join("\n\n")}</pre>
      </details>
    </div>
  );
}

function Move({ out, label, token, children }: { out?: boolean; label: string; token: TokenName | null | undefined; children: React.ReactNode }) {
  return (
    <div className={`app-move${out ? " out" : ""}`}>
      {token?.known ? <CoinLogo symbol={token.symbol as "XLM"} size={30} decorative /> : <span className="app-move-icon"><Icon name="globe" size={16} /></span>}
      <span className="muted small app-move-label">{label}</span>
      <span className="app-move-body">{children}</span>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* About connecting apps                                               */
/* ------------------------------------------------------------------ */

const STEPS: [title: string, text: string][] = [
  ["The app opens Kikko", "In a small window of its own. The app never sees your key, your phrase or your password."],
  ["You read what it asks", "What leaves your vault, who gets it, and what you should get back. Straight from what you sign, not from what the app says."],
  ["Your vault approves it", "With your ML-DSA key, for that one call. Kikko sends it and pays the network fee."],
];

function AboutApps() {
  const { go } = useApp();
  const wallet = typeof window === "undefined" ? "" : window.location.origin;
  const code = useMemo(
    () =>
      `import { KikkoWallet } from "${wallet}/connect.js";

const kikko = new KikkoWallet();
const { address } = await kikko.getAddress();

// xdr: a transaction with your contract call
const { hash } = await kikko.signAndSubmitTransaction(xdr);`,
    [wallet],
  );
  return (
    <Page wide>
      <div className="claude-page">
        <BackLink onClick={() => go("home")} />
        <div className="claude-hero">
          <div className="stack">
            <span className="eyebrow">
              <Icon name="link" size={14} /> Connect apps
            </span>
            <h1>Use your vault in other Stellar apps.</h1>
            <p className="lead">
              An app asks, you approve in Kikko, and your post-quantum key signs that one call. The daily limit you set still
              holds, whatever the app asks for.
            </p>
            <div className="row">
              <a className="btn btn-primary" href={DEMO_APP} target="_blank" rel="noreferrer">
                <Icon name="external" size={16} /> Open the example app
              </a>
            </div>
          </div>
          <ol className="app-steps">
            {STEPS.map(([title, text], i) => (
              <li key={title}>
                <span className="claude-step-n">{i + 1}</span>
                <div>
                  <strong>{title}</strong>
                  <p className="muted small">{text}</p>
                </div>
              </li>
            ))}
          </ol>
        </div>

        <div className="claude-grid">
          <section className="panel stack">
            <h3 className="hiw-h-icon">
              <Icon name="lock" size={18} /> Never signed for an app
            </h3>
            <ul className="checks checks-no">
              {[
                "Changing your key, your limit or your trusted people",
                "Adding a key that can spend from your vault",
                "Changing the code your vault runs on",
                "Approving someone else's recovery",
              ].map((t) => (
                <li key={t}>
                  <Icon name="x" size={16} /> {t}
                </li>
              ))}
            </ul>
            <p className="muted small">You see and disconnect your apps in Settings → Connected apps.</p>
          </section>
          <section className="panel stack">
            <h3 className="hiw-h-icon">
              <Icon name="doc" size={18} /> For developers
            </h3>
            <pre className="tech">{code}</pre>
            <div className="row">
              <CopyButton text={code} label="Copy" />
            </div>
            <p className="muted small">
              One file, no dependencies, with the methods of SEP-43, so it also fits a wallet picker as a module. Your app has
              to accept contract accounts (<code>C…</code>): a vault has no <code>G…</code> address.
            </p>
          </section>
        </div>
      </div>
    </Page>
  );
}
