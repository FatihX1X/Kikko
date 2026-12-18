import { useApp } from "./state";
import { Button, Icon, Page, Spinner, Wordmark, Alert } from "./components/ui";
import { shortAddress } from "./lib/format";
import { Welcome } from "./screens/Welcome";
import { Create } from "./screens/Create";
import { Restore } from "./screens/Restore";
import { Unlock } from "./screens/Unlock";
import { Dashboard } from "./screens/Dashboard";
import { Send } from "./screens/Send";
import { Receive } from "./screens/Receive";
import { Deposit } from "./screens/Deposit";
import { Migrate } from "./screens/Migrate";
import { Settings } from "./screens/Settings";
import { Treasury } from "./screens/Treasury";
import { Records } from "./screens/Records";
import { Verify } from "./screens/Verify";
import { HowItWorks } from "./screens/HowItWorks";
import { Swap } from "./screens/Swap";
import { PayRequestScreen } from "./screens/PayRequest";
import { Security } from "./screens/Security";
import { Recover } from "./screens/Recover";
import { ApproveRecovery } from "./screens/ApproveRecovery";

function Header() {
  const { session, lock, go } = useApp();
  return (
    <header className="topbar">
      <div className="topbar-inner">
        <button type="button" className="brand-btn" onClick={() => go("home")} aria-label="Kikko home">
          <Wordmark />
        </button>
        <span className="badge badge-net">
          <span className="dot" /> Testnet
        </span>
        <span className="spacer" />
        <Button variant="quiet" onClick={() => go("how")} aria-label="How it works">
          <Icon name="spark" size={16} />
          <span className="hide-sm">How it works</span>
        </Button>
        {session && (
          <>
            <span className="topbar-addr" title={session.address}>
              {shortAddress(session.address, 4, 4)}
            </span>
            <Button variant="quiet" onClick={lock} aria-label="Lock vault">
              <Icon name="lock" size={16} />
              <span className="hide-sm">Lock</span>
            </Button>
          </>
        )}
      </div>
    </header>
  );
}

/** Service-wide notices: relayer offline, testnet reset, sponsorship paused. */
function StatusBanners() {
  const { info, offline, health, reloadInfo, networkMismatch, screen } = useApp();
  // The verification page reads Stellar directly; notices about sending and sponsoring do not apply there.
  if (!info || screen === "verify" || screen === "how") return null;
  return (
    <div className="banners">
      {networkMismatch && (
        <Alert kind="error" title="This Kikko service points to a different network">
          Sending and moving funds are turned off to keep your money safe. Reload later or contact support.
        </Alert>
      )}
      {offline && (
        <Alert kind="warn" title="The sponsor service is unavailable">
          You can still see your balances, but sending and creating vaults are paused until it is back.{" "}
          <button type="button" className="text-btn" onClick={reloadInfo}>
            Retry now
          </button>
        </Alert>
      )}
      {!offline && health && !health.factoryAlive && (
        <Alert kind="error" title="The testnet was reset">
          Vaults that existed before the reset are gone and must be created again. Use Restore with your
          recovery phrase to create yours again.
        </Alert>
      )}
      {!offline && health && health.factoryAlive && health.payers?.funded === 0 && (
        <Alert kind="info">
          Sponsored transactions are paused for now. Balances still work; try sending again a bit later.
        </Alert>
      )}
    </div>
  );
}

function Body() {
  const { info, infoError, reloadInfo, vault, session, screen, go } = useApp();

  // Public and walletless: works with no vault, no session and even with the Kikko service down.
  if (screen === "verify") return <Verify />;
  // A static explainer: needs no vault, no session and no Kikko service.
  if (screen === "how") return <HowItWorks />;

  if (infoError) {
    return (
      <Page>
        <div className="panel stack unreachable">
          <h2>Kikko service is unreachable</h2>
          <p className="muted">
            We could not connect to the Kikko service, so nothing can be shown right now. Your funds
            are safe on Stellar. Check your connection and try again in a moment.
          </p>
          <Alert kind="error">{infoError}</Alert>
          <Button onClick={reloadInfo}>Retry</Button>
          <button type="button" className="text-btn" onClick={() => go("verify")}>
            You can still verify a signed file
          </button>
        </div>
      </Page>
    );
  }
  if (!info) {
    return (
      <Page>
        <div className="busy-panel">
          <Spinner size={34} />
          <h3>Connecting to Stellar…</h3>
        </div>
      </Page>
    );
  }

  // Flows that work with or without a vault on this device.
  if (screen === "create") return <Create />;
  if (screen === "restore") return <Restore />;
  if (screen === "migrate") return <Migrate />;
  // A payment link: payable from this vault, or from any Stellar wallet without one.
  if (screen === "pay") return <PayRequestScreen />;
  // Lost phrase: works without a vault on this device.
  if (screen === "recover") return <Recover />;

  if (screen === "approve" && !vault) {
    return (
      <Page>
        <div className="panel stack">
          <h2>Open this link in your Kikko vault</h2>
          <p className="muted">
            Someone asks you to help recover their vault. Open this link on the device where your own Kikko vault is,
            so you can approve it with your post-quantum signature.
          </p>
          <Button onClick={() => go("home")}>OK</Button>
        </div>
      </Page>
    );
  }
  if (!vault) return <Welcome />;
  if (!session) return <Unlock />;

  switch (screen) {
    case "send":
      return <Send />;
    case "receive":
      return <Receive />;
    case "deposit":
      return <Deposit />;
    case "settings":
      return <Settings />;
    case "security":
      return <Security />;
    case "approve":
      return <ApproveRecovery />;
    case "treasury":
      return info.features?.treasury === true ? <Treasury /> : <Dashboard />;
    case "records":
      return info.features?.records === true && info.records ? <Records /> : <Dashboard />;
    case "swap":
      return info.features?.swap === true && info.swap ? <Swap /> : <Dashboard />;
    default:
      return <Dashboard />;
  }
}

export function App() {
  const { go } = useApp();
  return (
    <div className="shell">
      <Header />
      <main>
        <StatusBanners />
        <Body />
      </main>
      <footer className="footer">
        <span>
          Kikko · post-quantum vault for Stellar ·{" "}
          <button type="button" className="text-btn footer-link" onClick={() => go("how")}>
            How it works
          </button>
        </span>
        <span>Testnet only. Do not use funds you cannot lose.</span>
      </footer>
    </div>
  );
}
