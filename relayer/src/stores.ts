import { postgresDb } from "./db.js";
import { pgStores } from "./pg.js";
import { localStores } from "./relayer.js";
import type { Stores } from "./store.js";

/**
 * The stores to run with: the shared database when DATABASE_URL is set
 * (needed whenever more than one relayer copy runs, as on a serverless host),
 * otherwise files for a single process.
 */
export function storesFromEnv(factory: string, files: { activity: string | null; proposals: string | null }): Stores {
  const url = process.env.DATABASE_URL?.trim();
  if (url) {
    console.log("[relayer] using the shared database");
    return pgStores(postgresDb(url), factory);
  }
  return localStores(factory, files.activity, files.proposals);
}
