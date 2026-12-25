import { useEffect, useRef, useState, type ReactNode } from "react";
import { useApp } from "../state";
import { Button, ExplorerLink, Icon, Page, type IconName } from "../components/ui";
import { HexField } from "../components/HexField";
import { loadRecovery } from "../lib/storage";
import { ClaudeChat } from "./Claude";

function Choice({
  icon,
  title,
  text,
  onClick,
  primary,
  index,
}: {
  icon: IconName;
  title: string;
  text: string;
  onClick: () => void;
  primary?: boolean;
  index: number;
}) {
  return (
    <button
      type="button"
      className={`choice${primary ? " choice-primary" : ""}`}
      onClick={onClick}
      style={{ animationDelay: `${320 + index * 70}ms` }}
    >
      <span className="choice-icon">
        <Icon name={icon} size={20} />
      </span>
      <span className="choice-body">
        <strong>{title}</strong>
        <span>{text}</span>
      </span>
      <Icon name="back" size={16} />
    </button>
  );
}

const HEADLINE = "A vault that a quantum computer cannot open.";

export function Welcome() {
  const { go } = useApp();
  const recovering = loadRecovery();
  // Each choice rises in a moment after the one above it.
  let n = 0;
  return (
    <>
      <HexField className="welcome-bg" />
      <Page wide className="welcome">
        <div className="welcome-hero">
          <span className="eyebrow">
            <Icon name="shield" size={14} /> Quantum-safe wallet for Stellar
          </span>
          <h1 aria-label={HEADLINE}>
            {HEADLINE.split(" ").map((word, i) => (
              <span key={i} className="word" style={{ animationDelay: `${80 + i * 55}ms` }} aria-hidden="true">
                {word}{" "}
              </span>
            ))}
          </h1>
          <p className="lead">
            Your funds stay safe even against the computers of the future. Your keys never leave this
            browser, and network fees are on us.
          </p>
          <ul className="pillars">
            <li>
              <Icon name="key" size={16} />
              <span>Keys stay on your device</span>
            </li>
            <li>
              <Icon name="wallet" size={16} />
              <span>No network fees</span>
            </li>
            <li>
              <Icon name="spark" size={16} />
              <span>Works with Claude</span>
            </li>
          </ul>
          <a className="scroll-cue" href="#inside" onClick={(e) => {
            e.preventDefault();
            document.getElementById("inside")?.scrollIntoView({ behavior: "smooth", block: "start" });
          }}>
            <Icon name="chevron" size={16} /> What's inside
          </a>
        </div>

        <TiltCard>
          <div className="choices">
            {recovering && (
              <Choice
                index={n++}
                primary
                icon="users"
                title="Continue your recovery"
                text="See whether your trusted people have approved, and finish."
                onClick={() => go("recover")}
              />
            )}
            <Choice
              index={n++}
              primary={!recovering}
              icon="key"
              title="Quick start with a passkey"
              text="Your fingerprint or face protects it. Nothing to write down."
              onClick={() => go("quick")}
            />
            <Choice
              index={n++}
              icon="shield"
              title="Create a vault"
              text="A new wallet with a 24-word recovery phrase."
              onClick={() => go("create")}
            />
            <Choice
              index={n++}
              icon="key"
              title="Restore your vault"
              text="With your recovery phrase, or your passkey if you backed it up."
              onClick={() => go("restore")}
            />
            {!recovering && (
              <Choice
                index={n++}
                icon="users"
                title="Phrase lost or stolen?"
                text="Move your vault to a new phrase with help from your trusted people."
                onClick={() => go("recover")}
              />
            )}
            <Choice
              index={n++}
              icon="move"
              title="Move a Stellar account"
              text="Bring a regular wallet's funds here in one step."
              onClick={() => go("migrate")}
            />
            <Choice
              index={n++}
              icon="globe"
              title="Pay for a web page with x402"
              text="Try it on a real page, with free test coins."
              onClick={() => go("x402")}
            />
            <Choice
              index={n++}
              icon="check"
              title="Verify a signed file"
              text="See who signed a file and when. No wallet needed."
              onClick={() => go("verify")}
            />
            <Choice
              index={n++}
              icon="spark"
              title="New here? See how it works"
              text="A one-minute tour in plain words."
              onClick={() => go("how")}
            />
          </div>
        </TiltCard>
      </Page>
      <Inside />
    </>
  );
}

/* ------------------------------------------------------------------ */
/* Motion helpers                                                      */
/* ------------------------------------------------------------------ */

const prefersReducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

/** The choices card leans a little toward the pointer, on devices that have one. */
function TiltCard({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || prefersReducedMotion() || !window.matchMedia?.("(hover: hover) and (pointer: fine)").matches) return;
    let frame = 0;
    const move = (e: PointerEvent) => {
      const r = el.getBoundingClientRect();
      const x = (e.clientX - r.left) / r.width - 0.5;
      const y = (e.clientY - r.top) / r.height - 0.5;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        el.style.setProperty("--tilt-x", `${(-y * 5).toFixed(2)}deg`);
        el.style.setProperty("--tilt-y", `${(x * 6).toFixed(2)}deg`);
        el.style.setProperty("--glow-x", `${((x + 0.5) * 100).toFixed(1)}%`);
        el.style.setProperty("--glow-y", `${((y + 0.5) * 100).toFixed(1)}%`);
      });
    };
    const leave = () => {
      cancelAnimationFrame(frame);
      el.style.setProperty("--tilt-x", "0deg");
      el.style.setProperty("--tilt-y", "0deg");
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerleave", leave);
    return () => {
      cancelAnimationFrame(frame);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerleave", leave);
    };
  }, []);
  return (
    <div ref={ref} className="welcome-card tilt">
      {children}
    </div>
  );
}

/** Counts up to `to` once it scrolls into view. */
function CountUp({ to, suffix = "", format = (n: number) => n.toLocaleString("en-US") }: { to: number; suffix?: string; format?: (n: number) => string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [value, setValue] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (prefersReducedMotion() || typeof IntersectionObserver === "undefined") {
      setValue(to);
      return;
    }
    let frame = 0;
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        io.disconnect();
        const start = performance.now();
        const tick = (now: number) => {
          const p = Math.min(1, (now - start) / 1400);
          setValue(Math.round(to * (1 - Math.pow(1 - p, 3))));
          if (p < 1) frame = requestAnimationFrame(tick);
        };
        frame = requestAnimationFrame(tick);
      },
      { threshold: 0.6 },
    );
    io.observe(el);
    return () => {
      io.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [to]);
  return (
    <span ref={ref} className="stat-value">
      {format(value)}
      {suffix}
    </span>
  );
}

/** A soft light that follows the pointer across the feature grid. */
function useSpotlight<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || prefersReducedMotion()) return;
    const move = (e: PointerEvent) => {
      const r = el.getBoundingClientRect();
      el.style.setProperty("--spot-x", `${e.clientX - r.left}px`);
      el.style.setProperty("--spot-y", `${e.clientY - r.top}px`);
    };
    el.addEventListener("pointermove", move);
    return () => el.removeEventListener("pointermove", move);
  }, []);
  return ref;
}

const STATS: { to: number; suffix?: string; label: string }[] = [
  { to: 3309, label: "byte post-quantum signature on every action" },
  { to: 0, suffix: " XLM", label: "network fees for you, ever" },
  { to: 18, label: "things Claude can do for you" },
  { to: 5, label: "Soroban contracts holding the rules" },
];

/* ------------------------------------------------------------------ */
/* Below the fold: what a vault does, Claude, x402, theft, and trust   */
/* ------------------------------------------------------------------ */

/** Adds `in` to the element once it scrolls into view, for a soft rise. */
function useReveal<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (typeof IntersectionObserver === "undefined") {
      el.classList.add("in");
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) {
            e.target.classList.add("in");
            io.unobserve(e.target);
          }
        }
      },
      { rootMargin: "0px 0px -10% 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);
  return ref;
}

function Reveal({ as: Tag = "div", className = "", children, delay = 0 }: { as?: "div" | "section" | "li"; className?: string; children: ReactNode; delay?: number }) {
  const ref = useReveal<HTMLDivElement>();
  return (
    <Tag ref={ref as never} className={`reveal ${className}`} style={{ transitionDelay: `${delay}ms` }}>
      {children}
    </Tag>
  );
}

const FEATURES: { icon: IconName; title: string; text: string; tag?: string }[] = [
  { icon: "key", title: "Quick start with a passkey", text: "Your fingerprint or face opens the vault. The 24 words are sealed for you and kept on the vault itself." },
  { icon: "swap", title: "Swap at the market price", text: "XLM, USDC and EURC, any one for another, at Chainlink's price minus 0.3%. Your balance is valued at it too.", tag: "New" },
  { icon: "receive", title: "Earn from the pools", text: "Add your coins to one of three pools and collect the swap fees. Your share counts in your balance; take it out any time.", tag: "New" },
  { icon: "external", title: "Use it in other apps", text: "A Stellar app asks, Kikko shows what would leave your vault, and you approve it or refuse.", tag: "New" },
  { icon: "clock", title: "Payments and orders on time", text: "Sign once: rent goes out every month, or your XLM or EURC is sold when it reaches your price." },
  { icon: "link", title: "Get paid with a link", text: "Send a link or a QR code with the amount filled in. Save the people you pay by name." },
  { icon: "lock", title: "A daily limit that waits", text: "Choose how much can leave in a day. Anything bigger waits, for example 24 hours, and you can cancel it." },
  { icon: "users", title: "Team treasury", text: "A shared account where, say, any 2 of 3 people must approve. Each signs with their own Kikko key." },
  { icon: "spark", title: "Keys for apps and agents", text: "Hand a program its own key with a spending limit, an end date and a list of who it may pay." },
  { icon: "doc", title: "Signed records", text: "Sign a file from your vault. Anyone can check who signed it and when, without a wallet." },
  { icon: "move", title: "Move in with everything", text: "Bring a regular Stellar account in one step, or an earlier vault with its pool share and daily limit.", tag: "New" },
  { icon: "wallet", title: "Works even if we don't", text: "Kikko pays your fees. If it ever goes down, withdraw by paying the small fee yourself." },
];

/** What happens to a stolen key, in order. */
const STOLEN: [icon: IconName, title: string, text: string][] = [
  ["lock", "Your limit holds", "A thief with your key can take at most what you let out in a day. Raising that limit has to wait too."],
  ["users", "Your people lock the vault", "Two or more people you trust agree on a new key from their own vaults. From then on the old key can do nothing, not even stop them."],
  ["key", "You are back in", "After the waiting time your new key takes over. Same address, same funds, and every agent key is gone."],
];

/** What it takes to change the code vaults run on. */
const UPDATE_RULES: [value: string, label: string][] = [
  ["2 of 3", "post-quantum keys must agree on new vault code, and none of them is on a server."],
  ["24 hours", "of public notice on Stellar before it can be offered. Nobody can shorten it."],
  ["Your signature", "is still needed. A vault changes only when its owner signs for that exact version."],
];

function Inside() {
  const { go } = useApp();
  const spot = useSpotlight<HTMLUListElement>();
  return (
    <div className="landing" id="inside">
      <section className="landing-section" aria-labelledby="inside-title">
        <Reveal className="landing-head">
          <span className="landing-kicker">01 · The vault</span>
          <h2 id="inside-title">Everything a wallet does, without the key a quantum computer could break.</h2>
          <p className="muted">
            Your vault is a contract on Stellar that only obeys an ML-DSA-65 signature from your device. On top of that
            sits the rest of what money needs.
          </p>
        </Reveal>
        <ul className="landing-features" ref={spot}>
          {FEATURES.map((f, i) => (
            <Reveal as="li" key={f.title} className="landing-feature" delay={(i % 4) * 60}>
              <span className="landing-feature-icon">
                <Icon name={f.icon} size={18} />
              </span>
              <strong>
                {f.title}
                {f.tag && <span className="landing-tag">{f.tag}</span>}
              </strong>
              <p>{f.text}</p>
            </Reveal>
          ))}
        </ul>
      </section>

      <section className="landing-stats" aria-label="Kikko in numbers">
        {STATS.map((st, i) => (
          <Reveal key={st.label} className="stat" delay={i * 80}>
            <CountUp to={st.to} suffix={st.suffix} />
            <span className="stat-label">{st.label}</span>
          </Reveal>
        ))}
      </section>

      <section className="landing-claude" aria-labelledby="claude-title">
        <div className="landing-claude-inner">
          <Reveal className="stack">
            <span className="landing-kicker">02 · Ask Claude</span>
            <h2 id="claude-title">Talk to your vault. It still keeps the rules.</h2>
            <p>
              Paste one link into Claude, choose a daily limit in Kikko and press Allow. Then just ask: pay a friend,
              swap, set up a weekly payment, sell when the price is right, open a paid page. Your vault checks every request on Stellar,
              so Claude can never go past what you allowed.
            </p>
            <ul className="landing-claude-points">
              <li>
                <Icon name="check" size={15} /> claude.ai, Claude Desktop, mobile and Claude Code
              </li>
              <li>
                <Icon name="check" size={15} /> One link, nothing to install
              </li>
              <li>
                <Icon name="check" size={15} /> Your limit, your list of people, your end date
              </li>
              <li>
                <Icon name="check" size={15} /> Remove it with one click
              </li>
            </ul>
            <div className="row">
              <Button onClick={() => go("claude")}>
                <Icon name="link" size={16} /> Connect Claude
              </Button>
            </div>
          </Reveal>
          <Reveal delay={120}>
            <ClaudeChat />
          </Reveal>
        </div>
      </section>

      <section className="landing-section landing-split" aria-labelledby="x402-title">
        <Reveal className="stack">
          <span className="landing-kicker">03 · Pay the web</span>
          <h2 id="x402-title">The page asks. Your vault pays. It opens.</h2>
          <p className="muted">
            With x402 a web page can ask for a few cents instead of a card or an account. Your vault signs that exact
            price, once, and the signature lapses after about a minute. Claude can pay the same way, inside its limit.
          </p>
          <p className="muted">
            Other Stellar apps can ask your vault too. You read what would leave it before anything is signed, and a
            request to change the vault itself is never signed. It works with contracts we did not write too.{" "}
            <ExplorerLink href="https://stellar.expert/explorer/testnet/tx/1b840da6e52aa0c71ac8f58b4fd2547af19a83058022113ade75000ad86c79ec">See a swap on a public exchange</ExplorerLink>
          </p>
          <div className="row">
            <Button onClick={() => go("x402")}>
              <Icon name="globe" size={16} /> Try x402
            </Button>
            <Button variant="ghost" onClick={() => go("apps")}>
              Connect apps
            </Button>
          </div>
        </Reveal>
        <Reveal delay={120}>
          <ol className="exchange" aria-label="How a page is paid with x402">
            <li>
              <span>GET /report</span>
              <b className="exchange-ask">402 Payment Required</b>
            </li>
            <li>
              <span>transfer(vault, page, 0.01 USDC)</span>
              <b>ML-DSA-65</b>
            </li>
            <li>
              <span>Stellar runs the vault's check</span>
              <b>fee 0</b>
            </li>
            <li className="exchange-open">
              <span>GET /report</span>
              <b>200 OK</b>
            </li>
          </ol>
        </Reveal>
      </section>

      <section className="landing-section landing-follow" aria-labelledby="stolen-title">
        <Reveal className="landing-head">
          <span className="landing-kicker">04 · If a key is stolen</span>
          <h2 id="stolen-title">Someone has your key. They still don't get your vault.</h2>
          <p className="muted">
            In most wallets a leaked key is the end. Here the people you chose outrank it: turn on a daily limit, name
            two or more trusted people, and a stolen key becomes a bad day instead of a lost account.
          </p>
        </Reveal>
        <ol className="landing-steps">
          {STOLEN.map(([icon, title, text], i) => (
            <Reveal as="li" key={title} delay={i * 90}>
              <span className="landing-step-n">{i + 1}</span>
              <span className="landing-feature-icon">
                <Icon name={icon} size={18} />
              </span>
              <strong>{title}</strong>
              <p>{text}</p>
            </Reveal>
          ))}
        </ol>
      </section>

      <section className="landing-section landing-follow" aria-labelledby="safe-title">
        <Reveal className="landing-head">
          <span className="landing-kicker">05 · Why it is safe</span>
          <h2 id="safe-title">You sign. Stellar checks. We only pay the fee.</h2>
          <p className="muted">
            Every action is signed on your device with ML-DSA-65 (FIPS 204), and the key never leaves it. Your vault
            verifies that signature on chain, whoever sends it. Our service adds the network fee; it cannot change, fake
            or replay what you signed.
          </p>
        </Reveal>
        <dl className="landing-rules">
          {UPDATE_RULES.map(([value, label], i) => (
            <Reveal key={value} delay={i * 80}>
              <dt>{value}</dt>
              <dd>{label}</dd>
            </Reveal>
          ))}
        </dl>
        <Reveal className="landing-cta">
          <div>
            <strong>Try it on the Stellar test network.</strong>
            <span className="muted"> Free test coins, nothing to lose.</span>
          </div>
          <div className="row">
            <Button onClick={() => go("quick")}>
              <Icon name="key" size={16} /> Start with a passkey
            </Button>
            <Button variant="ghost" onClick={() => go("how")}>
              How it works
            </Button>
          </div>
        </Reveal>
      </section>
    </div>
  );
}
