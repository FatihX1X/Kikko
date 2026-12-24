import { useEffect, useMemo, useState } from "react";
import { tokensOf } from "../lib/tokens";
import QRCode from "qrcode";
import { toStroops, type TokenSymbol } from "@kikko/sdk";
import { useApp } from "../state";
import { CoinLogo } from "../components/CoinLogo";
import { Alert, AddressChip, BackLink, Button, CopyButton, Field, Icon, Page, Spinner } from "../components/ui";
import { errorMessage, normalizeAmount } from "../lib/format";
import { MAX_NOTE, payLinkFor } from "../lib/payment";

export function useQr(text: string | null, width = 280): string | null {
  const [qr, setQr] = useState<string | null>(null);
  useEffect(() => {
    if (!text) {
      setQr(null);
      return;
    }
    let cancelled = false;
    QRCode.toDataURL(text, {
      margin: 2,
      width,
      errorCorrectionLevel: "M",
      color: { dark: "#1f2622", light: "#ffffff" },
    })
      .then((url) => !cancelled && setQr(url))
      .catch(() => !cancelled && setQr(null));
    return () => {
      cancelled = true;
    };
  }, [text, width]);
  return qr;
}

/** Makes a link (and QR code) that asks someone to pay this vault. Nothing is stored. */
function RequestPayment({ address }: { address: string }) {
  const { info } = useApp();
  const [token, setToken] = useState<TokenSymbol>("USDC");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [shared, setShared] = useState(false);

  const parsed = useMemo(() => {
    if (!amount.trim()) return { stroops: null as string | null, error: null as string | null };
    try {
      const stroops = toStroops(normalizeAmount(amount));
      if (BigInt(stroops) <= 0n) return { stroops: null, error: "Amount must be greater than zero" };
      return { stroops, error: null };
    } catch (e) {
      return { stroops: null, error: errorMessage(e) };
    }
  }, [amount]);

  const link = parsed.error ? null : payLinkFor({ to: address, token, amount: parsed.stroops, note }, window.location.href);
  const qr = useQr(link, 240);
  const canShare = typeof navigator !== "undefined" && typeof navigator.share === "function";

  async function share() {
    if (!link) return;
    try {
      await navigator.share({ title: "Payment request", url: link });
      setShared(true);
    } catch {
      /* closed by the user */
    }
  }

  return (
    <div className="stack request-pay">
      <div className="panel-head">
        <h3>
          <Icon name="link" size={18} /> Request a payment
        </h3>
        <p className="muted">
          Make a link that asks for an exact amount. Anyone can pay it from a Kikko vault or a Stellar wallet.
        </p>
      </div>
      <div className="field">
        <span className="field-label">Token</span>
        <div className="segmented" role="radiogroup" aria-label="Token to request">
          {tokensOf(info).map((t) => (
            <button
              key={t}
              type="button"
              role="radio"
              aria-checked={token === t}
              className={token === t ? "on" : ""}
              onClick={() => setToken(t)}
            >
              <CoinLogo symbol={t} size={20} decorative />
              {t}
            </button>
          ))}
        </div>
      </div>
      <Field label="Amount" error={parsed.error} hint="Leave empty to let the payer choose">
        <input
          inputMode="decimal"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          placeholder="10"
          autoComplete="off"
        />
      </Field>
      <Field label="Note (optional)" hint="Only shown to the payer. Not stored on Stellar.">
        <input
          value={note}
          onChange={(e) => setNote(e.target.value.slice(0, MAX_NOTE))}
          placeholder="Dinner on Friday"
          autoComplete="off"
          maxLength={MAX_NOTE}
        />
      </Field>
      {link && (
        <div className="stack center">
          <div className="qr-frame">
            {qr ? <img src={qr} width={200} height={200} alt="QR code of the payment link" /> : <Spinner size={24} />}
          </div>
          <code className="break address-full pay-link">{link}</code>
          <div className="row row-center">
            <CopyButton text={link} label="Copy link" />
            {canShare && (
              <Button variant="ghost" onClick={() => void share()}>
                <Icon name="send" size={16} /> {shared ? "Shared" : "Share"}
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function Receive() {
  const { session, go } = useApp();
  const address = session!.address;
  const qr = useQr(address);

  return (
    <Page>
      <div className="panel stack center">
        <div className="left-only">
          <BackLink onClick={() => go("home")} />
        </div>
        <div className="panel-head">
          <h2>Receive</h2>
          <p className="muted">Share this address to receive XLM, USDC or EURC in your vault.</p>
        </div>

        <div className="qr-frame">
          {qr ? <img src={qr} width={240} height={240} alt="QR code of your vault address" /> : <Spinner size={28} />}
        </div>

        <AddressChip address={address} full />
        <code className="break address-full">{address}</code>

        <Alert kind="info" title="Contract address">
          Your vault is a Soroban contract account (starts with C). Some exchanges cannot send to
          contract addresses yet. To fund it from a normal Stellar account, use Deposit, which moves
          funds in a single transaction.
        </Alert>

        <div className="row row-center">
          <Button variant="ghost" onClick={() => go("deposit")}>
            <Icon name="deposit" size={16} /> Deposit from a Stellar account
          </Button>
        </div>

        <hr className="divider" />
        <RequestPayment address={address} />
      </div>
    </Page>
  );
}
