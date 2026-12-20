import { useApp } from "../state";
import { Icon, Page, type IconName } from "../components/ui";
import { HexField } from "../components/HexField";
import { loadRecovery } from "../lib/storage";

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
              <Icon name="spark" size={16} />
              <span>No network fees</span>
            </li>
            <li>
              <Icon name="shield" size={16} />
              <span>Recover with 24 words</span>
            </li>
          </ul>
        </div>

        <div className="welcome-card">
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
        </div>
      </Page>
    </>
  );
}
