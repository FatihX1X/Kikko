import { describe, expect, it } from "vitest";
import { hashDocument, keypairFromSeed, verifyDocumentProof, toHex } from "@kikko/sdk";
import { hashFile, makeProofJson, ownActiveAttestation, parseProof, proofFileName } from "./records";
import { VAULT } from "./entries.testutil";

describe("records helpers", () => {
  it("hashes a file with SHA-256", async () => {
    const bytes = new TextEncoder().encode("hello");
    const h = await hashFile(new File([bytes], "a.txt"));
    expect(h.hex).toBe(toHex(hashDocument(bytes)));
    expect(h.name).toBe("a.txt");
  });
  it("makes a proof that verifies for the file and not for another", async () => {
    const kp = keypairFromSeed(new Uint8Array(32).fill(4));
    const h = await hashFile(new File([new TextEncoder().encode("x")], "x.pdf"));
    const proof = parseProof(makeProofJson(h.bytes, kp, VAULT));
    expect(proof).not.toBeNull();
    expect(verifyDocumentProof(proof!, h.bytes)).toBe(true);
    const other = await hashFile(new File([new TextEncoder().encode("y")], "y.pdf"));
    expect(verifyDocumentProof(proof!, other.bytes)).toBe(false);
    expect(verifyDocumentProof({ ...proof!, document: other.hex }, other.bytes)).toBe(false);
  });
  it("handles junk proof files", () => {
    expect(parseProof("not json")).toBeNull();
    expect(verifyDocumentProof(parseProof("{}")!)).toBe(false);
  });
  it("names proof files safely", () => {
    expect(proofFileName("a/b:c.pdf")).toBe("a_b_c.pdf.kikko-proof.json");
  });
  it("finds your standing signature only", () => {
    const base = { ledger: 1, timestamp: 1, keyHash: null };
    expect(ownActiveAttestation([{ ...base, signer: VAULT, revokedLedger: 5 }], VAULT)).toBeUndefined();
    expect(ownActiveAttestation([{ ...base, signer: VAULT, revokedLedger: 0 }], VAULT)).toBeDefined();
  });
});
