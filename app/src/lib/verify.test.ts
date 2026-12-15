import { describe, expect, it } from "vitest";
import { nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { hashDocument, keyHash, keypairFromSeed, signDocument, toHex, type DocumentAttestation } from "@kikko/sdk";
import {
  checkProof,
  checkServiceAttestations,
  classifyFiles,
  explorerAccountUrl,
  formatUtc,
  lookupDocument,
  parseProofFile,
  parseVerifyHash,
  signerKindLabel,
  toAttestations,
  treasurySigners,
  verdictOf,
  verifyHashFor,
  verifyLink,
} from "./verify";
import { TREASURY, VAULT } from "./entries.testutil";

const HEX = "ab".repeat(32);
const kp = keypairFromSeed(new Uint8Array(32).fill(4));
const KEY = toHex(keyHash(kp.publicKey));
const doc = new TextEncoder().encode("the agreement");
const docHash = hashDocument(doc);

const rec = (over: Partial<DocumentAttestation> = {}): DocumentAttestation => ({
  signer: VAULT,
  ledger: 100,
  timestamp: 1_765_600_000,
  keyHash: KEY,
  revokedLedger: 0,
  ...over,
});

describe("verification links", () => {
  it("reads #/verify with and without a hash", () => {
    expect(parseVerifyHash("#/verify")).toEqual({ hex: null, invalid: false });
    expect(parseVerifyHash("#/verify/")).toEqual({ hex: null, invalid: false });
    expect(parseVerifyHash(`#/verify/${HEX}`)).toEqual({ hex: HEX, invalid: false });
    expect(parseVerifyHash(`#/verify/${HEX.toUpperCase()}/`)).toEqual({ hex: HEX, invalid: false });
    expect(parseVerifyHash(`/verify/${HEX}`)).toEqual({ hex: HEX, invalid: false });
  });
  it("flags a broken hash and ignores other routes", () => {
    expect(parseVerifyHash("#/verify/abc")).toEqual({ hex: null, invalid: true });
    expect(parseVerifyHash(`#/verify/${HEX}0`)).toEqual({ hex: null, invalid: true });
    expect(parseVerifyHash("")).toBeNull();
    expect(parseVerifyHash("#")).toBeNull();
    expect(parseVerifyHash("#/verifyx")).toBeNull();
    expect(parseVerifyHash(`#/records/${HEX}`)).toBeNull();
    expect(parseVerifyHash(`#/verify/${HEX}/more`)).toBeNull();
  });
  it("builds links that parse back", () => {
    expect(verifyHashFor()).toBe("#/verify");
    expect(verifyHashFor(HEX.toUpperCase())).toBe(`#/verify/${HEX}`);
    const link = verifyLink({ origin: "https://kikko.example", pathname: "/app/" }, HEX);
    expect(link).toBe(`https://kikko.example/app/#/verify/${HEX}`);
    expect(parseVerifyHash(new URL(link).hash)?.hex).toBe(HEX);
  });
  it("links contracts and classic accounts to the right explorer page", () => {
    expect(explorerAccountUrl("https://x", VAULT)).toBe(`https://x/contract/${VAULT}`);
    expect(explorerAccountUrl("https://x", "GABC")).toBe("https://x/account/GABC");
  });
});

describe("dropped files", () => {
  const proofJson = JSON.stringify(signDocument(docHash, kp, VAULT));

  it("parses only Kikko proof files", () => {
    expect(parseProofFile(proofJson)?.keyHash).toBe(KEY);
    expect(parseProofFile('{"kind":"something-else"}')).toBeNull();
    expect(parseProofFile("not json")).toBeNull();
    expect(parseProofFile("null")).toBeNull();
  });
  it("tells the document from the proof, in any order", async () => {
    const proofFile = new File([proofJson], "deal.pdf.kikko-proof.json");
    const docFile = new File([doc], "deal.pdf");
    const r = await classifyFiles([proofFile, docFile]);
    expect(r.document).toBe(docFile);
    expect(r.proof?.name).toBe("deal.pdf.kikko-proof.json");
    expect(r.proof?.proof.document).toBe(toHex(docHash));
    expect(r.ignored).toEqual([]);
    expect(r.broken).toEqual([]);
  });
  it("treats any other JSON as a document", async () => {
    const json = new File(['{"a":1}'], "data.json");
    const r = await classifyFiles([json]);
    expect(r.document).toBe(json);
    expect(r.proof).toBeNull();
  });
  it("keeps the first document and proof and reports the rest", async () => {
    const a = new File(["a"], "a.txt");
    const b = new File(["b"], "b.txt");
    const p1 = new File([proofJson], "one.json");
    const p2 = new File([proofJson], "two.json");
    const r = await classifyFiles([a, p1, b, p2]);
    expect(r.document).toBe(a);
    expect(r.proof?.name).toBe("one.json");
    expect(r.ignored).toEqual([b, p2]);
  });
  it("flags broken proof files instead of checking them as documents", async () => {
    const bad = new File(["{oops"], "x.kikko-proof.json");
    const r = await classifyFiles([bad]);
    expect(r.document).toBeNull();
    expect(r.broken).toEqual([bad]);
  });
  it("does not read big files as proofs", async () => {
    const big = new File([new Uint8Array(100_001)], "big.json");
    const r = await classifyFiles([big]);
    expect(r.document).toBe(big);
  });
});

describe("verdict", () => {
  it("says when nobody signed", () => {
    const v = verdictOf([]);
    expect(v.kind).toBe("unsigned");
    expect(v.title).toBe("Not signed on Kikko");
    expect(v.detail).toMatch(/one-character change/);
    expect(v.tone).toBe("error");
  });
  it("counts standing signatures", () => {
    expect(verdictOf([rec()]).title).toBe("Signed by 1 Kikko account");
    const v = verdictOf([rec(), rec({ signer: TREASURY, keyHash: null })]);
    expect(v).toMatchObject({ kind: "signed", tone: "success", active: 2, withdrawn: 0, title: "Signed by 2 Kikko accounts" });
  });
  it("mentions withdrawn signatures next to standing ones", () => {
    const v = verdictOf([rec(), rec({ signer: TREASURY, keyHash: null, revokedLedger: 120 })]);
    expect(v).toMatchObject({ kind: "signed", active: 1, withdrawn: 1, title: "Signed by 1 Kikko account" });
    expect(v.detail).toMatch(/1 more signature was withdrawn/);
  });
  it("warns when every signature was withdrawn", () => {
    const v = verdictOf([rec({ revokedLedger: 150 })]);
    expect(v).toMatchObject({ kind: "withdrawn", tone: "warn", title: "All signatures were withdrawn" });
  });
});

describe("display helpers", () => {
  it("describes vaults and treasuries", () => {
    expect(signerKindLabel({ keyHash: KEY })).toBe("Vault · one post-quantum key");
    expect(signerKindLabel({ keyHash: null }, { threshold: 2, signers: 3 })).toBe("Treasury · 2 of 3 keys");
    expect(signerKindLabel({ keyHash: null }, { threshold: 1, signers: 1 })).toBe("Treasury · 1 of 1 key");
    expect(signerKindLabel({ keyHash: null }, null)).toBe("Treasury · several keys");
  });
  it("formats UTC to the second", () => {
    expect(formatUtc(new Date(Date.UTC(2026, 11, 15, 14, 5, 9)))).toBe("2026-12-15 14:05:09 UTC");
  });
  it("lists each treasury signer once", () => {
    const list = [rec(), rec({ signer: TREASURY, keyHash: null }), rec({ signer: TREASURY, keyHash: null, ledger: 200 })];
    expect(treasurySigners(list)).toEqual([TREASURY]);
  });
});

describe("proof files", () => {
  const proof = signDocument(docHash, kp, VAULT);

  it("links a valid proof to the vault that signed with the same key", () => {
    const r = checkProof(proof, docHash, [rec({ signer: TREASURY, keyHash: null }), rec()]);
    expect(r.valid).toBe(true);
    expect(r.onChain?.signer).toBe(VAULT);
  });
  it("prefers a standing record and matches keys in any case", () => {
    const old = rec({ revokedLedger: 110, ledger: 90 });
    const now = rec({ keyHash: KEY.toUpperCase(), ledger: 130 });
    expect(checkProof(proof, docHash, [old, now]).onChain).toBe(now);
    expect(checkProof(proof, docHash, [old]).onChain).toBe(old);
  });
  it("is valid without an on-chain match when another key signed", () => {
    const r = checkProof(proof, docHash, [rec({ keyHash: "cd".repeat(32) })]);
    expect(r).toEqual({ valid: true, onChain: null });
  });
  it("rejects a proof for another file or a changed proof", () => {
    const other = hashDocument(new TextEncoder().encode("the agreement."));
    expect(checkProof(proof, other, [rec()])).toEqual({ valid: false, onChain: null });
    const changed = { ...proof, signature: proof.signature.replace(/^./, (c) => (c === "A" ? "B" : "A")) };
    expect(checkProof(changed, docHash, [rec()]).valid).toBe(false);
  });
});

/** An `Attestation` struct as the records contract returns it. */
function attestationScVal(keyHashBytes: Uint8Array | null, revoked = 0, signer = VAULT): xdr.ScVal {
  const entry = (k: string, v: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: v });
  return xdr.ScVal.scvMap([
    entry("key_hash", keyHashBytes ? xdr.ScVal.scvBytes(keyHashBytes) : xdr.ScVal.scvVoid()),
    entry("ledger", xdr.ScVal.scvU32(4321)),
    entry("revoked_ledger", xdr.ScVal.scvU32(revoked)),
    entry("signer", nativeToScVal(signer, { type: "address" })),
    entry("timestamp", nativeToScVal(1_765_600_000n, { type: "u64" })),
  ]);
}

describe("records contract replies", () => {
  it("converts attestations(document) into records", () => {
    const raw = scValToNative(
      xdr.ScVal.scvVec([attestationScVal(new Uint8Array(32).fill(3)), attestationScVal(null, 4400, TREASURY)]),
    );
    expect(toAttestations(raw)).toEqual([
      { signer: VAULT, ledger: 4321, timestamp: 1_765_600_000, keyHash: "03".repeat(32), revokedLedger: 0 },
      { signer: TREASURY, ledger: 4321, timestamp: 1_765_600_000, keyHash: null, revokedLedger: 4400 },
    ]);
    expect(toAttestations(scValToNative(xdr.ScVal.scvVec([])))).toEqual([]);
  });
  it("rejects replies of the wrong shape", () => {
    expect(() => toAttestations({})).toThrow(/unexpected reply/);
    expect(() => toAttestations(scValToNative(xdr.ScVal.scvVec([attestationScVal(new Uint8Array(31))])))).toThrow();
    expect(() => toAttestations([{ ...rec(), signer: "nope" }])).toThrow();
    expect(() => toAttestations([{ signer: VAULT, ledger: -1, timestamp: 1n, key_hash: null, revoked_ledger: 0 }])).toThrow();
  });
  it("checks records that came from the Kikko service", () => {
    expect(checkServiceAttestations([rec({ keyHash: KEY.toUpperCase() })])).toEqual([rec()]);
    expect(checkServiceAttestations([rec({ keyHash: null })])[0].keyHash).toBeNull();
    expect(() => checkServiceAttestations([rec({ keyHash: "xyz" })])).toThrow();
    expect(() => checkServiceAttestations(null)).toThrow();
  });
  it("refuses to look up something that is not a fingerprint", async () => {
    await expect(lookupDocument("xyz")).rejects.toThrow(/fingerprint|not available/);
  });
});
