import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fromStroops, pairTokens, SIGNATURE_LEN, type PricesResponse, type SwapPoolResponse, type TokenSymbol } from "@kikko/sdk";
import { rememberReturn, useApp } from "../state";
import { Alert, BackLink, Button, CopyButton, ExplorerLink, Field, Icon, Page, Spinner } from "../components/ui";
import { CoinLogo } from "../components/CoinLogo";
import { UnlockForm } from "./Unlock";
import { relayer } from "../lib/config";
import { displayAmount, errorMessage, nextPaint, shortAddress } from "../lib/format";
import { fundWithFriendbot } from "../lib/horizon";
import { useMounted } from "../lib/useMounted";
import { askPrice, DEMO_PAGE, parsePageUrl, payPage, type PageContent, type PagePrice, type PaidPage } from "../lib/webpay";

type Stage = "asking" | "price" | "signing" | "opening" | "open";

/** Pay for a web page with x402: public, so anyone can see it work before making a vault. */
export function WebPay() {
  const { info, session, vault, go, offline, networkMismatch } = useApp();
  const mounted = useMounted();
  const [url, setUrl] = useState(DEMO_PAGE);
  const [stage, setStage] = useState<Stage>("asking");
  const [page, setPage] = useState<PagePrice | null>(null);
  const [content, setContent] = useState<PageContent | null>(null);
  const [paid, setPaid] = useState<PaidPage | null>(null);
  const [token, setToken] = useState<TokenSymbol>("XLM");
  const [error, setError] = useState<string | null>(null);
  const [balances, setBalances] = useState<Record<TokenSymbol, string> | null>(null);
  const [funding, setFunding] = useState(false);
  const inflight = useRef(false);
  const address = session?.address;

  const ask = useCallback(
    async (target: string) => {
      setUrl(target);
      setStage("asking");
      setPage(null);
      setContent(null);
      setPaid(null);
      setError(null);
      try {
        const res = await askPrice(target, info!);
        if (!mounted.current) return;
        if (res.kind === "open") {
          setContent(res.content);
          setStage("open");
        } else {
          setPage(res);
          setToken((t) => (res.choices.some((c) => c.token === t) ? t : res.choices[0].token));
          setStage("price");
        }
      } catch (e) {
        if (mounted.current) setError(errorMessage(e));
      }
    },
    [info, mounted],
  );

  useEffect(() => {
    void ask(DEMO_PAGE);
  }, [ask]);

  const loadBalances = useCallback(async () => {
    if (!address) return;
    try {
      const res = await relayer.account(address);
      if (mounted.current) setBalances(res.balances);
    } catch {
      /* the payment itself says when there is not enough */
    }
  }, [address, mounted]);
  useEffect(() => void loadBalances(), [loadBalances]);

  const choice = page?.choices.find((c) => c.token === token) ?? null;
  const short = !!choice && !!balances && BigInt(balances[token] ?? "0") < BigInt(choice.requirement.amount);

  async function pay() {
    if (!page || !session || !info || inflight.current) return;
    inflight.current = true;
    setError(null);
    setStage("signing");
    try {
      await nextPaint();
      const res = await payPage({
        page,
        token,
        vault: session.address,
        keypair: session.keypair,
        info,
        prepare: (a) => relayer.prepare(a),
        onSigned: () => mounted.current && setStage("opening"),
      });
      if (!mounted.current) return;
      setPaid(res);
      setContent(res.content);
      setStage("open");
      void loadBalances();
    } catch (e) {
      if (!mounted.current) return;
      setError(errorMessage(e));
      setStage("price");
    } finally {
      inflight.current = false;
    }
  }

  async function fund() {
    if (!address || funding) return;
    setFunding(true);
    setError(null);
    try {
      await fundWithFriendbot(address);
      await loadBalances();
      if (mounted.current) setToken("XLM");
    } catch (e) {
      if (mounted.current) setError(errorMessage(e));
    } finally {
      if (mounted.current) setFunding(false);
    }
  }

  const start = (screen: "quick" | "restore") => {
    rememberReturn("x402");
    go(screen);
  };

  const busy = stage === "signing" || stage === "opening";

  return (
    <Page wide>
      <div className="stack webpay">
        <BackLink onClick={() => go("home")} />
        <div className="panel-head webpay-head">
          <span className="eyebrow">x402 · pay for a web page</span>
          <h1>The page asks. Your vault pays. It opens.</h1>
          <p className="lead">
            x402 lets a web page ask for a few cents instead of a card or an account. Try it on a real one: your vault
            signs the exact price with its post-quantum key, and Kikko pays the network fee.
          </p>
        </div>

        <div className="webpay-grid">
          <Browser url={url} stage={stage} page={page} content={content} failed={!!error && !page} />

          <div className="panel stack webpay-side">
            {error && <Alert kind="error">{error}</Alert>}

            {stage === "asking" && !error && (
              <div className="inline-busy">
                <Spinner size={16} /> Asking the page for its price…
              </div>
            )}
            {stage === "asking" && error && (
              <Button variant="ghost" onClick={() => void ask(url)}>
                Try again
              </Button>
            )}

            {(stage === "price" || busy) && page && choice && (
              <>
                <div className="webpay-price">
                  <span className="muted small">The page asks for</span>
                  <span className="webpay-amount">
                    <CoinLogo symbol={token} size={28} decorative />
                    <strong>
                      {displayAmount(choice.requirement.amount)} {token}
                    </strong>
                  </span>
                  {page.choices.length > 1 && (
                    <div className="segmented" role="radiogroup" aria-label="Pay with">
                      {page.choices.map((c) => (
                        <button
                          key={c.token}
                          type="button"
                          role="radio"
                          aria-checked={token === c.token}
                          className={token === c.token ? "on" : ""}
                          disabled={busy}
                          onClick={() => setToken(c.token)}
                        >
                          {displayAmount(c.requirement.amount)} {c.token}
                        </button>
                      ))}
                    </div>
                  )}
                  <span className="muted small">
                    Paid to <code title={choice.requirement.payTo}>{shortAddress(choice.requirement.payTo, 6, 6)}</code>
                  </span>
                </div>

                {!vault ? (
                  <div className="stack-sm">
                    <Button block onClick={() => start("quick")}>
                      <Icon name="key" size={16} /> Make a vault and pay
                    </Button>
                    <p className="muted small center">
                      Protected by your fingerprint or face, nothing to write down. You come back here to pay, with free test coins.{" "}
                      <button type="button" className="text-btn" onClick={() => start("restore")}>
                        I already have a vault
                      </button>
                    </p>
                  </div>
                ) : !session ? (
                  <UnlockForm />
                ) : short ? (
                  <div className="stack-sm">
                    <p className="muted small">
                      Your vault holds {displayAmount(balances?.[token] ?? "0")} {token}. Test coins are free.
                    </p>
                    <Button block busy={funding} onClick={() => void fund()}>
                      <Icon name="deposit" size={16} /> Get free test XLM
                    </Button>
                  </div>
                ) : (
                  <Button block busy={busy} disabled={offline || networkMismatch} onClick={() => void pay()}>
                    {stage === "signing"
                      ? "Signing with your key…"
                      : stage === "opening"
                        ? "Paying and opening…"
                        : `Pay ${displayAmount(choice.requirement.amount)} ${token} and open`}
                  </Button>
                )}
              </>
            )}

            {stage === "open" && paid && info && (
              <div className="stack-sm">
                <h3 className="hiw-h-icon">
                  <Icon name="check" size={18} /> Paid. The page is open.
                </h3>
                <div>
                  <div className="kv">
                    <span>You paid</span>
                    <strong>
                      {fromStroops(paid.choice.requirement.amount)} {paid.choice.token}
                    </strong>
                  </div>
                  <div className="kv">
                    <span>Network fee</span>
                    <span>0, Kikko paid it</span>
                  </div>
                  <div className="kv">
                    <span>Signed with</span>
                    <span>ML-DSA-65, {SIGNATURE_LEN.toLocaleString("en-US")} bytes</span>
                  </div>
                  {paid.settlement?.transaction && (
                    <div className="kv">
                      <span>On Stellar</span>
                      <ExplorerLink href={`${info.explorer}/tx/${paid.settlement.transaction}`}>View transaction</ExplorerLink>
                    </div>
                  )}
                </div>
                <Button variant="ghost" onClick={() => void ask(url)}>
                  <Icon name="refresh" size={16} /> Open it again
                </Button>
              </div>
            )}
            {stage === "open" && !paid && <Alert kind="info">This page is free. Nothing was paid.</Alert>}
          </div>
        </div>

        <Exchange stage={stage} page={page} choice={choice} paid={paid} url={url} />
        <OtherPage current={url} disabled={busy} onOpen={(u) => void ask(u)} />

        <section className="panel webpay-claude">
          <div>
            <h3>Claude can pay too</h3>
            <p className="muted">
              Connect Claude to your vault with a daily limit, then ask: “Open <code>{DEMO_PAGE}</code> and pay for it.” It
              tells you the price first, and your vault refuses anything over the limit.
            </p>
          </div>
          <div className="row">
            <CopyButton text={DEMO_PAGE} label="Copy link" />
            <Button variant="ghost" onClick={() => go("claude")}>
              <Icon name="spark" size={16} /> Use with Claude
            </Button>
          </div>
        </section>
      </div>
    </Page>
  );
}

/* ------------------------------------------------------------------ */
/* The page being opened                                               */
/* ------------------------------------------------------------------ */

function Browser({ url, stage, page, content, failed }: { url: string; stage: Stage; page: PagePrice | null; content: PageContent | null; failed: boolean }) {
  const open = stage === "open" && !!content;
  const title = page?.required.resource?.description;
  return (
    <section className={`webpay-browser${open ? " open" : ""}`} aria-label="The page" aria-live="polite">
      <div className="webpay-bar">
        <Icon name={open ? "globe" : "lock"} size={14} />
        <span title={url}>{url.replace(/^https?:\/\//, "")}</span>
        <span className={`webpay-status${open ? " ok" : ""}`}>{open ? "200 OK" : page ? "402 Payment Required" : failed ? "No answer" : "…"}</span>
      </div>
      <div className="webpay-view">
        {open ? (
          <Content content={content} />
        ) : (
          <div className="webpay-locked">
            <div className="webpay-ghost" aria-hidden="true">
              {[72, 94, 58, 86, 40, 78].map((w, i) => (
                <span key={i} style={{ width: `${w}%` }} />
              ))}
            </div>
            <div className="webpay-lock">
              <span className="webpay-lock-icon">
                <Icon name="lock" size={22} />
              </span>
              <strong>{failed ? "Could not open this page" : page ? "Opens once it is paid" : "Opening…"}</strong>
              {title && !failed && <span className="muted small">{title}</span>}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

interface Snapshot {
  snapshot: "kikko-market";
  at: string;
  prices: PricesResponse | null;
  pools: SwapPoolResponse[];
}

const isSnapshot = (v: unknown): v is Snapshot => !!v && typeof v === "object" && (v as Snapshot).snapshot === "kikko-market";

const usd = (raw: string | undefined) =>
  raw ? `$${(Number(BigInt(raw) / 10n ** 10n) / 1e8).toLocaleString("en-US", { minimumFractionDigits: 4, maximumFractionDigits: 4 })}` : "–";

function Content({ content }: { content: PageContent }) {
  const text = useMemo(() => ("text" in content ? content.text : JSON.stringify(content.json, null, 2).slice(0, 4_000)), [content]);
  if (!("json" in content) || !isSnapshot(content.json)) {
    // Shown as text only: what a page sends is never run or rendered as a page here.
    return <pre className="webpay-raw">{text}</pre>;
  }
  const s = content.json;
  const holds = (s.pools ?? []).map((p) => {
    const [a, b] = pairTokens(p.pair);
    return `${displayAmount(p.reserves[0], 0)} ${a} and ${displayAmount(p.reserves[1], 0)} ${b}`;
  });
  return (
    <article className="webpay-report">
      <span className="eyebrow">Market report</span>
      <h2>Stellar testnet, {new Date(s.at).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" })}</h2>
      <div className="webpay-quotes">
        {(["XLM", "USDC", "EURC"] as const).filter((t) => s.prices?.prices[t]).map((t) => (
          <div key={t}>
            <CoinLogo symbol={t} size={24} decorative />
            <span className="muted small">{t}</span>
            <strong>{usd(s.prices?.prices[t])}</strong>
          </div>
        ))}
      </div>
      {holds.length > 0 && (
        <p className="muted">
          The swap pools hold {holds.join("; ")} right now. Prices come from the Chainlink feed.
        </p>
      )}
    </article>
  );
}

/* ------------------------------------------------------------------ */
/* What went over the wire                                             */
/* ------------------------------------------------------------------ */

function Exchange({ stage, page, choice, paid, url }: { stage: Stage; page: PagePrice | null; choice: PagePrice["choices"][number] | null; paid: PaidPage | null; url: string }) {
  let path = url;
  try {
    path = new URL(url).pathname;
  } catch {
    /* shown as is */
  }
  const signed = stage === "opening" || !!paid;
  const steps = [
    { done: !!page, title: "The page answers with a price", code: `GET ${path}\n402 Payment Required\nPAYMENT-REQUIRED: ${choice ? `${fromStroops(choice.requirement.amount)} ${choice.token}` : "…"}` },
    {
      done: signed,
      title: "Your vault signs that one payment",
      code: `transfer(vault, page, ${choice ? choice.requirement.amount : "…"})\nML-DSA-65, valid about ${choice?.requirement.maxTimeoutSeconds ?? 60} seconds`,
    },
    {
      done: !!paid,
      title: "Stellar checks it and the page opens",
      code: `GET ${path}\nPAYMENT-SIGNATURE: …\n${paid ? `200 OK · tx ${paid.settlement?.transaction.slice(0, 10) ?? ""}…` : "200 OK"}`,
    },
  ];
  return (
    <ol className="webpay-steps" aria-label="What happens">
      {steps.map((s, i) => (
        <li key={s.title} className={s.done ? "done" : ""}>
          <span className="webpay-step-n">{s.done ? <Icon name="check" size={14} /> : i + 1}</span>
          <strong>{s.title}</strong>
          <pre>{s.code}</pre>
        </li>
      ))}
    </ol>
  );
}

/** Any other x402 page that takes Stellar testnet coins. */
function OtherPage({ current, disabled, onOpen }: { current: string; disabled: boolean; onOpen: (url: string) => void }) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="webpay-other"
      onSubmit={(e) => {
        e.preventDefault();
        try {
          const url = parsePageUrl(value);
          setError(null);
          onOpen(url);
        } catch (err) {
          setError(errorMessage(err));
        }
      }}
    >
      <Field label="Have another x402 link?" error={error}>
        <div className="input-with-btn">
          <input type="text" inputMode="url" value={value} onChange={(e) => setValue(e.target.value)} placeholder="https://" autoComplete="off" />
          <button type="submit" className="chip-btn" disabled={disabled || !value.trim()}>
            Ask its price
          </button>
        </div>
      </Field>
      {current !== DEMO_PAGE && (
        <button type="button" className="text-btn left-only" onClick={() => onOpen(DEMO_PAGE)}>
          Back to the example page
        </button>
      )}
    </form>
  );
}
