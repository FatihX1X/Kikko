import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import express from "express";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { decodeAgentKey, encodeAgentKey, generateAgentSeed } from "@kikko/sdk";
import { mcpRoutes } from "../src/mcp.js";
import { Sealer } from "../src/seal.js";
import type { Relayer } from "../src/relayer.js";
import { LocalShared } from "../src/store.js";

const VAULT = "CCR436IPWAZBQZUQGCLTP43CHP7Y2WHLCHDJ6ZJOO4LHOT5EAYC7QKDE";
const KEY = encodeAgentKey(VAULT, generateAgentSeed());
const AGENT_ID = decodeAgentKey(KEY).id;
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";

// Just what the sign-in and a price lookup need.
const fakeRelayer = {
  agents: async () => ({
    vault: VAULT,
    latestLedger: 1000,
    agents: [{ id: AGENT_ID, limits: [], recipients: [], periodLedgers: 17280, expiresLedger: 1000 + 17280 * 30, periodStart: 0, expired: false }],
  }),
  info: () => ({ tokens: { XLM: "CX", USDC: "CU" } }),
  account: async () => ({ address: VAULT, exists: true, balances: { XLM: "1000000000", USDC: "0", EURC: "0" } }),
  prices: async () => ({ prices: { XLM: "120900000000000000", USDC: "1000000000000000000" }, updated: {} }),
  shared: new LocalShared(),
} as unknown as Relayer;

let server: Server;
let base = "";

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(mcpRoutes(fakeRelayer, { secret: randomBytes(32), appUrl: "http://wallet.test" }));
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

const post = (path: string, body: unknown, form = false) =>
  fetch(base + path, {
    method: "POST",
    headers: { "content-type": form ? "application/x-www-form-urlencoded" : "application/json" },
    body: form ? new URLSearchParams(body as Record<string, string>).toString() : JSON.stringify(body),
  });

describe("Sealer", () => {
  it("opens only its own values, for the same purpose, before they expire", () => {
    const a = new Sealer(randomBytes(32));
    const b = new Sealer(randomBytes(32));
    const s = a.seal("code", { x: 1 });
    expect(a.open("code", s)).toEqual({ x: 1 });
    expect(a.open("access", s)).toBeNull();
    expect(b.open("code", s)).toBeNull();
    expect(a.open("code", s.slice(0, -2) + "AA")).toBeNull();
    expect(a.open("code", a.seal("code", 1, -1))).toBeNull();
  });
});

describe("Kikko for Claude over one link", () => {
  it("asks for sign-in and describes how", async () => {
    const r = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain(`resource_metadata="${base}/.well-known/oauth-protected-resource"`);
    const pr = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
    expect(pr.resource).toBe(`${base}/mcp`);
    const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    expect(as.registration_endpoint).toBe(`${base}/oauth/register`);
    expect(as.code_challenge_methods_supported).toEqual(["S256"]);
  });

  it("refuses odd redirect addresses", async () => {
    for (const uri of ["http://evil.example/cb", "javascript:alert(1)", "https://x.test/cb#frag"]) {
      const r = await post("/oauth/register", { redirect_uris: [uri] });
      expect(r.status).toBe(400);
    }
    const reg = await (await post("/oauth/register", { redirect_uris: [CALLBACK], client_name: "Claude" })).json();
    const r = await fetch(
      `${base}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent("https://evil.example/cb")}&code_challenge=${"a".repeat(43)}&code_challenge_method=S256`,
      { redirect: "manual" },
    );
    expect(r.status).toBe(400);
  });

  it("never fetches a client description from a private address", async () => {
    for (const id of ["https://127.0.0.1/client.json", "https://[::1]/client.json", "https://169.254.169.254/latest", "https://localhost/client.json"]) {
      const r = await fetch(`${base}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(id)}&redirect_uri=${encodeURIComponent(CALLBACK)}`, { redirect: "manual" });
      expect(r.status, id).toBe(400);
      expect(await r.text()).toMatch(/metadata document/);
    }
  });

  it("signs in with the wallet's agent key and then serves the vault's tools", async () => {
    const reg = await (await post("/oauth/register", { redirect_uris: [CALLBACK], client_name: "Claude" })).json();
    expect(reg.client_id).toBeTruthy();

    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const auth = await fetch(
      `${base}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(reg.client_id)}&redirect_uri=${encodeURIComponent(CALLBACK)}&state=xyz&code_challenge=${challenge}&code_challenge_method=S256`,
      { redirect: "manual" },
    );
    expect(auth.status).toBe(302);
    const wallet = new URL(auth.headers.get("location")!);
    expect(wallet.origin).toBe("http://wallet.test");
    const req = new URLSearchParams(wallet.hash.split("?")[1]).get("req")!;

    const shown = await (await fetch(`${base}/oauth/request?req=${encodeURIComponent(req)}`)).json();
    expect(shown).toEqual({ clientName: "Claude", redirectHost: "claude.ai", trusted: true });

    // A key the vault does not know is refused.
    const stranger = await post("/oauth/approve", { req, agentKey: encodeAgentKey(VAULT, generateAgentSeed()) });
    expect(stranger.status).toBe(409);

    const approved = await (await post("/oauth/approve", { req, agentKey: KEY, contacts: { Mom: VAULT } })).json();
    const back = new URL(approved.redirect);
    expect(back.origin + back.pathname).toBe(CALLBACK);
    expect(back.searchParams.get("state")).toBe("xyz");
    const code = back.searchParams.get("code")!;

    const wrong = await post("/oauth/token", { grant_type: "authorization_code", code, code_verifier: "nope".repeat(11), client_id: reg.client_id }, true);
    expect(wrong.status).toBe(400);
    const tok = await (
      await post("/oauth/token", { grant_type: "authorization_code", code, code_verifier: verifier, client_id: reg.client_id, redirect_uri: CALLBACK }, true)
    ).json();
    expect(tok.token_type).toBe("Bearer");
    expect(tok.access_token).not.toContain(KEY.split(":")[2]);
    // A code works once.
    const again = await post("/oauth/token", { grant_type: "authorization_code", code, code_verifier: verifier, client_id: reg.client_id, redirect_uri: CALLBACK }, true);
    expect(again.status).toBe(400);
    expect((await again.json()).error).toBe("invalid_grant");

    const refreshed = await (await post("/oauth/token", { grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: reg.client_id }, true)).json();
    expect(refreshed.access_token).toBeTruthy();

    const client = new Client({ name: "test", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${refreshed.access_token}` } } }),
    );
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name)).toContain("kikko_swap");
    const prices = await client.callTool({ name: "kikko_prices", arguments: {} });
    expect(prices.isError).toBeFalsy();
    expect(JSON.stringify(prices.content)).toContain("Vault value: about $12.09");
    await client.close();
  });
});
