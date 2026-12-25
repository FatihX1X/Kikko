import { useEffect, useRef, useState } from "react";
import { useApp } from "./state";
import { Button, BusyPanel, Icon, Page, Wordmark, Alert } from "./components/ui";
import { shortAddress } from "./lib/format";
import { Welcome } from "./screens/Welcome";
import { Create, QuickCreate } from "./screens/Create";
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
import { Claude } from "./screens/Claude";
import { WebPay } from "./screens/WebPay";
import { Apps } from "./screens/Apps";
import { openedByApp } from "./lib/apps";
import { Connect } from "./screens/Connect";
import { Swap } from "./screens/Swap";
import { pairsOf } from "./lib/swap";
import { PayRequestScreen } from "./screens/PayRequest";
import { Direct } from "./screens/Direct";
import { Plans } from "./screens/Plans";
import { Security } from "./screens/Security";
import { Recover } from "./screens/Recover";
import { ApproveRecovery } from "./screens/ApproveRecovery";

/** The network picker. Only testnet works today; mainnet is listed, but cannot be chosen yet. */
function NetworkMenu() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="net" ref={ref}>
      <button
        type="button"
        className={`net-btn${open ? " open" : ""}`}
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <span className="net-dot" />
        <span>Testnet</span>
        <Icon name="chevron" size={14} />
      </button>
      {open && (
        <div className="net-menu" role="menu">
          <span className="net-menu-label">Network</span>
          <button type="button" role="menuitemradio" aria-checked="true" className="net-item on" onClick={() => setOpen(false)}>
            <span className="net-dot" />
            <span className="net-item-name">Testnet</span>
            <Icon name="check" size={15} />
          </button>
          <button type="button" role="menuitemradio" aria-checked="false" className="net-item" disabled>
            <span className="net-dot net-dot-off" />
            <span className="net-item-name">Mainnet</span>
            <span className="net-soon">Soon</span>
          </button>
        </div>
      )}
    </div>
  );
}

/** A thin bar that sweeps across the top whenever the screen changes. */
function RouteProgress() {
  const { screen } = useApp();
  const [run, setRun] = useState(0);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    setRun((n) => n + 1);
  }, [screen]);
  if (run === 0) return null;
  return <span key={run} className="route-progress" aria-hidden="true" />;
}

function Header() {
  const { session, lock, go } = useApp();
  return (
    <header className="topbar">
      <div className="topbar-inner">
        <button type="button" className="brand-btn" onClick={() => go("home")} aria-label="Kikko home">
          <Wordmark />
        </button>
        <NetworkMenu />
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
      <RouteProgress />
    </header>
  );
}

/** Service-wide notices: relayer offline, testnet reset, sponsorship paused. */
function StatusBanners() {
  const { info, offline, health, reloadInfo, networkMismatch, screen, session, go } = useApp();
  // The verification page reads Stellar directly; notices about sending and sponsoring do not apply there.
  if (!info || screen === "verify" || screen === "how" || screen === "claude" || screen === "x402" || screen === "connect" || screen === "apps") return null;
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
          {session && (
            <>
              {" · "}
              <button type="button" className="text-btn" onClick={() => go("direct")}>
                Withdraw paying the fee yourself
              </button>
            </>
          )}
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
  const { screen } = useApp();
  // Keyed by screen, so each new screen fades and rises in.
  return (
    <div key={screen} className="screen-enter">
      <Screens />
    </div>
  );
}

function Screens() {
  const { info, infoError, reloadInfo, vault, session, screen, go } = useApp();

  // Public and walletless: works with no vault, no session and even with the Kikko service down.
  if (screen === "verify") return <Verify />;
  // A static explainer: needs no vault, no session and no Kikko service.
  if (screen === "how") return <HowItWorks />;
  // How to use the vault from Claude: public, so it can be read before having a vault.
  if (screen === "claude") return <Claude />;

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
        <BusyPanel title="Connecting to Stellar…" />
      </Page>
    );
  }

  // Flows that work with or without a vault on this device.
  if (screen === "x402") return <WebPay />;
  // Another web app's request, or the page about connecting apps.
  if (screen === "apps") return <Apps />;
  if (screen === "create") return <Create />;
  if (screen === "quick") return <QuickCreate />;
  if (screen === "restore") return <Restore />;
  if (screen === "migrate") return <Migrate />;
  // A payment link: payable from this vault, or from any Stellar wallet without one.
  if (screen === "pay") return <PayRequestScreen />;
  // Claude asks to connect: unlock first, or make a vault and come back.
  if (screen === "connect") return vault && !session ? <Unlock /> : <Connect />;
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
    case "direct":
      return <Direct />;
    case "plans":
      return info.features?.plans === true ? <Plans /> : <Dashboard />;
    case "approve":
      return <ApproveRecovery />;
    case "treasury":
      return info.features?.treasury === true ? <Treasury /> : <Dashboard />;
    case "records":
      return info.features?.records === true && info.records ? <Records /> : <Dashboard />;
    case "swap":
      return pairsOf(info).length > 0 ? <Swap /> : <Dashboard />;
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
      {/* The small window another app opened has no room for links that lead away. */}
      {!openedByApp() && (
      <footer className="footer">
        <span>
          Kikko ·{" "}
          <button type="button" className="text-btn footer-link" onClick={() => go("how")}>
            How it works
          </button>{" "}
          ·{" "}
          <button type="button" className="text-btn footer-link" onClick={() => go("claude")}>
            Use with Claude
          </button>{" "}
          ·{" "}
          <button type="button" className="text-btn footer-link" onClick={() => go("x402")}>
            Try x402
          </button>{" "}
          ·{" "}
          <button type="button" className="text-btn footer-link" onClick={() => go("apps")}>
            Connect apps
          </button>
        </span>
        <span>Testnet only. Do not use funds you cannot lose.</span>
      </footer>
      )}
    </div>
  );
}
