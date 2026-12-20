import { useMemo, useState } from "react";
import { useApp } from "../state";
import { BackLink, Button, CopyButton, Icon, Page, type IconName } from "../components/ui";
import { RELAYER_URL } from "../lib/config";
import { openSettingsAt } from "./Settings";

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
  ["swap", "Swap XLM and USDC at the Chainlink market price"],
  ["deposit", "Add liquidity to the pool or take it out"],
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
  "Swap 50 XLM to USDC if the price is fair.",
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

/** A short made-up exchange, to show what using Kikko from Claude looks like. */
export function ClaudeChat() {
  return (
    <div className="claude-chat" aria-label="Example conversation with Claude">
      <div className="bubble bubble-user">Pay Mom 20 USDC and tell me what's left for today.</div>
      <div className="bubble bubble-claude">
        <span className="bubble-tool">
          <Icon name="shield" size={13} /> kikko_send · 20 USDC → Mom
        </span>
        Done. Mom got 20 USDC. Your agent key can spend 30 more USDC today.
      </div>
      <div className="bubble bubble-user">Sell 100 XLM if it reaches 0.15.</div>
      <div className="bubble bubble-claude">
        <span className="bubble-tool">
          <Icon name="clock" size={13} /> kikko_place_order · sell 100 XLM ≥ 0.15
        </span>
        Order placed for 7 days. It swaps on its own once the price is there.
      </div>
    </div>
  );
}

export function Claude() {
  const { go, session, info } = useApp();
  const agentsOn = info?.features?.agents === true;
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
              Ask in plain words: pay a friend, swap, set up a weekly payment. Claude uses an agent key you create,
              and your vault itself refuses anything outside its limits.
            </p>
          </div>
          <ClaudeChat />
        </div>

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
            <p className="muted small">The vault contract checks every request on Stellar, so this holds even if the key leaks.</p>
          </section>
        </div>

        <section className="panel stack">
          <h2>Set it up in four steps</h2>
          <div className="claude-setup-steps">
            <div className="claude-step">
              <span className="claude-step-n">1</span>
              <div className="stack-sm">
                <strong>Create an agent key</strong>
                <p className="muted small">
                  Choose how much Claude may spend per day or week, for how long, and optionally who it may pay.
                  Copy the key it shows you; it is shown only once.
                </p>
                <div className="row">
                  {session && agentsOn ? (
                    <Button
                      onClick={() => {
                        openSettingsAt("agents");
                        go("settings");
                      }}
                    >
                      <Icon name="key" size={16} /> Create an agent key
                    </Button>
                  ) : (
                    <Button variant="ghost" onClick={() => go("home")}>
                      {session ? "Agent keys are off on this service" : "Open or create your vault first"}
                    </Button>
                  )}
                </div>
              </div>
            </div>
          </div>
          <ClaudeSetup />
        </section>
      </div>
    </Page>
  );
}
