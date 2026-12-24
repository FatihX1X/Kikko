import { useEffect, useMemo, useRef, useState } from "react";
import type React from "react";
import { useApp } from "../state";
import { BackLink, Button, CopyButton, Icon, Page, type IconName } from "../components/ui";
import { RELAYER_URL } from "../lib/config";

const REPO = "https://github.com/FatihX1X/Kikko";
const DEFAULT_RELAYER = "https://kikko-relayer.vercel.app";

const isWindows = typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);
const defaultFolder = isWindows ? "C:\\Users\\you\\Kikko" : "~/Kikko";

/** The launcher inside a Kikko folder, written the way the user's system does. */
function launcherPath(folder: string): string {
  const f = folder.trim().replace(/[\\/]+$/, "") || defaultFolder;
  const sep = f.includes("\\") ? "\\" : "/";
  return `${f}${sep}mcp${sep}kikko-mcp.mjs`;
}

/** Quotes a path for a shell command when it holds spaces. */
const shellQuote = (p: string) => (/\s/.test(p) ? `"${p}"` : p);

export function claudeCodeCommand(key: string, folder: string): string {
  const env = [`KIKKO_AGENT_KEY=${key}`];
  if (RELAYER_URL !== DEFAULT_RELAYER) env.push(`KIKKO_RELAYER_URL=${RELAYER_URL}`);
  return `claude mcp add kikko --scope user ${env.map((e) => `--env ${e}`).join(" ")} -- node ${shellQuote(launcherPath(folder))}`;
}

export function claudeDesktopConfig(key: string, folder: string): string {
  const env: Record<string, string> = { KIKKO_AGENT_KEY: key };
  if (RELAYER_URL !== DEFAULT_RELAYER) env.KIKKO_RELAYER_URL = RELAYER_URL;
  return JSON.stringify({ mcpServers: { kikko: { command: "node", args: [launcherPath(folder)], env } } }, null, 2);
}

const CAN: [IconName, string][] = [
  ["eye", "Check balances, prices and what your vault is worth"],
  ["send", "Pay an address or a saved contact"],
  ["swap", "Swap XLM, USDC and EURC at the Chainlink market price"],
  ["deposit", "Add liquidity to the pools or take it out"],
  ["clock", "Set up repeating payments and price orders, and stop its own"],
  ["link", "Make a payment link others can pay you with"],
];

const CANNOT = [
  "Spend more than the limit you set, or after the key expires",
  "Pay anyone outside the recipient list you gave it",
  "Change your key, trusted people, waiting period or agent keys",
  "Stop or change plans you set up yourself",
];

const PROMPTS = [
  "How much is my Kikko vault worth right now?",
  "Pay Mom 20 USDC for groceries.",
  "Swap 50 XLM to EURC if the price is fair.",
  "Send Ali 10 USDC every week, four times.",
  "Sell 100 XLM when one XLM is worth 0.15 USDC.",
  "What went out of my vault this week?",
];

/** Steps 2–4 of the setup: the commands, filled in with the key and folder. */
export function ClaudeSetup({ agentKey }: { agentKey?: string }) {
  const [tab, setTab] = useState<"code" | "desktop">("code");
  const [folder, setFolder] = useState(defaultFolder);
  const [pasted, setPasted] = useState("");
  const key = (agentKey ?? pasted).trim() || "PASTE_YOUR_AGENT_KEY";
  const code = useMemo(() => claudeCodeCommand(key, folder), [key, folder]);
  const desktop = useMemo(() => claudeDesktopConfig(key, folder), [key, folder]);
  const clone = `git clone ${REPO}.git\ncd Kikko\nnpm install`;

  return (
    <div className="claude-setup-steps">
      <div className="claude-step">
        <span className="claude-step-n">2</span>
        <div className="stack-sm">
          <strong>Get the Kikko MCP server</strong>
          <p className="muted small">
            It runs on your computer and needs <a href="https://nodejs.org" target="_blank" rel="noreferrer">Node.js 22</a> or newer. Your agent key stays there:
            it signs on your machine and is never sent to Kikko.
          </p>
          <pre className="tech">{clone}</pre>
          <div className="row">
            <CopyButton text={clone} label="Copy commands" />
          </div>
          <label className="claude-field">
            <span>Where did you put the Kikko folder?</span>
            <input value={folder} onChange={(e) => setFolder(e.target.value)} spellCheck={false} autoComplete="off" />
          </label>
          {agentKey === undefined && (
            <label className="claude-field">
              <span>Your agent key (optional: fills it in below, and stays on this page)</span>
              <input
                type="password"
                value={pasted}
                onChange={(e) => setPasted(e.target.value)}
                placeholder="kikko-agent-1:…"
                spellCheck={false}
                autoComplete="off"
              />
            </label>
          )}
        </div>
      </div>

      <div className="claude-step">
        <span className="claude-step-n">3</span>
        <div className="stack-sm">
          <strong>Connect it to Claude</strong>
          <div className="segmented" role="radiogroup" aria-label="Which Claude">
            <button type="button" role="radio" aria-checked={tab === "code"} className={tab === "code" ? "on" : ""} onClick={() => setTab("code")}>
              Claude Code
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={tab === "desktop"}
              className={tab === "desktop" ? "on" : ""}
              onClick={() => setTab("desktop")}
            >
              Claude Desktop
            </button>
          </div>
          {tab === "code" ? (
            <>
              <p className="muted small">Run this once in a terminal. Then start Claude Code anywhere.</p>
              <pre className="tech claude-cmd">{code}</pre>
              <div className="row">
                <CopyButton text={code} label="Copy command" />
              </div>
            </>
          ) : (
            <>
              <p className="muted small">
                In Claude Desktop open <b>Settings → Developer → Edit Config</b>
                {isWindows ? (
                  <> (the file is <code>%APPDATA%\Claude\claude_desktop_config.json</code>)</>
                ) : (
                  <> (on a Mac the file is <code>~/Library/Application Support/Claude/claude_desktop_config.json</code>)</>
                )}
                , put this in it, save, and restart Claude. If the file already has servers, add <code>kikko</code> next to them.
              </p>
              {folder.trim().startsWith("~") && (
                <p className="error-text small">Claude Desktop does not understand “~”: write the folder's full path above.</p>
              )}
              <pre className="tech claude-cmd">{desktop}</pre>
              <div className="row">
                <CopyButton text={desktop} label="Copy config" />
              </div>
            </>
          )}
        </div>
      </div>

      <div className="claude-step">
        <span className="claude-step-n">4</span>
        <div className="stack-sm">
          <strong>Ask Claude</strong>
          <ul className="claude-prompts">
            {PROMPTS.map((p) => (
              <li key={p}>“{p}”</li>
            ))}
          </ul>
          <p className="muted small">Claude asks before it moves money. You can remove the key in Settings at any time.</p>
        </div>
      </div>
    </div>
  );
}

const CHAT: { who: "user" | "claude"; text: string; tool?: [IconName, string] }[] = [
  { who: "user", text: "Pay Mom 20 USDC and tell me what's left for today." },
  { who: "claude", tool: ["shield", "kikko_send · 20 USDC → Mom"], text: "Done. Mom got 20 USDC. You can spend 30 more USDC today." },
  { who: "user", text: "Sell 100 XLM if it reaches 0.15." },
  { who: "claude", tool: ["clock", "kikko_place_order · 100 XLM ≥ 0.15"], text: "Order placed for 7 days. It swaps on its own once the price is there." },
];

const reducedMotion = () =>
  typeof window !== "undefined" && (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false);

/**
 * A short made-up exchange, to show what using Kikko from Claude looks like.
 * It plays once when it scrolls into view: each answer "thinks", runs its tool, then speaks.
 */
export function ClaudeChat() {
  const ref = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(() => (reducedMotion() ? CHAT.length : 0));
  const [typing, setTyping] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el || shown >= CHAT.length) return;
    let timers: number[] = [];
    const play = () => {
      let t = 200;
      CHAT.forEach((m, i) => {
        if (m.who === "claude") {
          timers.push(window.setTimeout(() => setTyping(true), t));
          t += 1100;
        }
        timers.push(
          window.setTimeout(() => {
            setTyping(false);
            setShown(i + 1);
          }, t),
        );
        t += m.who === "user" ? 700 : 900;
      });
    };
    if (typeof IntersectionObserver === "undefined") {
      setShown(CHAT.length);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          io.disconnect();
          play();
        }
      },
      { threshold: 0.35 },
    );
    io.observe(el);
    return () => {
      io.disconnect();
      timers.forEach(clearTimeout);
      timers = [];
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div ref={ref} className="claude-chat" aria-label="Example conversation with Claude">
      <div className="claude-chat-bar" aria-hidden="true">
        <span />
        <span />
        <span />
        <small>Claude · Kikko connected</small>
      </div>
      {/* Screen readers get the whole exchange at once. */}
      <div className="sr-only">
        {CHAT.map((m) => `${m.who === "user" ? "You" : "Claude"}: ${m.text}`).join(" ")}
      </div>
      <div className="claude-chat-body" aria-hidden="true">
        {CHAT.slice(0, shown).map((m, i) =>
          m.who === "user" ? (
            <div key={i} className="bubble bubble-user">
              {m.text}
            </div>
          ) : (
            <div key={i} className="bubble bubble-claude">
              {m.tool && (
                <span className="bubble-tool">
                  <Icon name={m.tool[0]} size={13} /> {m.tool[1]}
                  <Icon name="check" size={12} />
                </span>
              )}
              {m.text}
            </div>
          ),
        )}
        {typing && (
          <div className="bubble bubble-claude bubble-typing">
            <span />
            <span />
            <span />
          </div>
        )}
      </div>
    </div>
  );
}

/** The one link Claude needs: the relayer's MCP endpoint. */
export const CONNECTOR_URL = `${RELAYER_URL.replace(/\/+$/, "")}/mcp`;

const CONNECT_STEPS: { icon: IconName; text: React.ReactNode }[] = [
  {
    icon: "settings",
    text: (
      <>
        In Claude open <b>Settings</b>, then <b>Connectors</b>, then <b>Add custom connector</b>.
      </>
    ),
  },
  {
    icon: "link",
    text: (
      <>
        Name it <b>Kikko</b> and paste the link below. Leave the OAuth fields empty.
      </>
    ),
  },
  {
    icon: "shield",
    text: (
      <>
        Press <b>Connect</b>. Kikko opens: unlock your vault, choose how much Claude may spend and press <b>Allow</b>.
      </>
    ),
  },
  {
    icon: "spark",
    text: (
      <>
        Ask: “How much is my vault worth?” or “Pay Mom 20 USDC”. Keep Kikko's payment tools on <b>Needs approval</b>.
      </>
    ),
  },
];

const PROMISES: { icon: IconName; title: string; text: string }[] = [
  { icon: "eye", title: "Reads run freely", text: "Balances, prices, history and plans need no approval." },
  { icon: "check", title: "Payments ask you first", text: "Claude asks before it sends, swaps or sets up a plan." },
  { icon: "lock", title: "Your vault keeps the limits", text: "Stellar refuses anything past what you allowed." },
];

/** The main way in: paste one link into Claude. */
function ConnectorCard() {
  const [tab, setTab] = useState<"app" | "code">("app");
  const codeCmd = `claude mcp add --transport http kikko ${CONNECTOR_URL}`;
  return (
    <section className="panel connector" aria-labelledby="connector-title">
      <div className="connector-head">
        <span className="connector-plug" aria-hidden="true">
          <Icon name="link" size={26} />
        </span>
        <div>
          <h2 id="connector-title">Connect with one link</h2>
          <p className="muted small">claude.ai, Claude Desktop and the Claude mobile app. Nothing to install.</p>
        </div>
      </div>

      <div className="connector-url">
        <code>{CONNECTOR_URL}</code>
        <CopyButton text={CONNECTOR_URL} label="Copy link" />
      </div>

      <div className="segmented connector-tabs" role="radiogroup" aria-label="Which Claude">
        <button type="button" role="radio" aria-checked={tab === "app"} className={tab === "app" ? "on" : ""} onClick={() => setTab("app")}>
          Claude app or website
        </button>
        <button type="button" role="radio" aria-checked={tab === "code"} className={tab === "code" ? "on" : ""} onClick={() => setTab("code")}>
          Claude Code
        </button>
      </div>

      {tab === "app" ? (
        <ol className="connector-steps">
          {CONNECT_STEPS.map((s, i) => (
            <li key={i} style={{ animationDelay: `${i * 80}ms` }}>
              <span className="connector-step-icon">
                <Icon name={s.icon} size={18} />
              </span>
              <span>{s.text}</span>
            </li>
          ))}
        </ol>
      ) : (
        <div className="stack-sm connector-code">
          <p className="muted small">Run this once, then type <code>/mcp</code> in Claude Code and choose Kikko to sign in.</p>
          <pre className="tech claude-cmd">{codeCmd}</pre>
          <div className="row">
            <CopyButton text={codeCmd} label="Copy command" />
          </div>
        </div>
      )}

      <div className="connector-promises">
        {PROMISES.map((p) => (
          <div key={p.title}>
            <Icon name={p.icon} size={16} />
            <span>
              <strong>{p.title}</strong>
              <small>{p.text}</small>
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}

export function Claude() {
  const { go } = useApp();
  return (
    <Page wide>
      <div className="claude-page">
        <BackLink onClick={() => go("home")} />
        <div className="claude-hero">
          <div className="stack">
            <span className="eyebrow">
              <Icon name="spark" size={14} /> Kikko for Claude
            </span>
            <h1>Let Claude run your vault, inside limits you set.</h1>
            <p className="lead">
              Ask in plain words: pay a friend, swap, set up a weekly payment. Claude gets its own key with the limits you
              choose, and your vault itself refuses anything outside them.
            </p>
          </div>
          <ClaudeChat />
        </div>

        <ConnectorCard />

        <div className="claude-grid">
          <section className="panel stack">
            <h3 className="hiw-h-icon">
              <Icon name="check" size={18} /> Claude can
            </h3>
            <ul className="checks">
              {CAN.map(([icon, t]) => (
                <li key={t}>
                  <Icon name={icon} size={16} /> {t}
                </li>
              ))}
            </ul>
          </section>
          <section className="panel stack">
            <h3 className="hiw-h-icon">
              <Icon name="lock" size={18} /> Claude cannot
            </h3>
            <ul className="checks checks-no">
              {CANNOT.map((t) => (
                <li key={t}>
                  <Icon name="x" size={16} /> {t}
                </li>
              ))}
            </ul>
            <p className="muted small">
              Kikko keeps Claude's key sealed inside the sign-in Claude holds; it is never stored on our side. To disconnect,
              remove the key in Settings → Agent keys.
            </p>
          </section>
        </div>

        <details className="panel claude-advanced">
          <summary>
            <span>
              <strong>Advanced: run the Kikko MCP server on your own computer</strong>
              <small className="muted">The agent key then never leaves your machine. Needs Node.js and a terminal.</small>
            </span>
            <Icon name="chevron" size={18} />
          </summary>
          <div className="stack">
            <div className="claude-step">
              <span className="claude-step-n">1</span>
              <div className="stack-sm">
                <strong>Create an agent key</strong>
                <p className="muted small">In Settings → Agent keys. Copy the key it shows you; it is shown only once.</p>
              </div>
            </div>
            <ClaudeSetup />
          </div>
        </details>
      </div>
    </Page>
  );
}
