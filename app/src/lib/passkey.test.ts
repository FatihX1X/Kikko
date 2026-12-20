import { describe, expect, it } from "vitest";
import { generateMnemonic, openPhrase, sealPhrase, encryptSecret, decryptSecret } from "@kikko/sdk";
import { passwordFromSecret } from "./passkey";

describe("quick passkey vault", () => {
  it("derives the same keystore password from the same passkey secret, and a different one otherwise", async () => {
    const a = crypto.getRandomValues(new Uint8Array(32));
    const b = crypto.getRandomValues(new Uint8Array(32));
    const pa = await passwordFromSecret(a);
    expect(pa).toBe(await passwordFromSecret(a.slice()));
    expect(pa).not.toBe(await passwordFromSecret(b));
    expect(pa).toMatch(/^[A-Za-z0-9+/]{43}=$/);
  });

  it("locks the phrase two ways with one passkey secret: sealed copy and keystore", async () => {
    const secret = crypto.getRandomValues(new Uint8Array(32));
    const phrase = generateMnemonic();
    const sealed = await sealPhrase(phrase, secret);
    const keystore = await encryptSecret(phrase, await passwordFromSecret(secret));
    expect(await openPhrase(sealed, secret)).toBe(phrase);
    expect(await decryptSecret(keystore, await passwordFromSecret(secret))).toBe(phrase);
    await expect(decryptSecret(keystore, await passwordFromSecret(crypto.getRandomValues(new Uint8Array(32))))).rejects.toThrow();
  });
});
