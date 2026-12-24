import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Relayer } from "../src/relayer.js";
import { LocalShared } from "../src/store.js";

const relayer = {
  shared: new LocalShared(),
  prepare: async () => ({ authEntries: [], latestLedger: 1 }),
} as unknown as Relayer;

let server: Server;
let base = "";
beforeAll(async () => {
  server = createApp(relayer).listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

const post = (body: string) =>
  fetch(`${base}/api/prepare`, { method: "POST", headers: { "content-type": "application/json" }, body });

describe("API errors", () => {
  it("answers broken and oversized requests in JSON the browser may read", async () => {
    const broken = await post("{nope");
    expect(broken.status).toBe(400);
    expect(broken.headers.get("access-control-allow-origin")).toBe("*");
    expect(await broken.json()).toEqual({ error: "The request could not be read" });
    const big = await post(JSON.stringify({ action: "x".repeat(70_000) }));
    expect(big.status).toBe(413);
    expect((await big.json()).error).toMatch(/too large/);
    const path = await fetch(`${base}/api/account/%E0%A4%A`);
    expect(path.status).toBe(400);
    expect((await path.json()).error).toBeTruthy();
    expect((await post("{}")).status).toBe(200);
  });
});
