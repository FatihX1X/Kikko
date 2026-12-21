import postgres from "postgres";

/**
 * The little the stores need from Postgres: one parameterized statement at a
 * time. Every write the relayer makes is a single statement (or one SQL
 * function call), so it is atomic without client-side transactions, which
 * also keeps it working through a transaction-mode connection pooler.
 */
export interface Db {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>;
  end(): Promise<void>;
}

/**
 * Connects to `url` (e.g. a transaction pooler URL, port 6543). Prepared
 * statements are off because transaction-mode poolers do not keep them, and
 * each serverless copy holds at most two connections.
 */
export function postgresDb(url: string): Db {
  const sql = postgres(url, {
    prepare: false,
    max: 2,
    idle_timeout: 20,
    connect_timeout: 10,
    ssl: /@(localhost|127\.0\.0\.1)[:/]/.test(url) ? false : "require",
    onnotice: () => {},
  });
  return {
    async query<T>(text: string, params: unknown[] = []) {
      return (await sql.unsafe(text, params as postgres.ParameterOrJSON<never>[])) as unknown as T[];
    },
    end: () => sql.end({ timeout: 5 }),
  };
}
