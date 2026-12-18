import { describe, expect, it } from "vitest";
import { generateMnemonic, openPhrase, PASSKEY_PRF_SALT, sealPhrase } from "../src/index.js";

const secret = (fill: number) => new Uint8Array(32).fill(fill);

describe("passkey sealing", () => {
  it("seals a phrase into 61 bytes and opens it with the same passkey secret", async () => {
    const phrase = generateMnemonic();
    const sealed = await sealPhrase(phrase, secret(1));
    expect(sealed.length).toBe(61);
    expect(sealed[0]).toBe(1);
    expect(await openPhrase(sealed, secret(1))).toBe(phrase);
    // A fresh IV each time.
    expect(await sealPhrase(phrase, secret(1))).not.toEqual(sealed);
  });

  it("refuses another passkey, a changed backup and a bad phrase", async () => {
    const sealed = await sealPhrase(generateMnemonic(), secret(1));
    await expect(openPhrase(sealed, secret(2))).rejects.toThrow(/cannot open/);
    const changed = sealed.slice();
    changed[20] ^= 1;
    await expect(openPhrase(changed, secret(1))).rejects.toThrow(/cannot open/);
    const otherVersion = sealed.slice();
    otherVersion[0] = 2;
    await expect(openPhrase(otherVersion, secret(1))).rejects.toThrow(/format/);
    await expect(sealPhrase("not a phrase", secret(1))).rejects.toThrow(/Invalid/);
    await expect(sealPhrase(generateMnemonic(), new Uint8Array(4))).rejects.toThrow(/secret/);
  });

  it("asks every passkey for the same fixed input", () => {
    expect(PASSKEY_PRF_SALT.length).toBe(32);
  });
});
