import express, { type NextFunction, type Request, type Response } from "express";
import { HOUR, limit, MINUTE } from "./limits.js";
import { BadRequest, Relayer } from "./relayer.js";
import { mcpRoutes, type McpOptions } from "./mcp.js";
import { RejectedError, RetryableError } from "./stellar.js";
import { X402_HEADERS } from "@kikko/sdk";

/** `mcp` turns on Kikko for Claude at /mcp, with its sign-in. */
export function createApp(relayer: Relayer, opts: { mcp?: McpOptions } = {}) {
  const app = express();
  // Only trust X-Forwarded-For from a known number of proxies in front of us;
  // trusting it blindly would let any client pick its own IP.
  const hops = Number(process.env.TRUST_PROXY_HOPS ?? 0);
  app.set("trust proxy", Number.isInteger(hops) && hops > 0 ? hops : false);

  // Writes spend sponsor fees: tight per client plus a global ceiling.
  const deployLimit = limit(relayer, "deploy", [5, MINUTE], [300, HOUR]);
  const submitLimit = limit(relayer, "submit", [20, MINUTE], [2_000, HOUR]);
  const proposeLimit = limit(relayer, "propose", [10, MINUTE], [1_000, HOUR]);
  // Reads only cost RPC capacity.
  const readLimit = limit(relayer, "read", [120, MINUTE]);
  // Anyone may ask for due payments to be made; it only does what vaults already allow.
  const keeperLimit = limit(relayer, "keeper", [2, MINUTE], [120, HOUR]);
  // Calls to any contract, so they can cost more than Kikko's own actions.
  const appLimit = limit(relayer, "apps", [10, MINUTE], [300, HOUR]);
  // x402 checks only simulate; settling spends fees like a submit.
  const verifyLimit = limit(relayer, "x402-verify", [60, MINUTE], [6_000, HOUR]);
  app.use((req, res, next) => {
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader(
      "access-control-allow-headers",
      "content-type, authorization, mcp-protocol-version, mcp-session-id, payment-signature",
    );
    res.setHeader("access-control-allow-methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader("access-control-expose-headers", "www-authenticate, mcp-session-id, payment-required, payment-response");
    if (req.method === "OPTIONS") return res.sendStatus(204);
    next();
  });
  app.use(express.json({ limit: "64kb" }));

  const handle =
    (fn: (req: Request) => Promise<unknown> | unknown) =>
    async (req: Request, res: Response) => {
      try {
        res.json(await fn(req));
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        const status =
          e instanceof BadRequest || e instanceof RejectedError ? 400 : e instanceof RetryableError ? 503 : 502;
        if (status !== 400) console.error(`[relayer] ${req.method} ${req.path}:`, message);
        res.status(status).json({ error: message });
      }
    };

  app.get("/api/info", handle(() => relayer.info()));
  app.get("/api/health", readLimit, handle(() => relayer.health()));
  app.get("/api/account/:address", readLimit, handle((req) => relayer.account(String(req.params.address))));
  app.get(
    "/api/activity/:address",
    readLimit,
    handle((req) => relayer.activity(String(req.params.address), Number(req.query.limit ?? 25))),
  );
  app.get(
    "/api/lookup/:keyHash",
    readLimit,
    handle(async (req) => ({ address: await relayer.lookup(String(req.params.keyHash)) })),
  );
  app.get("/api/legacy/:keyHash", readLimit, handle((req) => relayer.legacyVaults(String(req.params.keyHash))));
  app.post("/api/deploy", deployLimit, handle((req) => relayer.deploy(req.body?.publicKey)));
  app.get("/api/agents/:vault", readLimit, handle((req) => relayer.agents(String(req.params.vault))));
  app.get("/api/vault/:vault/security", readLimit, handle((req) => relayer.security(String(req.params.vault))));
  app.get("/api/release", readLimit, handle(() => relayer.release()));
  app.get("/api/vault/:vault/backup", readLimit, handle((req) => relayer.backup(String(req.params.vault))));
  app.get("/api/vault/:vault/plans", readLimit, handle((req) => relayer.plans(String(req.params.vault))));
  // GET for the scheduled job, POST for apps.
  app.get("/api/keeper", keeperLimit, handle(() => relayer.runKeeper()));
  app.post("/api/keeper", keeperLimit, handle(() => relayer.runKeeper()));
  app.post("/api/vault/run", submitLimit, handle((req) => relayer.runOpen(req.body?.call)));
  app.post(
    "/api/treasury/deploy",
    deployLimit,
    handle((req) => relayer.deployTreasury(req.body?.signers, req.body?.threshold, req.body?.salt)),
  );
  app.get("/api/treasury/:address", readLimit, handle((req) => relayer.treasury(String(req.params.address))));
  app.get("/api/treasuries/:keyHash", readLimit, handle((req) => relayer.treasuriesOf(String(req.params.keyHash))));
  app.get(
    "/api/proposals",
    readLimit,
    handle(async (req) => ({ proposals: await relayer.proposalList(String(req.query.treasury ?? "")) })),
  );
  app.get("/api/proposals/:id", readLimit, handle((req) => relayer.proposal(String(req.params.id))));
  app.post("/api/proposals", proposeLimit, handle((req) => relayer.propose(req.body?.action)));
  app.post(
    "/api/proposals/:id/approve",
    submitLimit,
    handle((req) => relayer.approve(String(req.params.id), req.body)),
  );
  app.post("/api/proposals/:id/execute", submitLimit, handle((req) => relayer.executeProposal(String(req.params.id))));
  app.get(
    "/api/swap/quote",
    readLimit,
    handle((req) => relayer.swapQuote(req.query.tokenIn, req.query.tokenOut, req.query.amountIn)),
  );
  app.get("/api/prices", readLimit, handle(() => relayer.prices()));
  app.get("/api/swap/pool", readLimit, handle((req) => relayer.swapPool(req.query.pair, req.query.account)));
  app.get("/api/swap/shares", readLimit, handle((req) => relayer.poolShares(req.query.account)));
  app.get(
    "/api/swap/deposit-quote",
    readLimit,
    handle((req) => relayer.depositQuote(req.query.pair, req.query.a, req.query.b)),
  );
  app.get("/api/records/:document", readLimit, handle((req) => relayer.documentRecords(String(req.params.document))));
  app.post("/api/prepare", readLimit, handle((req) => relayer.prepare(req.body?.action)));
  app.post(
    "/api/submit",
    submitLimit,
    handle((req) => relayer.submit(req.body?.action, req.body?.authEntries)),
  );
  // A call a vault approved in another web app.
  app.post("/api/apps/submit", appLimit, handle((req) => relayer.apps.submit(req.body?.func, req.body?.authEntries)));
  // x402: a facilitator for payments from Kikko vaults, and a paid demo resource.
  app.get("/x402/supported", readLimit, handle(() => relayer.x402.supported()));
  app.post("/x402/verify", verifyLimit, handle((req) => relayer.x402.verify(req.body)));
  app.post("/x402/settle", submitLimit, handle((req) => relayer.x402.settle(req.body)));
  app.get(
    "/x402/demo",
    (req, res, next) => (req.get(X402_HEADERS.payment) ? submitLimit : readLimit)(req, res, next),
    async (req, res) => {
      try {
        const host = req.get("host") ?? "localhost";
        const base = opts.mcp?.publicUrl?.replace(/\/+$/, "") ?? `${/^(localhost|127\.0\.0\.1)(:|$)/.test(host) ? "http" : "https"}://${host}`;
        const reply = await relayer.x402Demo(req.get(X402_HEADERS.payment), `${base}/x402/demo`);
        res.status(reply.status).set(reply.headers).json(reply.body);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        res.status(e instanceof BadRequest ? 404 : 502).json({ error: message });
      }
    },
  );
  if (opts.mcp) app.use(mcpRoutes(relayer, opts.mcp));
  app.use((_req, res) => res.status(404).json({ error: "Not found" }));
  // Anything thrown on the way, such as a body that is not JSON: answered in JSON like the rest.
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    const status = Number((err as { status?: unknown })?.status);
    if (status === 413) return res.status(413).json({ error: "That request is too large" });
    if (status >= 400 && status < 500) return res.status(400).json({ error: "The request could not be read" });
    console.error(`[relayer] ${req.method} ${req.path}:`, err instanceof Error ? err.message : err);
    res.status(500).json({ error: "Something went wrong" });
  });
  return app;
}
