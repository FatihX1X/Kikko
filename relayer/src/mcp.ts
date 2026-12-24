// Kikko for Claude over one link: a remote MCP server at /mcp with OAuth sign-in.
//
// Claude (claude.ai, Claude Desktop, the mobile app or Claude Code) is given
// the URL <relayer>/mcp. It finds the sign-in endpoints below, registers
// itself and sends the person to the Kikko wallet, where they unlock their
// vault, choose limits and press Allow. The wallet creates an agent key on the
// vault with those limits and hands it to the relayer, which seals it into the
// tokens Claude keeps. Every request then signs with that agent key, so the
// vault itself still refuses anything outside the limits, whoever asks.
//
// Nothing is stored: client ids, sign-in requests, codes and tokens are
// encrypted strings only this relayer can open (see Sealer). Only the hash of
// a used code is remembered, so a code works once.
import { createHash } from "node:crypto";
import type { NextFunction, Request, Response, Router } from "express";
import express from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer, readBody, type KikkoApi } from "@kikko/mcp/server";
import { assertEntriesMatch, decodeAgentKey, prepareAgentSignatures, type Action, type PqKeypair } from "@kikko/sdk";
import type { Relayer } from "./relayer.js";
import { Sealer } from "./seal.js";
import { publicFetch } from "./netguard.js";
import { HOUR, limit, MINUTE } from "./limits.js";

const LEDGER_SECONDS = 5;
const REQUEST_TTL = 15 * 60;
const CODE_TTL = 10 * 60;
const ACCESS_TTL_MAX = 30 * 24 * 3600;
const MAX_CONTACTS = 50;

interface Client {
  /** Allowed redirect URIs. */
  r: string[];
  /** Name the client gave itself. */
  n: string;
}
interface SignInRequest {
  c: string;
  n: string;
  r: string;
  s?: string;
  cc: string;
}
interface Grant {
  /** Agent key text. */
  k: string;
  /** Address book names → addresses. */
  ct: Record<string, string>;
  /** Client id. */
  c: string;
  /** Unix seconds when the agent key expires. */
  x: number;
}
interface CodeGrant extends Grant {
  r: string;
  cc: string;
}

export interface McpOptions {
  /** Secret the sealed strings are derived from (CLAUDE_TOKEN_SECRET); never the relayer's key. */
  secret: Uint8Array;
  /** Wallet address for the Allow screen; defaults by host. */
  appUrl?: string;
  /** This relayer's public address; defaults to the request's host. */
  publicUrl?: string;
}

class OAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

/** Claude's own sign-in callback hosts, shown as trusted on the Allow screen. */
const CLAUDE_HOSTS = new Set(["claude.ai", "claude.com", "www.claude.ai", "www.claude.com"]);
const isLoopback = (host: string) => host === "localhost" || host === "127.0.0.1" || host === "[::1]";

function checkRedirect(uri: unknown): string {
  if (typeof uri !== "string" || uri.length > 500) throw new OAuthError("invalid_redirect_uri", "Bad redirect_uri");
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    throw new OAuthError("invalid_redirect_uri", "Bad redirect_uri");
  }
  if (u.hash) throw new OAuthError("invalid_redirect_uri", "redirect_uri may not have a fragment");
  if (u.protocol === "https:") return uri;
  if (u.protocol === "http:" && isLoopback(u.hostname)) return uri;
  throw new OAuthError("invalid_redirect_uri", "redirect_uri must use https (or http on localhost)");
}

/** Exact match, except that a loopback redirect may use any port (RFC 8252). */
function redirectAllowed(allowed: string[], uri: string): boolean {
  if (allowed.includes(uri)) return true;
  const u = new URL(uri);
  if (u.protocol !== "http:" || !isLoopback(u.hostname)) return false;
  return allowed.some((a) => {
    const b = new URL(a);
    return b.protocol === "http:" && isLoopback(b.hostname) && b.pathname === u.pathname;
  });
}

const s256 = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

/** The parts of the relayer the MCP tools use, called in-process. */
function relayerApi(relayer: Relayer): KikkoApi {
  return {
    info: async () => relayer.info(),
    account: (a) => relayer.account(a),
    activity: async (a, limit) => relayer.activity(a, limit ?? 25),
    agents: (v) => relayer.agents(v),
    plans: (v) => relayer.plans(v),
    swapQuote: (tokenIn, tokenOut, amountIn) => relayer.swapQuote(tokenIn, tokenOut, amountIn),
    swapPool: (pair, account) => relayer.swapPool(pair, account),
    depositQuote: (pair, a, b) => relayer.depositQuote(pair, a, b),
    prices: () => relayer.prices(),
    prepare: (a) => relayer.prepare(a),
    async executeAsAgent(action: Action, vault: string, agent: PqKeypair, passphrase: string) {
      const prep = await relayer.prepare(action);
      const { tokens, records, pools } = relayer.info();
      assertEntriesMatch(prep.authEntries, action, { tokens, records, pools });
      const signed = await prepareAgentSignatures(prep, vault, agent, passphrase);
      return relayer.submit(action, signed);
    },
  };
}

export function mcpRoutes(relayer: Relayer, o: McpOptions): Router {
  const sealer = new Sealer(o.secret);
  const api = relayerApi(relayer);
  const router = express.Router();
  router.use(express.urlencoded({ extended: false, limit: "16kb" }));

  // The person's own browser opens these; authorize may also fetch a client's description.
  const browserLimit = limit(relayer, "oauth", [60, MINUTE], [6_000, HOUR]);
  // Claude's servers call these for everyone, from few addresses.
  const clientLimit = limit(relayer, "oauth-client", [300, MINUTE]);

  const base = (req: Request) => {
    if (o.publicUrl) return o.publicUrl.replace(/\/+$/, "");
    const host = req.get("host") ?? "localhost";
    const proto = String(req.get("x-forwarded-proto") ?? req.protocol).split(",")[0].trim();
    return `${isLoopback(host.split(":")[0]) ? "http" : proto === "http" ? "http" : "https"}://${host}`;
  };
  const appUrl = (req: Request) =>
    (o.appUrl ?? (isLoopback((req.get("host") ?? "").split(":")[0]) ? "http://localhost:5173" : "https://kikko-xi.vercel.app")).replace(
      /\/+$/,
      "",
    );

  const oauthError = (res: Response, e: unknown) => {
    if (e instanceof OAuthError) return res.status(e.status).json({ error: e.code, error_description: e.message });
    console.error("[mcp] oauth:", e);
    return res.status(500).json({ error: "server_error", error_description: "Something went wrong" });
  };

  async function resolveClient(clientId: unknown): Promise<Client> {
    if (typeof clientId !== "string" || !clientId) throw new OAuthError("invalid_client", "client_id is missing");
    // A client id metadata document: the id is an https URL that describes the client.
    if (clientId.startsWith("https://")) {
      let doc: { client_id?: string; redirect_uris?: unknown; client_name?: unknown };
      try {
        const r = await publicFetch(new URL(clientId), { headers: { accept: "application/json" } }, 5_000);
        if (!r.ok) throw new Error(String(r.status));
        doc = JSON.parse(await readBody(r)) as typeof doc;
      } catch {
        throw new OAuthError("invalid_client", "Could not read the client's metadata document");
      }
      if (doc?.client_id !== clientId || !Array.isArray(doc.redirect_uris)) {
        throw new OAuthError("invalid_client", "The client's metadata document does not match");
      }
      return {
        r: doc.redirect_uris.slice(0, 10).map(checkRedirect),
        n: typeof doc.client_name === "string" ? doc.client_name.slice(0, 80) : new URL(clientId).host,
      };
    }
    const c = sealer.open<Client>("client", clientId);
    if (!c) throw new OAuthError("invalid_client", "Unknown client_id; register again");
    return c;
  }

  // ---- discovery -------------------------------------------------------

  const resourceMetadata = (req: Request, res: Response) =>
    res.json({
      resource: `${base(req)}/mcp`,
      authorization_servers: [base(req)],
      scopes_supported: ["vault"],
      bearer_methods_supported: ["header"],
      resource_name: "Kikko",
      resource_documentation: `${appUrl(req)}/#/claude`,
    });
  router.get(["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"], resourceMetadata);

  const serverMetadata = (req: Request, res: Response) => {
    const b = base(req);
    res.json({
      issuer: b,
      authorization_endpoint: `${b}/oauth/authorize`,
      token_endpoint: `${b}/oauth/token`,
      registration_endpoint: `${b}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["vault"],
      client_id_metadata_document_supported: true,
      service_documentation: `${appUrl(req)}/#/claude`,
    });
  };
  router.get(
    ["/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/mcp", "/.well-known/openid-configuration"],
    serverMetadata,
  );

  // ---- dynamic client registration --------------------------------------

  router.post("/oauth/register", clientLimit, (req, res) => {
    try {
      const uris = req.body?.redirect_uris;
      if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10) {
        throw new OAuthError("invalid_redirect_uri", "Give 1 to 10 redirect_uris");
      }
      const client: Client = {
        r: uris.map(checkRedirect),
        n: typeof req.body?.client_name === "string" && req.body.client_name.trim() ? req.body.client_name.trim().slice(0, 80) : "An app",
      };
      res.status(201).json({
        client_id: sealer.seal("client", client),
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: client.n,
        redirect_uris: client.r,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        scope: "vault",
      });
    } catch (e) {
      oauthError(res, e);
    }
  });

  // ---- authorization: hand over to the wallet's Allow screen --------------

  router.get("/oauth/authorize", browserLimit, async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    let client: Client;
    let redirect: string;
    try {
      client = await resolveClient(q.client_id);
      redirect = checkRedirect(q.redirect_uri ?? (client.r.length === 1 ? client.r[0] : undefined));
      if (!redirectAllowed(client.r, redirect)) throw new OAuthError("invalid_request", "redirect_uri is not registered for this client");
    } catch (e) {
      // Never redirect to an address we could not check.
      return res
        .status(400)
        .type("text/plain")
        .send(`Kikko could not start the sign-in: ${e instanceof Error ? e.message : "bad request"}`);
    }
    const back = (params: Record<string, string>) => {
      const u = new URL(redirect);
      for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
      if (q.state) u.searchParams.set("state", q.state);
      u.searchParams.set("iss", base(req));
      return res.redirect(302, u.toString());
    };
    if (q.response_type !== "code") return back({ error: "unsupported_response_type" });
    if (!q.code_challenge || q.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(q.code_challenge)) {
      return back({ error: "invalid_request", error_description: "PKCE with S256 is required" });
    }
    const signIn: SignInRequest = { c: String(q.client_id), n: client.n, r: redirect, s: q.state, cc: q.code_challenge };
    const sealed = sealer.seal("request", signIn, REQUEST_TTL);
    const link = `${appUrl(req)}/#/connect?req=${encodeURIComponent(sealed)}`;
    res.redirect(302, link);
  });

  /** What the Allow screen shows about a sign-in request. */
  router.get("/oauth/request", browserLimit, (req, res) => {
    const r = sealer.open<SignInRequest>("request", req.query.req);
    if (!r) return res.status(400).json({ error: "This sign-in link has expired. Start again from Claude." });
    const host = new URL(r.r).hostname;
    res.json({ clientName: r.n, redirectHost: host, trusted: CLAUDE_HOSTS.has(host) || isLoopback(host) });
  });

  /** The person said no: where to send them back. */
  router.post("/oauth/deny", browserLimit, (req, res) => {
    const r = sealer.open<SignInRequest>("request", req.body?.req);
    if (!r) return res.status(400).json({ error: "This sign-in link has expired." });
    const u = new URL(r.r);
    u.searchParams.set("error", "access_denied");
    if (r.s) u.searchParams.set("state", r.s);
    u.searchParams.set("iss", base(req));
    res.json({ redirect: u.toString() });
  });

  /** The wallet made the agent key: turn it into a code for the client. */
  router.post("/oauth/approve", browserLimit, async (req, res) => {
    try {
      const r = sealer.open<SignInRequest>("request", req.body?.req);
      if (!r) throw new OAuthError("invalid_request", "This sign-in link has expired. Start again from Claude.");
      const keyText = String(req.body?.agentKey ?? "");
      let key;
      try {
        key = decodeAgentKey(keyText);
      } catch {
        throw new OAuthError("invalid_request", "That is not a Kikko agent key");
      }
      const agents = await relayer.agents(key.vault);
      const agent = agents.agents.find((a) => a.id === key.id);
      if (!agent) throw new OAuthError("not_ready", "The key is not on your vault yet. Try again in a few seconds.", 409);
      if (agent.expired) throw new OAuthError("invalid_request", "That agent key has expired");
      const expires = Math.floor(Date.now() / 1000) + (agent.expiresLedger - agents.latestLedger) * LEDGER_SECONDS;
      const contacts: Record<string, string> = {};
      const raw = req.body?.contacts;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        for (const [name, addr] of Object.entries(raw).slice(0, MAX_CONTACTS)) {
          if (typeof addr === "string" && addr.length <= 56 && name.length <= 60) contacts[name] = addr;
        }
      }
      const code: CodeGrant = { k: keyText.trim(), ct: contacts, c: r.c, x: expires, r: r.r, cc: r.cc };
      const u = new URL(r.r);
      u.searchParams.set("code", sealer.seal("code", code, CODE_TTL));
      if (r.s) u.searchParams.set("state", r.s);
      u.searchParams.set("iss", base(req));
      res.json({ redirect: u.toString() });
    } catch (e) {
      if (e instanceof OAuthError) return res.status(e.status).json({ error: e.message, code: e.code });
      res.status(502).json({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  // ---- tokens --------------------------------------------------------------

  const issue = (res: Response, g: Grant) => {
    const now = Math.floor(Date.now() / 1000);
    const left = g.x - now;
    if (left <= 60) throw new OAuthError("invalid_grant", "The agent key behind this connection has expired. Connect again.");
    const accessTtl = Math.min(left, ACCESS_TTL_MAX);
    const grant: Grant = { k: g.k, ct: g.ct, c: g.c, x: g.x };
    res.setHeader("cache-control", "no-store");
    res.json({
      access_token: sealer.seal("access", grant, accessTtl),
      token_type: "Bearer",
      expires_in: accessTtl,
      refresh_token: sealer.seal("refresh", grant, left),
      scope: "vault",
    });
  };

  router.post("/oauth/token", clientLimit, async (req, res) => {
    try {
      const b = (req.body ?? {}) as Record<string, string | undefined>;
      if (b.grant_type === "authorization_code") {
        const g = sealer.open<CodeGrant>("code", b.code);
        if (!g) throw new OAuthError("invalid_grant", "The code is invalid or has expired");
        if (b.client_id && b.client_id !== g.c) throw new OAuthError("invalid_grant", "The code was issued to another client");
        if (b.redirect_uri && b.redirect_uri !== g.r) throw new OAuthError("invalid_grant", "redirect_uri does not match");
        if (!b.code_verifier || s256(b.code_verifier) !== g.cc) throw new OAuthError("invalid_grant", "PKCE check failed");
        // A code works once: counted by its hash for as long as it could be used.
        if (!(await relayer.shared.hit(`oauth-code:${s256(b.code!)}`, 1, CODE_TTL * 1000))) {
          throw new OAuthError("invalid_grant", "This code was already used. Connect again.");
        }
        return issue(res, g);
      }
      if (b.grant_type === "refresh_token") {
        const g = sealer.open<Grant>("refresh", b.refresh_token);
        if (!g) throw new OAuthError("invalid_grant", "The refresh token is invalid or has expired");
        if (b.client_id && b.client_id !== g.c) throw new OAuthError("invalid_grant", "The token was issued to another client");
        return issue(res, g);
      }
      throw new OAuthError("unsupported_grant_type", "Use authorization_code or refresh_token");
    } catch (e) {
      oauthError(res, e);
    }
  });

  // ---- the MCP endpoint ----------------------------------------------------

  const unauthorized = (req: Request, res: Response, message: string) => {
    res.setHeader(
      "www-authenticate",
      `Bearer resource_metadata="${base(req)}/.well-known/oauth-protected-resource", error="invalid_token", error_description="${message}"`,
    );
    res.status(401).json({ error: "invalid_token", error_description: message });
  };

  router.post("/mcp", async (req: Request, res: Response, next: NextFunction) => {
    const auth = req.get("authorization") ?? "";
    const grant = auth.startsWith("Bearer ") ? sealer.open<Grant>("access", auth.slice(7).trim()) : null;
    if (!grant) return unauthorized(req, res, "Sign in to Kikko to use your vault");
    let key;
    try {
      key = decodeAgentKey(grant.k);
    } catch {
      return unauthorized(req, res, "Connect Kikko again");
    }
    // Shared by every relayer copy, so the limit holds however many run.
    if (!(await relayer.shared.hit(`mcp:vault:${key.vault}`, 60, 60_000))) return res.status(429).json({ error: "Too many requests for this vault, try again in a minute" });
    try {
      const server = createServer({ api, key, appUrl: appUrl(req), contacts: grant.ct, fetch: publicFetch });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      next(e);
    }
  });
  router.all("/mcp", (_req, res) => {
    res.setHeader("allow", "POST");
    res.status(405).json({ error: "Use POST" });
  });

  return router;
}
