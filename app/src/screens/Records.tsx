import { useRef, useState } from "react";
import { verifyDocumentProof, type DocumentAttestation, type DocumentProof } from "@kikko/sdk";
import { useApp } from "../state";
import { Alert, AddressChip, BackLink, Button, CopyButton, ExplorerLink, Icon, Page, Spinner } from "../components/ui";
import { errorMessage } from "../lib/format";
import { formatDateTime, formatId } from "../lib/describe";
import { relayer } from "../lib/config";
import { useMounted } from "../lib/useMounted";
import { useOwnerAction } from "../lib/useOwnerAction";
import { verifyLink } from "../lib/verify";
import {
  attestationDate,
  hashFile,
  makeProofJson,
  ownActiveAttestation,
  parseProof,
  proofFileName,
  type HashedFile,
} from "../lib/records";

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function Records() {
  const { session, info, go, offline } = useApp();
  const mounted = useMounted();
  const me = session!.address;
  const sign = useOwnerAction();
  const [file, setFile] = useState<HashedFile | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [hashing, setHashing] = useState(false);
  const [records, setRecords] = useState<DocumentAttestation[] | null>(null);
  const [recordsError, setRecordsError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [proof, setProof] = useState<{ name: string; valid: boolean } | null>(null);
  const [proofError, setProofError] = useState<string | null>(null);
  const [lastDone, setLastDone] = useState<"sign" | "revoke" | null>(null);
  const seq = useRef(0);

  async function loadRecords(hex: string) {
    const mine = ++seq.current;
    setChecking(true);
    setRecordsError(null);
    try {
      const res = await relayer.documentRecords(hex);
      if (mounted.current && mine === seq.current) setRecords(res.attestations);
    } catch (e) {
      if (mounted.current && mine === seq.current) setRecordsError(errorMessage(e));
    } finally {
      if (mounted.current && mine === seq.current) setChecking(false);
    }
  }

  async function pick(f: File | undefined) {
    if (!f) return;
    setHashing(true);
    setFileError(null);
    setFile(null);
    setRecords(null);
    setProof(null);
    setProofError(null);
    setLastDone(null);
    sign.reset();
    try {
      const h = await hashFile(f);
      if (!mounted.current) return;
      setFile(h);
      void loadRecords(h.hex);
    } catch (e) {
      if (mounted.current) setFileError(errorMessage(e));
    } finally {
      if (mounted.current) setHashing(false);
    }
  }

  async function pickProof(f: File | undefined) {
    if (!f || !file) return;
    setProof(null);
    setProofError(null);
    try {
      if (f.size > 100_000) throw new Error("That does not look like a proof file");
      const parsed: DocumentProof | null = parseProof(await f.text());
      if (!parsed) throw new Error("That does not look like a proof file");
      setProof({ name: f.name, valid: verifyDocumentProof(parsed, file.bytes) });
    } catch (e) {
      setProofError(errorMessage(e));
    }
  }

  async function act(kind: "sign" | "revoke") {
    if (!file) return;
    setLastDone(null);
    const res = await sign.run({
      type: kind === "sign" ? "signDocument" : "revokeDocument",
      signer: me,
      document: file.hex,
    });
    if (res && mounted.current) {
      setLastDone(kind);
      void loadRecords(file.hex);
    }
  }

  const mine = records ? ownActiveAttestation(records, me) : undefined;

  return (
    <Page>
      <div className="stack">
        <div className="panel stack">
          <BackLink onClick={() => go("home")} />
          <div className="panel-head">
            <h2>Signed records</h2>
            <p className="muted">
              Sign a file with your vault and anyone can later check who signed it and when. Choose a file to
              start.
            </p>
          </div>
          <label className="field">
            <span className="field-label">File</span>
            <input type="file" onChange={(e) => void pick(e.target.files?.[0])} disabled={hashing} />
          </label>
          {hashing && <Spinner size={18} />}
          {fileError && <Alert kind="error">{fileError}</Alert>}
          {file && (
            <div className="stack-sm">
              <div className="kv kv-wrap">
                <span>File</span>
                <span className="break right">{file.name}</span>
              </div>
              <div className="kv kv-wrap">
                <span>Hash (SHA-256)</span>
                <code className="break right">{file.hex}</code>
              </div>
              <p className="muted small">The file never leaves this device. Only its hash is used.</p>
              <div className="row">
                <CopyButton text={verifyLink(window.location, file.hex)} label="Copy public verification link" />
              </div>
            </div>
          )}
        </div>

        {file && (
          <section className="panel stack">
            <div className="panel-head">
              <h3>Sign</h3>
              <p className="muted">Record on Stellar that your vault signed this file, or save a proof file.</p>
            </div>
            <div className="row">
              <Button busy={sign.busy} disabled={offline || !!mine || sign.busy} onClick={() => void act("sign")}>
                <Icon name="shield" size={16} /> Sign on Stellar
              </Button>
              <Button
                variant="ghost"
                onClick={() => download(proofFileName(file.name), makeProofJson(file.bytes, session!.keypair, me))}
              >
                <Icon name="doc" size={16} /> Download proof
              </Button>
            </div>
            {mine && <p className="muted small">Your vault already signed this file.</p>}
            {sign.error && <Alert kind="error">{sign.error}</Alert>}
            {sign.unsure && (
              <Alert kind="warn">
                Your signature was sent, but the reply was lost, so it may have gone through. Check the records
                below before trying again.
              </Alert>
            )}
            {sign.result && lastDone && (
              <Alert kind="success">
                {sign.result.pending
                  ? "Submitted. Waiting for confirmation."
                  : lastDone === "sign"
                    ? "Signed on Stellar."
                    : "Signature withdrawn."}{" "}
                {info && <ExplorerLink href={`${info.explorer}/tx/${sign.result.hash}`}>View transaction</ExplorerLink>}
              </Alert>
            )}
          </section>
        )}

        {file && (
          <section className="panel stack">
            <div className="panel-title">
              <h3>Records on Stellar</h3>
              <button type="button" className="icon-btn" onClick={() => void loadRecords(file.hex)} aria-label="Refresh records" disabled={checking}>
                {checking ? <Spinner size={16} /> : <Icon name="refresh" size={16} />}
              </button>
            </div>
            {recordsError && <Alert kind="error">{recordsError}</Alert>}
            {records && records.length === 0 && <p className="muted small">Nobody has signed this file on Stellar yet.</p>}
            {records && records.length > 0 && (
              <ul className="plain-list">
                {records.map((a, i) => (
                  <li key={`${a.signer}-${a.ledger}-${i}`} className="list-card stack-sm">
                    <div className="row list-head">
                      <AddressChip address={a.signer} />
                      {a.signer === me && <span className="tag">You</span>}
                      {a.revokedLedger > 0 && <span className="tag tag-bad">Withdrawn</span>}
                    </div>
                    <div className="kv">
                      <span>Signed</span>
                      <span>{formatDateTime(attestationDate(a))}</span>
                    </div>
                    <div className="kv">
                      <span>Ledger</span>
                      <span>{a.ledger}</span>
                    </div>
                    {a.revokedLedger > 0 && (
                      <div className="kv">
                        <span>Withdrawn</span>
                        <span>Withdrawn at ledger {a.revokedLedger}</span>
                      </div>
                    )}
                    {a.keyHash && (
                      <div className="kv">
                        <span>Key</span>
                        <code>{formatId(a.keyHash)}</code>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {mine && (
              <div>
                <Button variant="danger" busy={sign.busy} disabled={offline || sign.busy} onClick={() => void act("revoke")}>
                  Withdraw my signature
                </Button>
              </div>
            )}
          </section>
        )}

        {file && (
          <section className="panel stack">
            <div className="panel-head">
              <h3>Check a proof file</h3>
              <p className="muted">Optional. Choose a .kikko-proof.json file to check it against this file.</p>
            </div>
            <label className="field">
              <span className="field-label">Proof file</span>
              <input type="file" accept=".json,application/json" onChange={(e) => void pickProof(e.target.files?.[0])} />
            </label>
            {proofError && <Alert kind="error">{proofError}</Alert>}
            {proof && (
              <Alert kind={proof.valid ? "success" : "error"} title={proof.valid ? "Proof is valid" : "Proof is not valid"}>
                {proof.valid
                  ? "The signature matches this file."
                  : "This proof does not match this file, or it has been changed."}
              </Alert>
            )}
          </section>
        )}
      </div>
    </Page>
  );
}
