import type { NextFunction, Request, Response } from "express";
import type { Shared } from "./store.js";

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;

export type Window = [max: number, windowMs: number];

/**
 * Request limits. Counted in the shared store, so they hold across every
 * relayer copy; counting never blocks a request when the store is down.
 */
export function limit(relayer: { shared: Shared }, name: string, perIp: Window, global?: Window) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!(await relayer.shared.hit(`${name}:ip:${req.ip ?? "unknown"}`, ...perIp))) {
        return res.status(429).json({ error: "Too many requests, try again in a minute" });
      }
      if (global && !(await relayer.shared.hit(`${name}:all`, ...global))) {
        return res.status(503).json({ error: "Kikko is busy right now, try again in a few minutes" });
      }
    } catch (e) {
      console.error(`[relayer] request counter: ${(e as Error).message}`);
    }
    next();
  };
}
