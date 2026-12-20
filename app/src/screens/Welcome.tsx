import { useEffect, useRef, useState, type ReactNode } from "react";
import { TOKEN_SYMBOLS, type TokenSymbol } from "@kikko/sdk";
import { useApp } from "../state";
import { relayer } from "../lib/config";
import { Button, Icon, Page, type IconName } from "../components/ui";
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
          <PriceTicker />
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
                title="Lost your phrase?"
                text="Get your vault back with help from your trusted people."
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

/** Live Chainlink prices, read through the Kikko service, refreshed every minute. */
function PriceTicker() {
  const { info } = useApp();
  const [prices, setPrices] = useState<Partial<Record<TokenSymbol, string>> | null>(null);
  const [flash, setFlash] = useState(0);
  useEffect(() => {
    if (!info?.features?.swap) return;
    let alive = true;
    const load = () =>
      relayer
        .prices()
        .then((p) => {
          if (!alive) return;
          setPrices(p.prices);
          setFlash((f) => f + 1);
        })
        .catch(() => undefined);
    void load();
    const id = window.setInterval(load, 60_000);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, [info?.features?.swap]);
  if (!prices) return null;
  const items = TOKEN_SYMBOLS.filter((t) => prices[t]).map((t) => [t, Number(BigInt(prices[t]!) / 10n ** 12n) / 1e6] as const);
  if (items.length === 0) return null;
  return (
    <div className="ticker" aria-label="Live prices from Chainlink">
      <span className="ticker-live">
        <span className="ticker-dot" aria-hidden="true" /> Live
      </span>
      {items.map(([t, v]) => (
        <span key={`${t}-${flash}`} className="ticker-item">
          <b>{t}</b> ${v.toFixed(v < 1 ? 4 : 4)}
        </span>
      ))}
      <span className="ticker-src">Chainlink</span>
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
  { to: 16, label: "things Claude can do for you" },
  { to: 5, label: "Soroban contracts holding the rules" },
];

/* ------------------------------------------------------------------ */
/* Below the fold: what a vault does, Claude, and why it is safe       */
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
  { icon: "key", title: "Quick start with a passkey", text: "Your fingerprint or face opens the vault. The words are sealed for you and stored on your vault.", tag: "New" },
  { icon: "swap", title: "Swap at the market price", text: "XLM and USDC at Chainlink's price, minus 0.3%. Balances, EURC included, are valued at it too." },
  { icon: "clock", title: "Repeating payments", text: "Rent, allowance, a subscription: sign once and it pays on schedule, within your daily limit.", tag: "New" },
  { icon: "refresh", title: "Price orders", text: "Sell XLM when it reaches your price. The funds stay in your vault until it does.", tag: "New" },
  { icon: "book", title: "Address book", text: "Save people by name and pick them when you send. Kept only in your browser.", tag: "New" },
  { icon: "lock", title: "Waiting period", text: "Choose how much can leave in a day. Anything bigger waits, and you can cancel it." },
  { icon: "users", title: "Trusted people and teams", text: "Friends can hand your vault to a new key if you lose it. Teams share an N-of-M treasury." },
  { icon: "wallet", title: "Works even if we don't", text: "Kikko pays your fees. If it ever goes down, withdraw by paying the fee yourself.", tag: "New" },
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
              swap, set up a weekly payment, sell when the price is right. Your vault checks every request on Stellar,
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

      <section className="landing-section" aria-labelledby="safe-title">
        <Reveal className="landing-head">
          <span className="landing-kicker">03 · Why it is safe</span>
          <h2 id="safe-title">You sign. Stellar checks. We only pay the fee.</h2>
        </Reveal>
        <ol className="landing-steps">
          {[
            ["key", "Your browser signs", "Every action is signed with ML-DSA-65 (FIPS 204) on your device. The key never leaves it."],
            ["shield", "Your vault verifies", "Stellar runs the vault's own check on chain. No signature, no movement, whoever asks."],
            ["spark", "Kikko pays the fee", "Our service adds the network fee and sends it. It cannot change, fake or replay what you signed."],
          ].map(([icon, title, text], i) => (
            <Reveal as="li" key={title} delay={i * 90}>
              <span className="landing-step-n">{i + 1}</span>
              <span className="landing-feature-icon">
                <Icon name={icon as IconName} size={18} />
              </span>
              <strong>{title}</strong>
              <p>{text}</p>
            </Reveal>
          ))}
        </ol>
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
