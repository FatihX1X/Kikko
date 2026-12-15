import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent } from "react";
import { fromHex, type DocumentAttestation, type DocumentProof } from "@kikko/sdk";
import { useApp } from "../state";
import { Alert, AddressChip, BackLink, Button, CopyButton, ExplorerLink, Icon, Page, Spinner } from "../components/ui";
import { errorMessage, shortAddress } from "../lib/format";
import { formatDateTime, formatId } from "../lib/describe";
import { PINNED } from "../lib/config";
import { useMounted } from "../lib/useMounted";
import { attestationDate, hashFile } from "../lib/records";
import {
  checkProof,
  classifyFiles,
  explorerAccountUrl,
  formatUtc,
  lookupDocument,
  parseVerifyHash,
  SAMPLE_FILE,
  signerKindLabel,
  verdictOf,
  verifyLink,
  type DocumentLookup,
  type TreasuryPolicy,
} from "../lib/verify";

/** What is being checked: a dropped file, the sample file, or only the fingerprint from a link. */
interface Subject {
  hex: string;
  bytes: Uint8Array;
  /** File name; null when the fingerprint came from a link. */
  name: string | null;
  source: "link" | "file" | "sample";
}

const RECORDS_ON = !!PINNED.records;
const SAMPLE_URL = `${import.meta.env.BASE_URL}${SAMPLE_FILE.path}`;

function subjectFromLink(hex: string | null): Subject | null {
  return hex ? { hex, bytes: fromHex(hex), name: null, source: "link" } : null;
}

function hasFiles(e: { dataTransfer: DataTransfer | null }): boolean {
  return !!e.dataTransfer && Array.from(e.dataTransfer.types).includes("Files");
}

const nameList = (files: { name: string }[]) => files.map((f) => f.name).join(", ");

function RecordRow({ a, policy }: { a: DocumentAttestation; policy: TreasuryPolicy | null | undefined }) {
  const date = attestationDate(a);
  const withdrawn = a.revokedLedger > 0;
  return (
    <li className="list-card stack-sm">
      <div className="row list-head">
        <AddressChip address={a.signer} />
        {withdrawn ? <span className="tag tag-bad">Withdrawn</span> : <span className="tag tag-ok">Valid</span>}
      </div>
      <div className="kv">
        <span>Account</span>
        <span className="right">{signerKindLabel(a, policy)}</span>
      </div>
      {a.keyHash && (
        <div className="kv">
          <span>Key</span>
          <code className="fingerprint" title={a.keyHash}>
            {formatId(a.keyHash)}
          </code>
        </div>
      )}
      <div className="kv kv-wrap">
        <span>Signed</span>
        <span className="verify-when">
          <span>{formatDateTime(date)}</span>
          <span className="muted small">{formatUtc(date)}</span>
        </span>
      </div>
      <div className="kv">
        <span>Ledger</span>
        <ExplorerLink href={`${PINNED.explorer}/ledger/${a.ledger}`}>{a.ledger}</ExplorerLink>
      </div>
      <div className="kv">
        <span>Status</span>
        {withdrawn ? (
          <span className="right">
            Withdrawn at ledger{" "}
            <ExplorerLink href={`${PINNED.explorer}/ledger/${a.revokedLedger}`}>{a.revokedLedger}</ExplorerLink>
          </span>
        ) : (
          <span className="ok-text">Valid</span>
        )}
      </div>
      <ExplorerLink href={explorerAccountUrl(PINNED.explorer, a.signer)}>View account in the explorer</ExplorerLink>
    </li>
  );
}

export function Verify() {
  const { go, session } = useApp();
  const mounted = useMounted();
  const [route, setRoute] = useState(() => parseVerifyHash(window.location.hash));
  const [subject, setSubject] = useState<Subject | null>(() =>
    subjectFromLink(parseVerifyHash(window.location.hash)?.hex ?? null),
  );
  const [reading, setReading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [skipped, setSkipped] = useState<string | null>(null);
  const [sampleBusy, setSampleBusy] = useState(false);
  const [proof, setProof] = useState<{ name: string; proof: DocumentProof } | null>(null);
  const [lookup, setLookup] = useState<DocumentLookup | null>(null);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [over, setOver] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);
  const seq = useRef(0);
  const fileSeq = useRef(0);

  const runLookup = useCallback(
    async (hex: string) => {
      const mine = ++seq.current;
      setChecking(true);
      setLookupError(null);
      try {
        const res = await lookupDocument(hex);
        if (mounted.current && mine === seq.current) setLookup(res);
      } catch (e) {
        if (mounted.current && mine === seq.current) setLookupError(errorMessage(e));
      } finally {
        if (mounted.current && mine === seq.current) setChecking(false);
      }
    },
    [mounted],
  );

  // A new fingerprint drops the old answer and asks Stellar again.
  const hex = subject?.hex ?? null;
  useEffect(() => {
    seq.current++;
    setLookup(null);
    setLookupError(null);
    setChecking(false);
    if (hex && RECORDS_ON) void runLookup(hex);
  }, [hex, runLookup]);

  // Another verification link pasted into the address bar while this page is open.
  useEffect(() => {
    const onHash = () => {
      const r = parseVerifyHash(window.location.hash);
      if (!r) return; // the app switches to another screen
      setRoute(r);
      if (r.hex) {
        fileSeq.current++;
        setReading(false);
        setFileError(null);
        setSkipped(null);
        setProof(null);
        setSubject(subjectFromLink(r.hex));
      }
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  async function takeFiles(files: File[], source: "file" | "sample" = "file") {
    if (files.length === 0) return;
    const mine = ++fileSeq.current;
    const hadFile = subject !== null && subject.source !== "link";
    setReading(true);
    setFileError(null);
    setSkipped(null);
    try {
      const sorted = await classifyFiles(files);
      if (!mounted.current || mine !== fileSeq.current) return;
      let next: Subject | null = null;
      if (sorted.document) {
        const h = await hashFile(sorted.document);
        if (!mounted.current || mine !== fileSeq.current) return;
        next = { hex: h.hex, bytes: h.bytes, name: h.name, source };
      }
      if (sorted.ignored.length > 0) {
        setSkipped(`Only one file and one proof can be checked at a time. Skipped: ${nameList(sorted.ignored)}.`);
      }
      if (sorted.broken.length > 0) {
        setFileError(`${nameList(sorted.broken)} could not be read as a Kikko proof file.`);
      }
      if (next) {
        // A proof dropped before any file is kept; one that came with an earlier file is not.
        setProof((p) => sorted.proof ?? (hadFile || source === "sample" ? null : p));
        setSubject(next);
      } else if (sorted.proof) {
        setProof(sorted.proof);
      }
    } catch (e) {
      if (mounted.current && mine === fileSeq.current) setFileError(errorMessage(e));
    } finally {
      if (mounted.current && mine === fileSeq.current) setReading(false);
    }
  }

  // Dropping a little outside the box must not make the browser open the file instead.
  const takeRef = useRef(takeFiles);
  takeRef.current = takeFiles;
  useEffect(() => {
    const onOver = (e: DragEvent) => {
      if (hasFiles(e)) e.preventDefault();
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth.current = 0;
      setOver(false);
      void takeRef.current(Array.from(e.dataTransfer?.files ?? []));
    };
    window.addEventListener("dragover", onOver);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("drop", onDrop);
    };
  }, []);

  async function trySample() {
    setSampleBusy(true);
    setFileError(null);
    try {
      let blob: Blob;
      try {
        const res = await fetch(SAMPLE_URL);
        if (!res.ok) throw new Error(String(res.status));
        blob = await res.blob();
      } catch {
        throw new Error("Could not load the sample file. Check your connection and try again.");
      }
      if (!mounted.current) return;
      await takeFiles([new File([blob], SAMPLE_FILE.name, { type: "text/plain" })], "sample");
    } catch (e) {
      if (mounted.current) setFileError(errorMessage(e));
    } finally {
      if (mounted.current) setSampleBusy(false);
    }
  }

  const zoneDrag = {
    onDragEnter: (e: ReactDragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth.current++;
      setOver(true);
    },
    onDragOver: (e: ReactDragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    },
    onDragLeave: () => {
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setOver(false);
    },
    onDrop: (e: ReactDragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      dragDepth.current = 0;
      setOver(false);
      void takeFiles(Array.from(e.dataTransfer.files));
    },
  };

  const current = lookup && lookup.document === hex ? lookup : null;
  const verdict = current ? verdictOf(current.attestations) : null;
  const hasFile = subject !== null && subject.source !== "link";
  const linkHex = route?.hex ?? null;
  const proofCheck = useMemo(
    () => (proof && subject && hasFile ? checkProof(proof.proof, subject.bytes, current?.attestations ?? []) : null),
    [proof, subject, hasFile, current],
  );

  return (
    <Page>
      <div className="stack">
        <div className="panel stack">
          <BackLink onClick={() => go("home")}>{session ? "Back to dashboard" : "Back"}</BackLink>
          <div className="panel-head">
            <h2>Verify a signed file</h2>
            <p className="muted">See which Kikko accounts signed a file on Stellar, and when. No wallet needed.</p>
          </div>

          {route?.invalid && (
            <Alert kind="warn" title="This verification link is not valid">
              It should end with the file's 64-character fingerprint. Drop the file below to check it instead.
            </Alert>
          )}
          {subject?.source === "link" && (
            <Alert kind="info" title="You opened a verification link">
              The result below is for the fingerprint in the link. Drop the file to confirm it is the same one.
            </Alert>
          )}

          <button
            type="button"
            className={`dropzone${over ? " dropzone-over" : ""}`}
            onClick={() => inputRef.current?.click()}
            aria-describedby="verify-privacy"
            aria-busy={reading}
            {...zoneDrag}
          >
            <span className="dropzone-icon">{reading ? <Spinner size={22} /> : <Icon name="doc" size={24} />}</span>
            <strong>{reading ? "Reading the file…" : over ? "Drop to check" : "Drop a file here"}</strong>
            <span className="muted small">
              or click to choose one. You can add its .kikko-proof.json file too.
            </span>
          </button>
          <input
            ref={inputRef}
            type="file"
            multiple
            hidden
            tabIndex={-1}
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = "";
              void takeFiles(files);
            }}
          />
          <p className="privacy-note" id="verify-privacy">
            <Icon name="lock" size={15} />
            <span>Your file never leaves this device. Only its SHA-256 fingerprint is checked.</span>
          </p>

          {fileError && <Alert kind="error">{fileError}</Alert>}
          {skipped && <p className="muted small">{skipped}</p>}

          <div className="sample-row">
            <span className="muted small">No file at hand?</span>
            <Button variant="ghost" busy={sampleBusy} onClick={() => void trySample()}>
              Try the sample file
            </Button>
          </div>
          {subject?.source === "sample" && (
            <p className="muted small">
              You are checking the Kikko sample file.{" "}
              <a className="link" href={SAMPLE_URL} download={SAMPLE_FILE.name}>
                Download it
              </a>{" "}
              and drop it here yourself to see the same result.
            </p>
          )}
        </div>

        {!RECORDS_ON && (
          <Alert kind="info" title="Signed records are not available on this deployment">
            This Kikko network has no signed-records registry yet, so files cannot be checked here.
          </Alert>
        )}

        {subject && (
          <section className="panel stack" aria-live="polite">
            <div className="panel-title">
              <h3>Result</h3>
              {RECORDS_ON && (
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => void runLookup(subject.hex)}
                  aria-label="Refresh records"
                  disabled={checking}
                >
                  {checking ? <Spinner size={16} /> : <Icon name="refresh" size={16} />}
                </button>
              )}
            </div>

            {hasFile && linkHex && linkHex === subject.hex && (
              <p className="ok-text small verify-match">
                <Icon name="check" size={15} /> This is the same file as in the link.
              </p>
            )}
            {hasFile && linkHex && linkHex !== subject.hex && (
              <Alert kind="warn" title="This is not the file from the link">
                Its fingerprint is different, so it is not the exact file that was shared. The result below is for
                the file you dropped.
              </Alert>
            )}

            {RECORDS_ON && !current && checking && (
              <div className="inline-busy">
                <Spinner size={18} /> <span>Checking Stellar…</span>
              </div>
            )}
            {RECORDS_ON && !current && !checking && lookupError && (
              <Alert kind="error" title="Could not check this file">
                {lookupError}
              </Alert>
            )}
            {current && lookupError && <Alert kind="error">{lookupError}</Alert>}

            {verdict && current && (
              <>
                <Alert kind={verdict.tone} title={verdict.title}>
                  {verdict.detail}
                </Alert>
                {current.attestations.length > 0 && (
                  <ul className="plain-list">
                    {current.attestations.map((a, i) => (
                      <RecordRow key={`${a.signer}-${a.ledger}-${i}`} a={a} policy={current.treasuries[a.signer]} />
                    ))}
                  </ul>
                )}
              </>
            )}

            <div className="stack-sm">
              <div className="kv kv-wrap">
                <span>File</span>
                <span className="break right">{subject.name ?? "Not dropped yet (from a link)"}</span>
              </div>
              <div className="kv kv-wrap">
                <span>Fingerprint (SHA-256)</span>
                <code className="break right">{subject.hex}</code>
              </div>
              <div className="row">
                <CopyButton text={verifyLink(window.location, subject.hex)} label="Copy verification link" />
              </div>
            </div>

            {current && (
              <p className="muted small">
                {current.source === "chain"
                  ? "Checked directly on Stellar, without the Kikko service. "
                  : "Checked through the Kikko service, because Stellar could not be reached directly. "}
                {PINNED.records && (
                  <ExplorerLink href={explorerAccountUrl(PINNED.explorer, PINNED.records)}>Records contract</ExplorerLink>
                )}
              </p>
            )}
          </section>
        )}

        {proof && (
          <section className="panel stack">
            <div className="panel-head">
              <h3>Proof file</h3>
              <p className="muted small break">{proof.name}</p>
            </div>
            {!hasFile && (
              <Alert kind="info">Proof file received. Now drop the file it belongs to, to check it.</Alert>
            )}
            {proofCheck && proofCheck.valid && (
              <Alert kind="success" title="Proof is valid">
                The signature in the proof matches this file. It was made with key{" "}
                <code>{formatId(proof.proof.keyHash)}</code>.{" "}
                {proofCheck.onChain
                  ? `This is the same key that signed on Stellar for ${shortAddress(proofCheck.onChain.signer)}${
                      proofCheck.onChain.revokedLedger > 0 ? ", but that signature was later withdrawn" : ""
                    }.`
                  : current
                    ? "No vault signed this file on Stellar with this key."
                    : null}
              </Alert>
            )}
            {proofCheck && !proofCheck.valid && (
              <Alert kind="error" title="Proof is not valid">
                This proof does not match this file, or it has been changed.
              </Alert>
            )}
            <button type="button" className="text-btn" onClick={() => setProof(null)}>
              Remove proof file
            </button>
          </section>
        )}
      </div>
    </Page>
  );
}
