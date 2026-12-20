import express, { type NextFunction, type Request, type Response } from "express";
import { BadRequest, Relayer } from "./relayer.js";
import { mcpRoutes, type McpOptions } from "./mcp.js";
import { RejectedError, RetryableError } from "./stellar.js";

/**
 * Fixed-window request counter. Expired windows are swept every minute, so
 * memory stays bounded by the number of clients seen in one window.
 */
class Limiter {
  private hits = new Map<string, { count: number; reset: number }>();
  private nextSweep = 0;

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}

  /** Counts one hit; false once `key` is over the limit for this window. */
  take(key: string): boolean {
    const now = Date.now();
    if (now > this.nextSweep) {
      for (const [k, v] of this.hits) if (v.reset <= now) this.hits.delete(k);
      this.nextSweep = now + 60_000;
    }
    const h = this.hits.get(key);
    if (!h || h.reset <= now) {
      this.hits.set(key, { count: 1, reset: now + this.windowMs });
      return true;
    }
    return ++h.count <= this.max;
  }
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function limit(perIp: Limiter, global?: Limiter) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!perIp.take(req.ip ?? "unknown")) {
      return res.status(429).json({ error: "Too many requests, try again in a minute" });
    }
    if (global && !global.take("all")) {
      return res.status(503).json({ error: "Kikko is busy right now, try again in a few minutes" });
    }
    next();
  };
}

/** `mcp` turns on Kikko for Claude at /mcp, with its sign-in. */
export function createApp(relayer: Relayer, opts: { mcp?: McpOptions } = {}) {
  const app = express();
  // Only trust X-Forwarded-For from a known number of proxies in front of us;
  // trusting it blindly would let any client pick its own IP.
  const hops = Number(process.env.TRUST_PROXY_HOPS ?? 0);
  app.set("trust proxy", Number.isInteger(hops) && hops > 0 ? hops : false);

  // Writes spend sponsor fees: tight per client plus a global ceiling.
  const deployLimit = limit(new Limiter(5, MINUTE), new Limiter(300, HOUR));
  const submitLimit = limit(new Limiter(20, MINUTE), new Limiter(2_000, HOUR));
  const proposeLimit = limit(new Limiter(10, MINUTE), new Limiter(1_000, HOUR));
  // Reads only cost RPC capacity.
  const readLimit = limit(new Limiter(120, MINUTE));
  // Anyone may ask for due payments to be made; it only does what vaults already allow.
  const keeperLimit = limit(new Limiter(2, MINUTE), new Limiter(120, HOUR));
  app.use(express.json({ limit: "64kb" }));
  app.use((req, res, next) => {
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-headers", "content-type, authorization, mcp-protocol-version, mcp-session-id");
    res.setHeader("access-control-allow-methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader("access-control-expose-headers", "www-authenticate, mcp-session-id");
    if (req.method === "OPTIONS") return res.sendStatus(204);
    next();
  });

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
    handle((req) => ({ proposals: relayer.proposalList(String(req.query.treasury ?? "")) })),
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
    handle((req) => relayer.swapQuote(req.query.tokenIn, req.query.amountIn)),
  );
  app.get("/api/prices", readLimit, handle(() => relayer.prices()));
  app.get("/api/swap/pool", readLimit, handle((req) => relayer.swapPool(req.query.account)));
  app.get(
    "/api/swap/deposit-quote",
    readLimit,
    handle((req) => relayer.depositQuote(req.query.xlm, req.query.usdc)),
  );
  app.get("/api/records/:document", readLimit, handle((req) => relayer.documentRecords(String(req.params.document))));
  app.post("/api/prepare", readLimit, handle((req) => relayer.prepare(req.body?.action)));
  app.post(
    "/api/submit",
    submitLimit,
    handle((req) => relayer.submit(req.body?.action, req.body?.authEntries)),
  );
  if (opts.mcp) app.use(mcpRoutes(relayer, opts.mcp));
  app.use((_req, res) => res.status(404).json({ error: "Not found" }));
  return app;
}
