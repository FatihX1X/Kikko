import { useApp } from "../state";
import { Icon, Page, type IconName } from "../components/ui";
import { loadRecovery } from "../lib/storage";

function Choice({
  icon,
  title,
  text,
  onClick,
  primary,
}: {
  icon: IconName;
  title: string;
  text: string;
  onClick: () => void;
  primary?: boolean;
}) {
  return (
    <button type="button" className={`choice${primary ? " choice-primary" : ""}`} onClick={onClick}>
      <span className="choice-icon">
        <Icon name={icon} size={22} />
      </span>
      <span className="choice-body">
        <strong>{title}</strong>
        <span>{text}</span>
      </span>
      <Icon name="back" size={16} />
    </button>
  );
}

export function Welcome() {
  const { go } = useApp();
  const recovering = loadRecovery();
  return (
    <Page>
      <div className="hero">
        <span className="eyebrow">
          <Icon name="shield" size={14} /> ML-DSA-65 · FIPS 204
        </span>
        <h1>
          A vault that a quantum computer cannot open.
        </h1>
        <p className="lead">
          Kikko is a Stellar account with no Ed25519 key behind it. Your funds can only move with a
          post-quantum signature made in this browser. Network fees are on us.
        </p>
      </div>

      <div className="choices">
        {recovering && (
          <Choice
            primary
            icon="users"
            title="Continue your recovery"
            text="See whether your trusted people have approved, and finish."
            onClick={() => go("recover")}
          />
        )}
        <Choice
          primary
          icon="shield"
          title="Create a vault"
          text="Generate a 24-word recovery phrase and a new post-quantum account."
          onClick={() => go("create")}
        />
        <Choice
          icon="key"
          title="Restore your vault"
          text="With your 24-word recovery phrase, or with your passkey if you backed it up."
          onClick={() => go("restore")}
        />
        {!recovering && (
          <Choice
            icon="users"
            title="Lost your phrase?"
            text="Get your vault back with the help of your trusted people."
            onClick={() => go("recover")}
          />
        )}
        <Choice
          icon="move"
          title="Move an existing Stellar account"
          text="Protect the funds of a normal wallet in one transaction."
          onClick={() => go("migrate")}
        />
        <Choice
          icon="check"
          title="Verify a signed file"
          text="Check who signed a file and when. No wallet needed."
          onClick={() => go("verify")}
        />
      </div>

      <ul className="pillars">
        <li>
          <Icon name="key" size={16} />
          <span>Keys never leave your device</span>
        </li>
        <li>
          <Icon name="spark" size={16} />
          <span>Gasless transactions</span>
        </li>
        <li>
          <Icon name="shield" size={16} />
          <span>Recover with 24 words</span>
        </li>
      </ul>

      <button type="button" className="choice hiw-teaser" onClick={() => go("how")}>
        <span className="choice-icon">
          <Icon name="spark" size={20} />
        </span>
        <span className="choice-body">
          <strong>New here? See how Kikko works</strong>
          <span>A 1-minute plain-language tour, plus a detailed technical version.</span>
        </span>
        <Icon name="back" size={16} />
      </button>
    </Page>
  );
}
