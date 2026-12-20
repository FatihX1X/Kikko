import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

/**
 * Encrypts small JSON values into URL-safe strings that only this relayer can
 * open (AES-256-GCM, key derived from the relayer's secret). The sign-in for
 * Claude keeps all of its state in such strings, so it needs no database:
 * client ids, sign-in requests, codes and tokens are all sealed.
 */
export class Sealer {
  private readonly key: Buffer;

  constructor(secret: Uint8Array) {
    if (secret.length < 32) throw new Error("Sealer secret must be at least 32 bytes");
    this.key = Buffer.from(hkdfSync("sha256", secret, "kikko", "kikko:mcp-oauth:v1", 32));
  }

  /** Seals `value` for one purpose; `ttlSeconds` (if any) makes it expire. */
  seal(purpose: string, value: unknown, ttlSeconds?: number): string {
    const body = JSON.stringify({ v: value, e: ttlSeconds ? Math.floor(Date.now() / 1000) + ttlSeconds : 0 });
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(purpose));
    const ct = Buffer.concat([cipher.update(body, "utf8"), cipher.final()]);
    return Buffer.concat([iv, ct, cipher.getAuthTag()]).toString("base64url");
  }

  /** The sealed value, or null when it is not ours, not for `purpose`, damaged or expired. */
  open<T>(purpose: string, sealed: unknown): T | null {
    if (typeof sealed !== "string" || sealed.length < 40 || sealed.length > 16_384) return null;
    try {
      const raw = Buffer.from(sealed, "base64url");
      const decipher = createDecipheriv("aes-256-gcm", this.key, raw.subarray(0, 12));
      decipher.setAAD(Buffer.from(purpose));
      decipher.setAuthTag(raw.subarray(raw.length - 16));
      const body = Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]).toString("utf8");
      const { v, e } = JSON.parse(body) as { v: T; e: number };
      if (e && e < Math.floor(Date.now() / 1000)) return null;
      return v;
    } catch {
      return null;
    }
  }
}
