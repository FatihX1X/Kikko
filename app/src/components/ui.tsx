import { useEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { copyText, shortAddress } from "../lib/format";

/* ------------------------------------------------------------------ */
/* Icons                                                               */
/* ------------------------------------------------------------------ */

const ICONS = {
  shield: "M12 3l7.5 3v5.4c0 4.5-3.1 8.4-7.5 9.6-4.4-1.2-7.5-5.1-7.5-9.6V6L12 3zm-3 9l2.2 2.2L15.5 10",
  check: "M5 12.5l4.5 4.5L19 7.5",
  copy: "M9 9h10v11H9zM5 15V4h10",
  send: "M4 12l16-8-6 16-2.5-6.5L4 12zm7.5 1.5L20 4",
  receive: "M12 4v12m0 0l-5-5m5 5l5-5M5 20h14",
  deposit: "M12 20V8m0 0l-5 5m5-5l5 5M5 4h14",
  move: "M4 8h13m0 0l-4-4m4 4l-4 4M20 16H7m0 0l4-4m-4 4l4 4",
  settings:
    "M18.52 9.45L21.06 10.38L21.06 13.62L18.52 14.55L18.41 14.81L19.55 17.26L17.26 19.55L14.81 18.41L14.55 18.52L13.62 21.06L10.38 21.06L9.45 18.52L9.19 18.41L6.74 19.55L4.45 17.26L5.59 14.81L5.48 14.55L2.94 13.62L2.94 10.38L5.48 9.45L5.59 9.19L4.45 6.74L6.74 4.45L9.19 5.59L9.45 5.48L10.38 2.94L13.62 2.94L14.55 5.48L14.81 5.59L17.26 4.45L19.55 6.74L18.41 9.19ZM12 15a3 3 0 100-6 3 3 0 000 6z",
  lock: "M7 11V8a5 5 0 0110 0v3M6 11h12v9H6z",
  external: "M14 4h6v6m0-6L10 14M18 14v6H4V6h6",
  back: "M15 5l-7 7 7 7",
  warn: "M12 4l9 16H3L12 4zm0 6v4m0 3v.01",
  x: "M6 6l12 12M18 6L6 18",
  eye: "M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12zm10 3a3 3 0 100-6 3 3 0 000 6z",
  key: "M14 10a4 4 0 11-2-3.5M12 10l9 0m-3 0v3m-3-3v2",
  refresh: "M20 6v5h-5M4 18v-5h5M18.5 10A7 7 0 006 7.5M5.5 14A7 7 0 0018 16.5",
  swap: "M7 4v16m0 0l-3.5-3.5M7 20l3.5-3.5M17 20V4m0 0l-3.5 3.5M17 4l3.5 3.5",
  link: "M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1-1",
  wallet: "M4 7h15a1 1 0 011 1v11H5a1 1 0 01-1-1V7zm0 0V6a2 2 0 012-2h11M16 13.5h.01",
  doc: "M7 3h7l4 4v14H7zM14 3v4h4M10 12h5M10 16h5",
  users:
    "M9 11a3 3 0 100-6 3 3 0 000 6zM4 19a5 5 0 0110 0M17 11a2.5 2.5 0 100-5M16 14.2A4.5 4.5 0 0120.5 18.5",
  spark: "M12 3v4m0 10v4M3 12h4m10 0h4M6 6l2.5 2.5m7 7L18 18M18 6l-2.5 2.5m-7 7L6 18",
  chevron: "M6 9l6 6 6-6",
  book: "M5 4h11a2 2 0 012 2v14H7a2 2 0 01-2-2V4zm0 14a2 2 0 012-2h11M9 8h5",
  clock: "M12 21a9 9 0 100-18 9 9 0 000 18zm0-13v4.5l3 2",
  globe: "M12 21a9 9 0 100-18 9 9 0 000 18zM3 12h18M12 3c2.5 2.6 3.7 5.6 3.7 9s-1.2 6.4-3.7 9c-2.5-2.6-3.7-5.6-3.7-9S9.5 5.6 12 3z",
} as const;

export type IconName = keyof typeof ICONS;

export function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  return (
    <svg
      className="icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={ICONS[name]} />
    </svg>
  );
}

/* ------------------------------------------------------------------ */
/* Brand                                                               */
/* ------------------------------------------------------------------ */

export function LogoMark({ size = 30 }: { size?: number }) {
  return (
    // A turtle shell seen from above: a hexagon in the middle, plates around it.
    <svg width={size} height={size} viewBox="4 3 56 58" aria-hidden="true">
      <defs>
        <clipPath id="kikko-shell">
          <ellipse cx="32" cy="32" rx="25" ry="27.5" />
        </clipPath>
      </defs>
      <ellipse cx="32" cy="32" rx="25" ry="27.5" fill="#14492f" />
      <g clipPath="url(#kikko-shell)" style={{ stroke: "var(--paper)" }} fill="none" strokeLinejoin="round">
        <ellipse cx="32" cy="32" rx="18.5" ry="20.5" fill="#1a6340" strokeWidth="2.4" />
        <path
          d="M36.66 12.68L38.73 4.47M44.73 17.86L50.38 11.85M49.39 26.82L57.11 24.62M49.39 37.18L57.11 39.38M44.73 46.14L50.38 52.15M36.66 51.32L38.73 59.53M27.34 51.32L25.27 59.53M19.27 46.14L13.62 52.15M14.61 37.18L6.89 39.38M14.61 26.82L6.89 24.62M19.27 17.86L13.62 11.85M27.34 12.68L25.27 4.47"
          strokeWidth="2.2"
        />
        <path
          d="M32 23.5L32 11.5M39.36 27.75L48.02 21.75M39.36 36.25L48.02 42.25M32 40.5L32 52.5M24.64 36.25L15.98 42.25M24.64 27.75L15.98 21.75"
          strokeWidth="2.4"
        />
        <path d="M32 23.5L39.36 27.75L39.36 36.25L32 40.5L24.64 36.25L24.64 27.75Z" fill="#24875a" strokeWidth="2.4" />
      </g>
    </svg>
  );
}

export function Wordmark() {
  return (
    <span className="wordmark">
      <LogoMark />
      <span className="wordmark-text">
        Kikko
      </span>
    </span>
  );
}

/* ------------------------------------------------------------------ */
/* Primitives                                                          */
/* ------------------------------------------------------------------ */

export function Spinner({ size = 18 }: { size?: number }) {
  return <span className="spinner" style={{ width: size, height: size }} role="status" aria-label="Loading" />;
}

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "primary" | "ghost" | "danger" | "quiet";
  busy?: boolean;
  block?: boolean;
}

export function Button({
  variant = "primary",
  busy,
  block,
  disabled,
  children,
  className = "",
  ...rest
}: ButtonProps) {
  return (
    <button
      {...rest}
      disabled={disabled || busy}
      className={`btn btn-${variant}${block ? " btn-block" : ""} ${className}`}
    >
      {busy && <Spinner size={16} />}
      {children}
    </button>
  );
}

export function Alert({
  kind = "info",
  title,
  children,
}: {
  kind?: "info" | "warn" | "error" | "success";
  title?: string;
  children: ReactNode;
}) {
  return (
    <div className={`alert alert-${kind}`} role={kind === "error" ? "alert" : undefined}>
      <Icon name={kind === "success" ? "check" : kind === "info" ? "shield" : "warn"} size={18} />
      <div>
        {title && <strong>{title}</strong>}
        <div>{children}</div>
      </div>
    </div>
  );
}

export function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: string;
  error?: string | null;
  children: ReactNode;
}) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {error ? <span className="field-error">{error}</span> : hint ? <span className="field-hint">{hint}</span> : null}
    </label>
  );
}

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <button
      type="button"
      className="chip-btn"
      onClick={async () => {
        if (await copyText(text)) {
          setDone(true);
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => setDone(false), 1600);
        }
      }}
    >
      <Icon name={done ? "check" : "copy"} size={14} />
      {done ? "Copied" : label}
    </button>
  );
}

export function AddressChip({ address, full }: { address: string; full?: boolean }) {
  return (
    <span className="address-chip">
      <code title={address}>{full ? address : shortAddress(address)}</code>
      <CopyButton text={address} />
    </span>
  );
}

export function ExplorerLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a className="link" href={href} target="_blank" rel="noreferrer noopener">
      {children}
      <Icon name="external" size={13} />
    </a>
  );
}

export function BackLink({ onClick, children = "Back" }: { onClick: () => void; children?: ReactNode }) {
  return (
    <button type="button" className="back-link" onClick={onClick}>
      <Icon name="back" size={16} />
      {children}
    </button>
  );
}

export function Stepper({ steps, current }: { steps: string[]; current: number }) {
  return (
    <ol className="stepper" aria-label="Progress">
      {steps.map((s, i) => (
        <li key={s} className={i < current ? "done" : i === current ? "active" : ""}>
          <span className="stepper-dot">{i < current ? <Icon name="check" size={12} /> : i + 1}</span>
          <span className="stepper-label">{s}</span>
        </li>
      ))}
    </ol>
  );
}

/** A thin bar: fills to `value` (0 to 1), or sweeps back and forth when the end is unknown. */
export function ProgressBar({ value, label }: { value?: number; label?: string }) {
  const known = typeof value === "number";
  const pct = known ? Math.max(0, Math.min(1, value)) * 100 : undefined;
  return (
    <div
      className={`progress${known ? "" : " progress-indeterminate"}`}
      role="progressbar"
      aria-label={label}
      aria-valuemin={known ? 0 : undefined}
      aria-valuemax={known ? 100 : undefined}
      aria-valuenow={known ? Math.round(pct!) : undefined}
    >
      <span className="progress-fill" style={known ? { width: `${pct}%` } : undefined} />
    </div>
  );
}

/** A grey placeholder that shimmers while the real value loads. */
export function Skeleton({ width = "100%", height = 14 }: { width?: number | string; height?: number | string }) {
  return <span className="skeleton" style={{ width, height }} aria-hidden="true" />;
}

export function BusyPanel({ title, detail }: { title: string; detail?: string }) {
  return (
    <div className="busy-panel" aria-live="polite">
      <span className="busy-mark">
        <Spinner size={34} />
      </span>
      <h3>{title}</h3>
      {detail && <p className="muted">{detail}</p>}
      <ProgressBar label={title} />
    </div>
  );
}

export function Page({
  children,
  wide,
  className = "",
}: {
  children: ReactNode;
  wide?: boolean;
  className?: string;
}) {
  return <section className={`page${wide ? " page-wide" : ""} ${className}`.trim()}>{children}</section>;
}

/* ------------------------------------------------------------------ */
/* Password                                                            */
/* ------------------------------------------------------------------ */

export const MIN_PASSWORD = 8;

export function SetPassword({
  submitLabel,
  busy,
  error,
  onSubmit,
}: {
  submitLabel: string;
  busy?: boolean;
  error?: string | null;
  onSubmit: (password: string) => void;
}) {
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const tooShort = pw.length > 0 && pw.length < MIN_PASSWORD;
  const mismatch = pw2.length > 0 && pw !== pw2;
  const valid = pw.length >= MIN_PASSWORD && pw === pw2;

  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        if (valid && !busy) onSubmit(pw);
      }}
    >
      <Field
        label="Password"
        hint={`At least ${MIN_PASSWORD} characters. It encrypts your recovery phrase on this device only.`}
        error={tooShort ? `Use at least ${MIN_PASSWORD} characters` : null}
      >
        <input
          type="password"
          autoComplete="new-password"
          value={pw}
          onChange={(e) => setPw(e.target.value)}
          disabled={busy}
          autoFocus
        />
      </Field>
      <Field label="Confirm password" error={mismatch ? "Passwords do not match" : null}>
        <input
          type="password"
          autoComplete="new-password"
          value={pw2}
          onChange={(e) => setPw2(e.target.value)}
          disabled={busy}
        />
      </Field>
      {error && <Alert kind="error">{error}</Alert>}
      <Button type="submit" busy={busy} disabled={!valid} block>
        {submitLabel}
      </Button>
    </form>
  );
}

/* ------------------------------------------------------------------ */
/* Recovery phrase                                                     */
/* ------------------------------------------------------------------ */

export function MnemonicGrid({ mnemonic, concealed }: { mnemonic: string; concealed?: boolean }) {
  const words = mnemonic.split(" ");
  return (
    <ol className={`mnemonic${concealed ? " concealed" : ""}`}>
      {words.map((w, i) => (
        <li key={i}>
          <span className="mnemonic-n">{i + 1}</span>
          <span className="mnemonic-w">{w}</span>
        </li>
      ))}
    </ol>
  );
}

/** Calls `onHide` whenever the tab is hidden (switching tabs, minimizing, screen share pauses). */
export function useOnTabHidden(onHide: () => void) {
  const ref = useRef(onHide);
  ref.current = onHide;
  useEffect(() => {
    const h = () => {
      if (document.visibilityState === "hidden") ref.current();
    };
    document.addEventListener("visibilitychange", h);
    return () => document.removeEventListener("visibilitychange", h);
  }, []);
}

function pickPositions(count = 3, max = 24): number[] {
  const picked = new Set<number>();
  const buf = new Uint32Array(count * 8);
  crypto.getRandomValues(buf);
  for (const n of buf) {
    picked.add(n % max);
    if (picked.size === count) break;
  }
  return [...picked].sort((a, b) => a - b);
}

/**
 * Shows the 24 words, then asks for 3 random positions before continuing.
 * The caller decides what happens once the user has proven they saved it.
 */
export function MnemonicBackup({
  mnemonic,
  onConfirmed,
  confirmLabel = "Continue",
}: {
  mnemonic: string;
  onConfirmed: () => void;
  confirmLabel?: string;
}) {
  const words = mnemonic.split(" ");
  const [phase, setPhase] = useState<"show" | "verify">("show");
  const [revealed, setRevealed] = useState(false);
  const [saved, setSaved] = useState(false);
  useOnTabHidden(() => setRevealed(false));
  const [positions] = useState(() => pickPositions());
  const [answers, setAnswers] = useState<string[]>(["", "", ""]);

  if (phase === "show") {
    return (
      <div className="stack">
        <Alert kind="warn" title="This phrase is the only way to recover your vault">
          Write all 24 words on paper, in order. Anyone who has them can take your funds. Kikko
          cannot recover them for you. Never type them into a website, chat or screenshot.
        </Alert>
        <div className="reveal-wrap">
          <MnemonicGrid mnemonic={mnemonic} concealed={!revealed} />
          {!revealed && (
            <button type="button" className="reveal-btn" onClick={() => setRevealed(true)}>
              <Icon name="eye" /> Tap to reveal
            </button>
          )}
        </div>
        <label className="check">
          <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
          <span>I wrote down all 24 words, in order, and stored them somewhere safe.</span>
        </label>
        <Button block disabled={!revealed || !saved} onClick={() => setPhase("verify")}>
          Continue
        </Button>
      </div>
    );
  }

  const ok = positions.every((p, i) => answers[i].trim().toLowerCase() === words[p]);
  const anyWrong = positions.some(
    (p, i) => answers[i].trim().length >= 3 && answers[i].trim().toLowerCase() !== words[p],
  );

  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        if (ok) onConfirmed();
      }}
    >
      <p className="muted">Enter the words at these positions to confirm your backup.</p>
      <div className="verify-grid">
        {positions.map((p, i) => (
          <Field key={p} label={`Word #${p + 1}`}>
            <input
              value={answers[i]}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              autoComplete="off"
              autoFocus={i === 0}
              onChange={(e) => setAnswers((a) => a.map((v, j) => (j === i ? e.target.value : v)))}
            />
          </Field>
        ))}
      </div>
      {anyWrong && <Alert kind="error">One of the words does not match. Check your notes.</Alert>}
      <div className="row">
        <Button type="button" variant="ghost" onClick={() => setPhase("show")}>
          Show phrase again
        </Button>
        <Button type="submit" disabled={!ok}>
          {confirmLabel}
        </Button>
      </div>
    </form>
  );
}
