import { useEffect, useState } from "react";
import QRCode from "qrcode";
import { useApp } from "../state";
import { Alert, AddressChip, BackLink, Button, Icon, Page, Spinner } from "../components/ui";

export function Receive() {
  const { session, go } = useApp();
  const address = session!.address;
  const [qr, setQr] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    QRCode.toDataURL(address, {
      margin: 2,
      width: 280,
      errorCorrectionLevel: "M",
      color: { dark: "#06080c", light: "#e8eef5" },
    })
      .then((url) => !cancelled && setQr(url))
      .catch(() => !cancelled && setQr(null));
    return () => {
      cancelled = true;
    };
  }, [address]);

  return (
    <Page>
      <div className="panel stack center">
        <div className="left-only">
          <BackLink onClick={() => go("home")} />
        </div>
        <div className="panel-head">
          <h2>Receive</h2>
          <p className="muted">Share this address to receive XLM or USDC in your vault.</p>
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
      </div>
    </Page>
  );
}
