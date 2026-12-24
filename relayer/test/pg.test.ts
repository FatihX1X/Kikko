import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Address, Keypair, nativeToScVal, StrKey, xdr } from "@stellar/stellar-sdk";
import { keyHash, keypairFromSeed, signTreasuryApproval, toHex, type Action, type ActivityItem } from "@kikko/sdk";
import { FACTORY_CURSOR, transferCursor } from "../src/activity.js";
import type { Deployment } from "../src/config.js";
import type { Db } from "../src/db.js";
import { PgActivity, PgPayments, PgProposals, PgShared, pgStores } from "../src/pg.js";
import { STALE_RUN_ERROR } from "../src/proposals.js";
import { Relayer } from "../src/relayer.js";

// The real schema on an in-process Postgres.
const SCHEMA = readFileSync(fileURLToPath(new URL("../db/schema.sql", import.meta.url)), "utf8");
let pg: PGlite;
let db: Db;

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(SCHEMA);
  db = {
    async query<T>(text: string, params: unknown[] = []) {
      return (await pg.query<T>(text, params)).rows;
    },
    end: async () => {},
  };
});
afterAll(() => pg.close());
// Each test starts from empty tables.
beforeEach(() =>
  pg.exec(
    'truncate kikko.vaults, kikko.activity, kikko.treasury_members, kikko.state, kikko.leases, kikko.rate_limits, kikko.proposals, kikko.x402_payments',
  ),
);

const PASSPHRASE = "Test SDF Network ; September 2015";
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const TREASURY = StrKey.encodeContract(Buffer.alloc(32, 9));
const FACTORY = StrKey.encodeContract(Buffer.alloc(32, 7));

function item(id: string, ledger: number): ActivityItem {
  return { id, hash: id, ledger, time: new Date(ledger * 1000).toISOString(), kind: "in", token: "XLM", amount: "1", counterparty: null };
}

describe("activity on Postgres", () => {
  it("dedupes, orders newest first, keeps every row and lists at most 100", async () => {
    const a = new PgActivity(db, FACTORY);
    await a.add("A", item("x", 5));
    await a.addMany([
      ["A", item("y", 9)],
      ["A", item("x", 5)],
      ["B", item("z", 1)],
    ]);
    expect((await a.list("A", 10)).map((i) => i.id)).toEqual(["y", "x"]);
    expect(await a.list("A", 1)).toHaveLength(1);
    expect(await a.list("nobody", 10)).toEqual([]);
    await a.addMany(Array.from({ length: 120 }, (_, i) => ["C", item(`c${i}`, i)] as [string, ActivityItem]));
    const c = await a.list("C", 1000);
    expect(c).toHaveLength(100);
    expect(c[0].id).toBe("c119");
    expect(c[99].id).toBe("c20");
    const [kept] = await db.query<{ n: number }>("select count(*)::int as n from kikko.activity where address = 'C'");
    expect(kept.n).toBe(120);
  });

  it("knows vaults, plan vaults, treasury members and cursors", async () => {
    const a = new PgActivity(db, FACTORY);
    await a.addVault("V1");
    await a.addVault("V2");
    await a.addVault("V1");
    expect(await a.vaultsAmong(["V1", "X", "V2"])).toEqual(new Set(["V1", "V2"]));
    expect(await a.vaultsAmong([])).toEqual(new Set());
    expect((await a.vaultList(10)).sort()).toEqual(["V1", "V2"]);

    await a.setPlans("V2", true);
    await a.setPlans("V3", true);
    expect((await a.planVaults()).sort()).toEqual(["V2", "V3"]);
    await a.setPlans("V2", false);
    expect(await a.planVaults()).toEqual(["V3"]);

    await a.setMember("T1", "k1", true);
    await a.setMember("T2", "k1", true);
    await a.setMember("T1", "k2", true);
    await a.setMember("T1", "k1", false);
    expect(await a.treasuriesOf("k1")).toEqual(["T2"]);
    expect(await a.treasuriesOf("k2")).toEqual(["T1"]);

    await a.setState(FACTORY_CURSOR, "123-4");
    await a.setState(transferCursor("V1"), "555-1");
    expect(await a.getState(FACTORY_CURSOR)).toBe("123-4");
    // A new deployment follows its own factory from the start, but keeps the transfer cursor.
    const next = new PgActivity(db, StrKey.encodeContract(Buffer.alloc(32, 1)));
    expect(await next.getState(FACTORY_CURSOR)).toBeNull();
    expect(await next.getState(transferCursor("V1"))).toBe("555-1");
    await a.setState(transferCursor("V1"), null);
    expect(await next.getState(transferCursor("V1"))).toBeNull();
  });
});

describe("coordination on Postgres", () => {
  it("gives a lease to one copy at a time", async () => {
    const one = new PgShared(db);
    const two = new PgShared(db);
    expect(await one.lease("follower", 30)).toBe(true);
    expect(await two.lease("follower", 30)).toBe(false);
    // The holder renews it.
    expect(await one.lease("follower", 30)).toBe(true);
    await one.release("follower");
    expect(await two.lease("follower", 30)).toBe(true);
    expect(await one.lease("follower", 30)).toBe(false);
  });

  it("runs now-and-then jobs once per period across copies", async () => {
    const one = new PgShared(db);
    const two = new PgShared(db);
    expect(await one.every("keep-alive", 3600)).toBe(true);
    expect(await one.every("keep-alive", 3600)).toBe(false);
    expect(await two.every("keep-alive", 3600)).toBe(false);
  });

  it("counts requests across copies", async () => {
    const one = new PgShared(db);
    const two = new PgShared(db);
    expect(await one.hit("submit:ip:1.2.3.4", 3, 60_000)).toBe(true);
    expect(await two.hit("submit:ip:1.2.3.4", 3, 60_000)).toBe(true);
    expect(await one.hit("submit:ip:1.2.3.4", 3, 60_000)).toBe(true);
    expect(await two.hit("submit:ip:1.2.3.4", 3, 60_000)).toBe(false);
    expect(await one.hit("submit:ip:5.6.7.8", 3, 60_000)).toBe(true);
    expect(await one.ping()).toBe(true);
  });

  it("falls back to counting in memory when the database is down", async () => {
    const down = new PgShared({ query: async () => Promise.reject(new Error("connection refused")), end: async () => {} });
    expect(await down.hit("k", 1, 60_000)).toBe(true);
    expect(await down.hit("k", 1, 60_000)).toBe(false);
    expect(await down.ping()).toBe(false);
  });
});

describe("x402 payments on Postgres", () => {
  const rec = { id: "p1", payer: "CPAYER", payTo: "CSHOP", asset: XLM, amount: "100" };

  it("settles a payment once and answers repeats with the same result", async () => {
    const p = new PgPayments(db);
    expect(await p.begin(rec)).toBeNull();
    // A second request while the first is settling waits for it.
    expect((await p.begin(rec))?.status).toBe("settling");
    await p.finish("p1", { status: "settled", txHash: "ab".repeat(32) });
    const again = await p.begin(rec);
    expect(again?.status).toBe("settled");
    expect(again?.txHash).toBe("ab".repeat(32));
  });

  it("lets a failed payment be tried again", async () => {
    const p = new PgPayments(db);
    expect(await p.begin(rec)).toBeNull();
    await p.finish("p1", { status: "failed", error: "Insufficient balance" });
    expect(await p.begin(rec)).toBeNull();
  });

  it("starts a cut-short payment again only when it was never sent", async () => {
    const p = new PgPayments(db);
    const age = () => db.query("update kikko.x402_payments set updated_at = now() - interval '4 minutes' where id = 'p1'");
    expect(await p.begin(rec)).toBeNull();
    await age();
    expect(await p.begin(rec)).toBeNull();
    await p.finish("p1", { status: "settling", txHash: "ab".repeat(32) });
    await age();
    expect(await p.begin(rec)).toMatchObject({ status: "settling", txHash: "ab".repeat(32) });
  });
});

describe("proposals on Postgres", () => {
  const fields = { treasury: TREASURY, action: { type: "setThreshold", treasury: TREASURY, threshold: 1 } as Action, authEntries: [], validUntilLedger: 500, threshold: 2 };
  const approval = (signer: string) => ({ signer, signatures: ["c2ln"], at: new Date().toISOString() });

  it("adds each signer once, runs once, and keeps approvals when saved", async () => {
    const s = new PgProposals(db);
    const p = await s.create(fields);
    expect((await s.get(p.id))?.status).toBe("open");
    expect(await s.list(TREASURY)).toHaveLength(0);
    await s.addApproval(p.id, approval("aa"), 2);
    const twice = await s.addApproval(p.id, approval("aa"), 2);
    expect(twice?.approvals).toHaveLength(1);
    await s.addApproval(p.id, approval("bb"), 3);
    expect((await s.get(p.id))?.threshold).toBe(3);
    expect(await s.list(TREASURY)).toHaveLength(1);

    const claimed = await s.claim(p.id);
    expect(claimed?.status).toBe("executing");
    expect(await s.claim(p.id)).toBeNull();
    // No approvals are taken while it runs.
    expect((await s.addApproval(p.id, approval("cc")))?.approvals).toHaveLength(2);
    await s.save({ ...claimed!, approvals: [], status: "executed", hash: "ab".repeat(32) });
    const done = await s.get(p.id);
    expect(done?.status).toBe("executed");
    expect(done?.approvals.map((a) => a.signer)).toEqual(["aa", "bb"]);
    expect(await s.claim(p.id)).toBeNull();
  });

  it("expires, closes stale drafts, limits open proposals and recovers cut-short runs", async () => {
    const s = new PgProposals(db);
    const old = await s.create(fields);
    await db.query("update kikko.proposals set created_at = now() - interval '31 minutes' where id = $1", [old.id]);
    await s.prune(100);
    // Closed, not deleted.
    expect((await s.get(old.id))?.status).toBe("expired");
    expect(await s.list(TREASURY)).toEqual([]);

    for (let i = 0; i < 20; i++) {
      const p = await s.create(fields);
      await s.addApproval(p.id, approval("aa"));
    }
    expect(await s.hasRoom(TREASURY)).toBe(false);
    await s.prune(500);
    expect(await s.hasRoom(TREASURY)).toBe(true);
    expect((await s.list(TREASURY)).every((p) => p.status === "expired")).toBe(true);

    // Drafts, which anyone can start, never keep signers out: the oldest is closed.
    const first = await s.create(fields);
    await db.query("update kikko.proposals set created_at = now() - interval '1 minute' where id = $1", [first.id]);
    for (let i = 0; i < 20; i++) await s.create(fields);
    expect(await s.hasRoom(TREASURY)).toBe(true);
    expect((await s.get(first.id))?.status).toBe("expired");
    const [{ n }] = await db.query<{ n: number }>("select count(*)::int as n from kikko.proposals where status = 'open'");
    expect(n).toBe(20);
    await s.prune(500);

    const cut = await s.create({ ...fields, validUntilLedger: 10_000 });
    await s.claim(cut.id);
    await db.query("update kikko.proposals set updated_at = now() - interval '6 minutes', data = data || jsonb_build_object('updatedAt', (now() - interval '6 minutes')::text) where id = $1", [cut.id]);
    expect((await s.get(cut.id))?.error).toBe(STALE_RUN_ERROR);
    expect((await s.claim(cut.id))?.status).toBe("executing");
    await s.save({ ...(await s.get(cut.id))!, status: "failed" });
    await s.prune(600);
    expect((await s.get(cut.id))?.status).toBe("failed");
  });
});

// Two relayer copies on one database, as on a serverless host.
describe("two relayer copies sharing treasury proposals", () => {
  function deployment(): Deployment {
    return {
      network: "testnet",
      networkPassphrase: PASSPHRASE,
      rpcUrl: "http://127.0.0.1:1",
      explorer: "",
      relayer: "",
      factory: FACTORY,
      accountWasmHash: "00".repeat(32),
      tokens: { XLM, USDC: StrKey.encodeContract(Buffer.alloc(32, 6)), EURC: StrKey.encodeContract(Buffer.alloc(32, 4)) },
      usdcIssuer: "",
      treasuryWasmHash: "11".repeat(32),
      features: { agents: true, treasury: true, records: false, swap: false, plans: false },
    };
  }

  function entry(): xdr.SorobanAuthorizationEntry {
    return new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
        new xdr.SorobanAddressCredentials({
          address: new Address(TREASURY).toScAddress(),
          nonce: 77n,
          signatureExpirationLedger: 0,
          signature: xdr.ScVal.scvVoid(),
        }),
      ),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: new Address(XLM).toScAddress(),
            functionName: "transfer",
            args: [nativeToScVal(TREASURY, { type: "address" }), nativeToScVal(Keypair.random().publicKey(), { type: "address" }), nativeToScVal(10n, { type: "i128" })],
          }),
        ),
        subInvocations: [],
      }),
    });
  }

  it("proposes on one copy, approves on both at once, and runs it once", async () => {
    const keys = [1, 2, 3].map((n) => keypairFromSeed(new Uint8Array(32).fill(n)));
    const signers = new Map(keys.map((k) => [toHex(keyHash(k.publicKey)), k.publicKey]));
    const submitted: string[][] = [];
    const copy = () => {
      const r = new Relayer(deployment(), Keypair.random(), { payers: 1, friendbotUrl: null, stores: pgStores(db, FACTORY) });
      const f = r as unknown as Record<string, unknown>;
      f.view = async (func: xdr.HostFunction) => {
        if (func.type !== "hostFunctionTypeInvokeContract") throw new Error("unexpected host function");
        const fn = func.invokeContract.functionName.toString();
        if (fn === "threshold") return 2;
        if (fn === "signers") return [...signers.keys()].sort().map((h) => Buffer.from(h, "hex"));
        if (fn === "signer_key") return signers.get(Buffer.from((func.invokeContract.args[0] as unknown as { bytes: { value: Uint8Array } }).bytes.value).toString("hex"));
        if (fn === "is_treasury") return true;
        throw new Error(`unexpected view ${fn}`);
      };
      f.record = async () => ({ func: null, signer: TREASURY, entries: [entry()], latestLedger: 1000 });
      (r.chain.server as unknown as Record<string, unknown>).getLatestLedger = async () => ({ sequence: 1000 });
      r.submit = async (_action: Action, signed: string[]) => {
        submitted.push(signed);
        await new Promise((ok) => setTimeout(ok, 20));
        return { hash: "ab".repeat(32), ledger: 1001 };
      };
      return r;
    };
    const a = copy();
    const b = copy();
    const transfer: Action = { type: "transfer", token: "XLM", from: TREASURY, to: Keypair.random().publicKey(), amount: "10" };
    const p = await a.propose(transfer);
    // The other copy sees it at once.
    expect((await b.proposal(p.id)).status).toBe("open");
    const approve = (i: number) => signTreasuryApproval(p.authEntries, p.validUntilLedger, PASSPHRASE, keys[i]);
    await b.approve(p.id, approve(0));
    expect((await a.proposalList(TREASURY))[0].approvals).toHaveLength(1);
    await Promise.all([a.approve(p.id, approve(1)), b.approve(p.id, approve(2))]);
    expect(submitted).toHaveLength(1);
    expect((await b.proposal(p.id)).status).toBe("executed");
    expect((await a.proposal(p.id)).approvals.length).toBeGreaterThanOrEqual(2);
    await expect(a.executeProposal(p.id)).rejects.toThrow(/executed/);
    expect(submitted).toHaveLength(1);
  });
});
