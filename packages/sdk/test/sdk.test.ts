import { describe, expect, it } from "vitest";
import { Address, Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import {
  authPayload,
  decryptSecret,
  describeAuthEntries,
  describeInvocation,
  prepareSignatures,
  encryptSecret,
  entrySigner,
  fromStroops,
  generateMnemonic,
  keypairFromMnemonic,
  PUBLIC_KEY_LEN,
  signAuthEntry,
  SIGNATURE_LEN,
  toStroops,
  validateMnemonic,
  verifyPayload,
} from "../src/index.js";

const PASSPHRASE = "Test SDF Network ; September 2015";
const ACCOUNT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

function sampleEntry(): xdr.SorobanAuthorizationEntry {
  const to = Keypair.random().publicKey();
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({
        address: new Address(ACCOUNT).toScAddress(),
        nonce: 42n,
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(ACCOUNT).toScAddress(),
          functionName: "transfer",
          args: [
            nativeToScVal(ACCOUNT, { type: "address" }),
            nativeToScVal(to, { type: "address" }),
            nativeToScVal(10n, { type: "i128" }),
          ],
        }),
      ),
      subInvocations: [],
    }),
  });
}

describe("keys", () => {
  it("generates valid 24-word phrases", () => {
    const m = generateMnemonic();
    expect(m.split(" ")).toHaveLength(24);
    expect(validateMnemonic(m)).toBe(true);
    expect(validateMnemonic(m.split(" ").slice(0, 12).join(" "))).toBe(false);
  });

  it("derives the same key from the same phrase", () => {
    const m = generateMnemonic();
    const a = keypairFromMnemonic(m);
    const b = keypairFromMnemonic(`  ${m.toUpperCase()}  `);
    expect(a.publicKey).toHaveLength(PUBLIC_KEY_LEN);
    expect(b.publicKey).toEqual(a.publicKey);
    expect(keypairFromMnemonic(generateMnemonic()).publicKey).not.toEqual(a.publicKey);
  });
});

describe("auth entries", () => {
  it("signs an entry so the payload verifies under the account key", async () => {
    const kp = keypairFromMnemonic(generateMnemonic());
    const entry = sampleEntry();
    const signed = await signAuthEntry(entry, kp.secretKey, 1234, PASSPHRASE);

    const creds = signed.credentials;
    if (creds.type !== "sorobanCredentialsAddressV2") throw new Error(creds.type);
    expect(creds.addressV2.signatureExpirationLedger).toBe(1234);
    const sig = creds.addressV2.signature;
    if (sig.type !== "scvBytes") throw new Error(sig.type);
    const signature = Uint8Array.from(sig.bytes.value);
    expect(signature).toHaveLength(SIGNATURE_LEN);
    expect(verifyPayload(signature, authPayload(signed, 1234, PASSPHRASE), kp.publicKey)).toBe(true);
    // A different expiration or network gives a different payload.
    expect(verifyPayload(signature, authPayload(signed, 1235, PASSPHRASE), kp.publicKey)).toBe(false);
    expect(verifyPayload(signature, authPayload(signed, 1234, "other"), kp.publicKey)).toBe(false);
    // The input entry is not modified.
    expect(entry.credentials.type === "sorobanCredentialsAddressV2" && entry.credentials.addressV2.signature.type).toBe("scvVoid");
  });

  it("prepareSignatures refuses entries for another address", async () => {
    const kp = keypairFromMnemonic(generateMnemonic());
    const prep = { authEntries: [sampleEntry().toXdr("base64")], latestLedger: 100 };
    const signed = await prepareSignatures(prep, ACCOUNT, kp, PASSPHRASE);
    expect(describeAuthEntries(signed)[0].fn).toBe("transfer");
    await expect(
      prepareSignatures(prep, Keypair.random().publicKey(), kp, PASSPHRASE),
    ).rejects.toThrow("unexpected address");
  });

  it("reports the signer and describes the invocation", () => {
    const entry = sampleEntry();
    expect(entrySigner(entry)).toBe(ACCOUNT);
    const d = describeInvocation(entry.rootInvocation);
    expect(d.fn).toBe("transfer");
    expect(d.args[2]).toBe(10n);
  });
});

describe("keystore", () => {
  it("round-trips and rejects a wrong password", async () => {
    const store = await encryptSecret("secret words", "hunter22");
    expect(await decryptSecret(store, "hunter22")).toBe("secret words");
    await expect(decryptSecret(store, "nope")).rejects.toThrow("Wrong password");
  }, 30_000);
});

describe("amounts", () => {
  it("converts both ways", () => {
    expect(toStroops("12.5")).toBe("125000000");
    expect(toStroops("0.0000001")).toBe("1");
    expect(fromStroops("125000000")).toBe("12.5");
    expect(fromStroops("10000000")).toBe("1");
    expect(() => toStroops("1.00000001")).toThrow();
    expect(() => toStroops("-1")).toThrow();
  });
});
