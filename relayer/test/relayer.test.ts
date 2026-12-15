import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import type { ActivityItem } from "@kikko/sdk";
import { ActivityStore } from "../src/activity.js";
import { PayerPool } from "../src/payers.js";
import { BadRequest, decodePublicKey, parseAmount } from "../src/relayer.js";
import { Chain, PayerError, simulationMessage, sleep } from "../src/stellar.js";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

function item(id: string, ledger: number): ActivityItem {
  return { id, hash: id, ledger, time: new Date(ledger * 1000).toISOString(), kind: "in", token: "XLM", amount: "1", counterparty: null };
}

describe("ActivityStore", () => {
  it("dedupes, orders newest first and limits", () => {
    const s = new ActivityStore(null, "CFACTORY");
    s.add("A", item("x", 5));
    s.add("A", item("y", 9));
    s.add("A", item("x", 5));
    s.add("B", item("z", 1));
    expect(s.list("A", 10).map((i) => i.id)).toEqual(["y", "x"]);
    expect(s.list("A", 1)).toHaveLength(1);
    expect(s.list("nobody", 10)).toEqual([]);
  });

  it("persists across restarts and starts fresh for a new factory", () => {
    const dir = mkdtempSync(join(tmpdir(), "kikko-"));
    dirs.push(dir);
    const file = join(dir, "activity.json");
    const a = new ActivityStore(file, "CF1");
    a.add("A", item("x", 5));
    a.cursor = "123-4";
    a.addVault("CVAULT");
    a.saveNow();
    const b = new ActivityStore(file, "CF1");
    expect(b.list("A", 10)).toHaveLength(1);
    expect(b.cursor).toBe("123-4");
    expect(b.isVault("CVAULT")).toBe(true);
    expect(b.isVault("COTHER")).toBe(false);
    const c = new ActivityStore(file, "CF2");
    expect(c.list("A", 10)).toHaveLength(0);
    expect(c.cursor).toBeNull();
  });
});

describe("input validation", () => {
  it("accepts only positive integer stroop amounts", () => {
    expect(parseAmount("1")).toBe(1n);
    for (const bad of ["0", "-1", "1.5", "", "abc", 5, null, "1".repeat(40)]) {
      expect(() => parseAmount(bad)).toThrow(BadRequest);
    }
  });

  it("accepts only ML-DSA-65 public keys", () => {
    const pk = Buffer.alloc(1952, 7).toString("base64");
    expect(decodePublicKey(pk)).toHaveLength(1952);
    for (const bad of [Buffer.alloc(1312).toString("base64"), "!!!", 42, undefined]) {
      expect(() => decodePublicKey(bad)).toThrow(BadRequest);
    }
  });
});

describe("PayerPool", () => {
  const chain = new Chain("https://example.invalid", "Test SDF Network ; September 2015");

  it("derives the same extra payers from the same main key", () => {
    const main = Keypair.random();
    const a = new PayerPool(chain, main, 3, null).payers.map((p) => p.key.publicKey());
    const b = new PayerPool(chain, main, 3, null).payers.map((p) => p.key.publicKey());
    expect(a).toEqual(b);
    expect(new Set(a).size).toBe(3);
    expect(a[0]).toBe(main.publicKey());
  });

  it("runs jobs on different payers in parallel but never two on one payer", async () => {
    const pool = new PayerPool(chain, Keypair.random(), 3, null);
    const active = new Map<string, number>();
    let maxPerPayer = 0;
    let maxTotal = 0;
    let total = 0;
    const job = (k: Keypair) => async () => {
      const id = k.publicKey();
      active.set(id, (active.get(id) ?? 0) + 1);
      total++;
      maxPerPayer = Math.max(maxPerPayer, active.get(id)!);
      maxTotal = Math.max(maxTotal, total);
      await sleep(20);
      active.set(id, active.get(id)! - 1);
      total--;
      return id;
    };
    const used = await Promise.all(Array.from({ length: 9 }, () => pool.run((k) => job(k)())));
    expect(maxPerPayer).toBe(1);
    expect(maxTotal).toBe(3);
    expect(new Set(used).size).toBe(3);
  });

  it("keeps the queue alive after a failed job", async () => {
    const pool = new PayerPool(chain, Keypair.random(), 1, null);
    await expect(pool.run(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    await expect(pool.run(async () => "ok")).resolves.toBe("ok");
  });

  it("refuses to run when every payer is empty", async () => {
    const pool = new PayerPool(chain, Keypair.random(), 2, null);
    pool.payers.forEach((p) => (p.balance = 0n));
    await expect(pool.run(async () => 1)).rejects.toThrow("paused");
  });

  it("moves a job to another payer when its payer is missing or empty", async () => {
    const pool = new PayerPool(chain, Keypair.random(), 3, null);
    pool.payers.forEach((p) => (p.balance = 100n * 10_000_000n));
    (pool as unknown as { maintain: () => Promise<void> }).maintain = async () => {};
    const bad = pool.payers[0].key.publicKey();
    const tried: string[] = [];
    const result = await pool.run(async (k) => {
      tried.push(k.publicKey());
      if (k.publicKey() === bad) throw new PayerError("txNoAccount");
      return k.publicKey();
    });
    expect(tried[0]).toBe(bad);
    expect(result).not.toBe(bad);
    expect(pool.payers[0].balance).toBe(0n);
    expect(pool.status().funded).toBe(2);
  });

  it("does not switch payers for ordinary errors", async () => {
    const pool = new PayerPool(chain, Keypair.random(), 2, null);
    let calls = 0;
    await expect(pool.run(async () => { calls++; throw new Error("Insufficient balance"); })).rejects.toThrow("Insufficient");
    expect(calls).toBe(1);
  });
});

describe("simulation errors", () => {
  it("turns host errors into plain messages", () => {
    expect(simulationMessage("HostError: Error(Contract, #10)\nlots of detail")).toBe("Insufficient balance");
    expect(simulationMessage("HostError: Error(Contract, #13)")).toMatch(/trustline/);
    expect(simulationMessage("HostError: Error(Auth, InvalidAction)\n...")).toMatch(/current key/);
    expect(simulationMessage("first line\nsecond")).toBe("first line");
  });
});
