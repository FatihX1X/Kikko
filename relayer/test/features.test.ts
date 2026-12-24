import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Address, Keypair, nativeToScVal, rpc, scValToNative, SorobanDataBuilder, StrKey, xdr } from "@stellar/stellar-sdk";
import {
  keyHash,
  keypairFromSeed,
  signTreasuryApproval,
  toBase64,
  toHex,
  type Action,
} from "@kikko/sdk";
import { ActivityStore, FactoryFollower, FileActivity } from "../src/activity.js";
import type { Deployment } from "../src/config.js";
import { ProposalStore } from "../src/proposals.js";
import { BadRequest, Relayer } from "../src/relayer.js";
import { type Chain, eventErrorCodes, simulationMessage, withFeeMargin } from "../src/stellar.js";
import { LocalShared } from "../src/store.js";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "kikko-"));
  dirs.push(d);
  return d;
};

const PASSPHRASE = "Test SDF Network ; September 2015";
const TREASURY = StrKey.encodeContract(Buffer.alloc(32, 9));
const VAULT = StrKey.encodeContract(Buffer.alloc(32, 8));
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const POOL = StrKey.encodeContract(Buffer.alloc(32, 4));
const EURC_XLM = StrKey.encodeContract(Buffer.alloc(32, 15));
const POOLS = { "XLM/USDC": POOL, "EURC/USDC": StrKey.encodeContract(Buffer.alloc(32, 14)), "EURC/XLM": EURC_XLM };

function deployment(features = true): Deployment {
  return {
    network: "testnet",
    networkPassphrase: PASSPHRASE,
    rpcUrl: "http://127.0.0.1:1",
    explorer: "",
    relayer: "",
    factory: StrKey.encodeContract(Buffer.alloc(32, 7)),
    accountWasmHash: "00".repeat(32),
    tokens: { XLM, USDC: StrKey.encodeContract(Buffer.alloc(32, 6)), EURC: StrKey.encodeContract(Buffer.alloc(32, 3)) },
    usdcIssuer: "",
    ...(features
      ? {
          treasuryWasmHash: "11".repeat(32),
          records: StrKey.encodeContract(Buffer.alloc(32, 5)),
          pools: POOLS,
          features: { agents: true, treasury: true, records: true, swap: true, plans: true },
        }
      : {}),
  };
}

function entryFor(address: string): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({
        address: new Address(address).toScAddress(),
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
          args: [
            nativeToScVal(address, { type: "address" }),
            nativeToScVal(Keypair.random().publicKey(), { type: "address" }),
            nativeToScVal(10n, { type: "i128" }),
          ],
        }),
      ),
      subInvocations: [],
    }),
  });
}

/** Name and arguments of a contract call. */
function callOf(func: xdr.HostFunction) {
  if (func.type !== "hostFunctionTypeInvokeContract") throw new Error(func.type);
  const { contractAddress, functionName, args } = func.invokeContract;
  return { contract: Address.fromScAddress(contractAddress).toString(), fn: functionName.toString(), args };
}

const bytesHex = (v: xdr.ScVal) => {
  if (v.type !== "scvBytes") throw new Error(v.type);
  return Buffer.from(v.bytes.value).toString("hex");
};

/** A relayer whose chain calls are answered locally. */
function fakeRelayer(signerSeeds: number[], threshold: number, proposalFile: string | null = null) {
  const r = new Relayer(deployment(), Keypair.random(), { payers: 1, friendbotUrl: null, proposalFile });
  const keys = signerSeeds.map((n) => keypairFromSeed(new Uint8Array(32).fill(n)));
  const byId = new Map(keys.map((k) => [toHex(keyHash(k.publicKey)), k.publicKey]));
  const state = { threshold, signers: byId, submitted: [] as string[][], latest: 1000 };
  const f = r as unknown as Record<string, unknown>;
  f.view = async (func: xdr.HostFunction) => {
    const { fn, args } = callOf(func);
    if (fn === "threshold") return state.threshold;
    if (fn === "signers") return [...state.signers.keys()].sort().map((h) => Buffer.from(h, "hex"));
    if (fn === "signer_key") return state.signers.get(bytesHex(args[0]));
    if (fn === "is_treasury") return true;
    if (fn === "is_account") return false;
    throw new Error(`unexpected view ${fn}`);
  };
  f.record = async (action: Action) => ({
    func: xdr.HostFunction.hostFunctionTypeInvokeContract(
      new xdr.InvokeContractArgs({ contractAddress: new Address(XLM).toScAddress(), functionName: "transfer", args: [] }),
    ),
    signer: action.type === "transfer" ? action.from : TREASURY,
    entries: [entryFor(TREASURY)],
    latestLedger: state.latest,
  });
  (r.chain.server as unknown as Record<string, unknown>).getLatestLedger = async () => ({ sequence: state.latest });
  r.submit = async (_action: Action, signed: string[]) => {
    state.submitted.push(signed);
    return { hash: "ab".repeat(32), ledger: state.latest + 1 };
  };
  return { r, keys, state };
}

const transfer: Action = { type: "transfer", token: "XLM", from: TREASURY, to: Keypair.random().publicKey(), amount: "10" };

describe("treasury proposals", () => {
  it("collects verified approvals and runs once the threshold is met", async () => {
    const { r, keys, state } = fakeRelayer([1, 2, 3], 2);
    const p = await r.propose(transfer);
    expect(p.status).toBe("open");
    expect(p.validUntilLedger).toBeGreaterThan(state.latest);
    // Nobody has approved yet, so it is not listed.
    expect(await r.proposalList(TREASURY)).toHaveLength(0);

    const approve = (i: number) => signTreasuryApproval(p.authEntries, p.validUntilLedger, PASSPHRASE, keys[i]);
    let now = await r.approve(p.id, approve(0));
    expect(now.status).toBe("open");
    expect(now.approvals.map((a) => a.signer)).toEqual([toHex(keyHash(keys[0].publicKey))]);
    expect(await r.proposalList(TREASURY)).toHaveLength(1);
    // The API never hands out the signatures.
    expect(JSON.stringify(now)).not.toContain(approve(0).signatures[0].slice(0, 40));

    // The same signer twice still counts once.
    now = await r.approve(p.id, approve(0));
    expect(now.approvals).toHaveLength(1);
    expect(state.submitted).toHaveLength(0);

    // A signature from someone else under a member's id is refused.
    const forged = { ...approve(1), signatures: approve(2).signatures };
    await expect(r.approve(p.id, forged)).rejects.toThrow(/not valid/);
    // A non-member is refused.
    const outsider = keypairFromSeed(new Uint8Array(32).fill(42));
    await expect(
      r.approve(p.id, signTreasuryApproval(p.authEntries, p.validUntilLedger, PASSPHRASE, outsider)),
    ).rejects.toThrow(/not a signer/);

    now = await r.approve(p.id, approve(2));
    expect(now.status).toBe("executed");
    expect(now.hash).toBe("ab".repeat(32));
    expect(state.submitted).toHaveLength(1);
    // The submitted entry carries both approvals, sorted by signer id.
    const entry = xdr.SorobanAuthorizationEntry.fromXdr(state.submitted[0][0], "base64");
    if (entry.credentials.type !== "sorobanCredentialsAddressV2") throw new Error();
    expect(entry.credentials.addressV2.signatureExpirationLedger).toBe(p.validUntilLedger);
    const sig = entry.credentials.addressV2.signature;
    if (sig.type !== "scvVec") throw new Error(sig.type);
    expect(sig.vec).toHaveLength(2);
    await expect(r.approve(p.id, approve(1))).rejects.toThrow(/executed/);
  });

  it("ignores approvals from removed signers and retries after a failure", async () => {
    const { r, keys, state } = fakeRelayer([1, 2, 3], 2);
    const p = await r.propose(transfer);
    const approve = (i: number) => signTreasuryApproval(p.authEntries, p.validUntilLedger, PASSPHRASE, keys[i]);
    await r.approve(p.id, approve(0));
    // Signer 0 leaves the treasury before the second approval.
    state.signers.delete(toHex(keyHash(keys[0].publicKey)));
    let now = await r.approve(p.id, approve(1));
    expect(now.status).toBe("open");
    expect(state.submitted).toHaveLength(0);

    const failing = r.submit;
    r.submit = async () => {
      throw new BadRequest("Insufficient balance");
    };
    now = await r.approve(p.id, approve(2));
    expect(now.status).toBe("failed");
    expect(now.error).toBe("Insufficient balance");
    r.submit = failing;
    now = await r.executeProposal(p.id);
    expect(now.status).toBe("executed");
  });

  it("expires proposals whose signature window has passed", async () => {
    const { r, keys, state } = fakeRelayer([1, 2], 2);
    const p = await r.propose(transfer);
    await r.approve(p.id, signTreasuryApproval(p.authEntries, p.validUntilLedger, PASSPHRASE, keys[0]));
    state.latest = p.validUntilLedger;
    await expect(
      r.approve(p.id, signTreasuryApproval(p.authEntries, p.validUntilLedger, PASSPHRASE, keys[1])),
    ).rejects.toThrow(/expired/);
    expect((await r.proposal(p.id)).status).toBe("expired");
  });

  it("only accepts treasury actions and needs the feature", async () => {
    const { r } = fakeRelayer([1], 1);
    (r as unknown as Record<string, unknown>).isTreasury = async () => false;
    await expect(r.propose(transfer)).rejects.toThrow(/treasury actions/);

    const plain = new Relayer(deployment(false), Keypair.random(), { payers: 1, friendbotUrl: null });
    expect(plain.info().features).toEqual({ plans: false, agents: false, treasury: false, records: false, swap: false });
    await expect(plain.propose(transfer)).rejects.toThrow(/not available/);
    await expect(plain.agents(VAULT)).rejects.toThrow(/not available/);
    await expect(plain.documentRecords("00".repeat(32))).rejects.toThrow(/not available/);
  });
});

describe("ProposalStore", () => {
  const fields = { treasury: TREASURY, action: transfer, authEntries: [], validUntilLedger: 500, threshold: 1 };
  const approval = (signer: string) => ({ signer, signatures: [], at: "" });

  it("persists, and a run cut short by a restart is marked failed", async () => {
    const file = join(tempDir(), "proposals.json");
    const a = new ProposalStore(file);
    const p = await a.create(fields);
    await a.addApproval(p.id, approval("aa"));
    expect((await a.claim(p.id))?.status).toBe("executing");
    // Only one caller gets to run it.
    expect(await a.claim(p.id)).toBeNull();
    a.flush();
    const b = new ProposalStore(file);
    expect((await b.get(p.id))?.status).toBe("failed");
    expect(await b.list(TREASURY)).toHaveLength(1);
  });

  it("drops stale drafts and limits open proposals", async () => {
    const s = new ProposalStore(null);
    const draft = await s.create(fields);
    vi.setSystemTime(Date.now() + 31 * 60_000);
    try {
      await s.prune(100);
    } finally {
      vi.useRealTimers();
    }
    expect(await s.get(draft.id)).toBeUndefined();
    for (let i = 0; i < 20; i++) {
      const p = await s.create(fields);
      await s.addApproval(p.id, approval("aa"));
    }
    expect(await s.hasRoom(TREASURY)).toBe(false);
    expect(await s.hasRoom(VAULT)).toBe(true);
    await s.prune(500);
    expect(await s.hasRoom(TREASURY)).toBe(true);
    // Drafts, which anyone can start, never keep signers out: the oldest is closed.
    const drafts = [];
    for (let i = 0; i < 21; i++) drafts.push(await s.create(fields));
    expect(await s.hasRoom(TREASURY)).toBe(true);
    expect((await s.get(drafts[0].id))?.status).toBe("expired");
    expect((await s.get(drafts[1].id))?.status).toBe("open");
    expect((await s.get(drafts[20].id))?.status).toBe("open");
  });
});

describe("agent actions", () => {
  function vaultRelayer() {
    const r = new Relayer(deployment(), Keypair.random(), { payers: 1, friendbotUrl: null });
    r.isKikkoAccount = async (a: string) => a === VAULT;
    const hostFunction = (r as unknown as { hostFunction(a: unknown): Promise<{ func: xdr.HostFunction; signer: string }> })
      .hostFunction.bind(r);
    return { r, hostFunction };
  }
  const agentKey = toBase64(keypairFromSeed(new Uint8Array(32).fill(3)).publicKey);
  const base = {
    type: "addAgent" as const,
    account: VAULT,
    publicKey: agentKey,
    limits: [{ token: "XLM" as const, amount: "1000" }],
    recipients: [],
    periodLedgers: 17_280,
    expiresLedger: 100_000,
  };

  it("builds add_agent with the token contract and limits", async () => {
    const { hostFunction } = vaultRelayer();
    const { func, signer } = await hostFunction(base);
    expect(signer).toBe(VAULT);
    const { fn, args } = callOf(func);
    expect(fn).toBe("add_agent");
    expect(args).toHaveLength(5);
    const limits = args[1];
    if (limits.type !== "scvVec") throw new Error(limits.type);
    const limit = limits.vec![0];
    if (limit.type !== "scvMap") throw new Error(limit.type);
    expect(limit.map!.map((e) => e.key.toString())).toEqual(
      [xdr.ScVal.scvSymbol("amount").toString(), xdr.ScVal.scvSymbol("token").toString()],
    );
  });

  it("refuses bad policies before simulating", async () => {
    const { hostFunction } = vaultRelayer();
    const bad = [
      { ...base, limits: [] },
      { ...base, limits: [{ token: "BTC", amount: "1" }] },
      { ...base, limits: [{ token: "XLM", amount: "1" }, { token: "XLM", amount: "2" }] },
      { ...base, limits: [{ token: "XLM", amount: "0" }] },
      { ...base, recipients: ["nope"] },
      { ...base, periodLedgers: 0 },
      { ...base, expiresLedger: -1 },
      { ...base, publicKey: "AAAA" },
      { ...base, account: TREASURY },
      { type: "revokeAgent", account: VAULT, agent: "xyz" },
      { type: "signDocument", signer: VAULT, document: "12" },
    ];
    for (const action of bad) {
      await expect(hostFunction(action), JSON.stringify(action).slice(0, 80)).rejects.toBeInstanceOf(BadRequest);
    }
  });
});

describe("vault security", () => {
  const GUARDIAN = StrKey.encodeContract(Buffer.alloc(32, 3));
  function vaultRelayer() {
    const r = new Relayer(deployment(), Keypair.random(), { payers: 1, friendbotUrl: null });
    r.isKikkoAccount = async (a: string) => a === VAULT || a === GUARDIAN;
    const hostFunction = (r as unknown as { hostFunction(a: unknown): Promise<{ func: xdr.HostFunction; signer: string }> })
      .hostFunction.bind(r);
    return { r, hostFunction };
  }

  it("builds the guard, scheduled sends, guardians and backup for the owner", async () => {
    const { hostFunction } = vaultRelayer();
    const guard = await hostFunction({ type: "setGuard", account: VAULT, limits: [{ token: "XLM", amount: "100" }], delay: 86_400 });
    expect(guard.signer).toBe(VAULT);
    expect(callOf(guard.func).fn).toBe("set_guard");
    expect(scValToNative(callOf(guard.func).args[1])).toBe(86_400n);
    const off = await hostFunction({ type: "setGuard", account: VAULT, limits: [], delay: 0 });
    expect(callOf(off.func).args.map((a) => scValToNative(a))).toEqual([[], 0n]);
    const to = Keypair.random().publicKey();
    const scheduled = await hostFunction({ type: "scheduleTransfer", account: VAULT, token: "XLM", to, amount: "500" });
    expect(callOf(scheduled.func).args.map((a) => scValToNative(a))).toEqual([XLM, to, 500n]);
    const guardians = await hostFunction({ type: "setGuardians", account: VAULT, guardians: [GUARDIAN], threshold: 1, delay: 3600 });
    expect(callOf(guardians.func).fn).toBe("set_guardians");
    const approve = await hostFunction({ type: "approveRecovery", account: GUARDIAN, vault: VAULT, keyHash: "ab".repeat(32) });
    expect(approve.signer).toBe(GUARDIAN);
    const withdraw = await hostFunction({ type: "withdrawApproval", account: GUARDIAN, vault: VAULT });
    expect(withdraw.signer).toBe(GUARDIAN);
    expect(callOf(withdraw.func).fn).toBe("withdraw_approval");
    const cancel = await hostFunction({ type: "cancelGuardiansChange", account: VAULT });
    expect(callOf(cancel.func).fn).toBe("cancel_guardians_change");
    const backup = await hostFunction({ type: "setBackup", account: VAULT, data: toBase64(new Uint8Array(61)) });
    expect(callOf(backup.func).fn).toBe("set_backup");
  });

  it("refuses bad security settings before simulating", async () => {
    const { hostFunction } = vaultRelayer();
    const bad = [
      { type: "setGuard", account: VAULT, limits: [{ token: "XLM", amount: "100" }], delay: 59 },
      { type: "setGuard", account: VAULT, limits: [{ token: "XLM", amount: "100" }], delay: 31 * 86_400 },
      { type: "setGuard", account: VAULT, limits: [{ token: "BTC", amount: "1" }], delay: 3600 },
      { type: "setGuard", account: VAULT, limits: [{ token: "XLM", amount: "-1" }], delay: 3600 },
      { type: "scheduleTransfer", account: VAULT, token: "XLM", to: VAULT, amount: "5" },
      { type: "scheduleTransfer", account: VAULT, token: "XLM", to: "nope", amount: "5" },
      { type: "cancelTransfer", account: VAULT, id: "-1" },
      { type: "setGuardians", account: VAULT, guardians: [VAULT], threshold: 1, delay: 3600 },
      { type: "setGuardians", account: VAULT, guardians: [GUARDIAN, GUARDIAN], threshold: 1, delay: 3600 },
      { type: "setGuardians", account: VAULT, guardians: [GUARDIAN], threshold: 2, delay: 3600 },
      { type: "setGuardians", account: VAULT, guardians: [TREASURY], threshold: 1, delay: 3600 },
      { type: "approveRecovery", account: GUARDIAN, vault: TREASURY, keyHash: "ab".repeat(32) },
      { type: "approveRecovery", account: GUARDIAN, vault: VAULT, keyHash: "xyz" },
      { type: "withdrawApproval", account: GUARDIAN, vault: TREASURY },
      { type: "setBackup", account: VAULT, data: toBase64(new Uint8Array(257)) },
      { type: "upgradeVault", account: TREASURY, wasmHash: "ab".repeat(32) },
      { type: "upgradeVault", account: VAULT },
      { type: "upgradeVault", account: VAULT, wasmHash: "xyz" },
    ];
    for (const action of bad) {
      await expect(hostFunction(action), JSON.stringify(action).slice(0, 90)).rejects.toBeInstanceOf(BadRequest);
    }
  });

  it("only runs the open calls it knows, without a signature", async () => {
    const { r } = vaultRelayer();
    await expect(r.runOpen({ fn: "upgrade", vault: VAULT } as never)).rejects.toThrow(/Unsupported/);
    await expect(r.runOpen({ fn: "execute_transfer", vault: VAULT, id: "x" })).rejects.toBeInstanceOf(BadRequest);
    await expect(r.runOpen({ fn: "finish_recovery", vault: VAULT, newPublicKey: "AAAA" })).rejects.toBeInstanceOf(BadRequest);
    await expect(r.runOpen({ fn: "finish_guard_change", vault: TREASURY })).rejects.toBeInstanceOf(BadRequest);
    await expect(r.runOpen({ fn: "finish_guardians_change", vault: TREASURY })).rejects.toBeInstanceOf(BadRequest);
  });

  it("reports the vault's security state", async () => {
    const { r } = vaultRelayer();
    const now = Math.floor(Date.now() / 1000);
    const f = r as unknown as Record<string, unknown>;
    f.view = async (func: xdr.HostFunction) => {
      const { fn } = callOf(func);
      if (fn === "guard") return { limits: [{ token: XLM, amount: 1000n }], delay: 86_400n, period_start: BigInt(now - 60), spent: [300n] };
      if (fn === "guard_change") return undefined;
      if (fn === "scheduled") return [{ id: 2n, token: XLM, to: VAULT, amount: 5000n, ready_at: BigInt(now + 100) }];
      if (fn === "guardians") return { guardians: [GUARDIAN], threshold: 1, delay: 3600n };
      if (fn === "recovery_votes") return new Map([[GUARDIAN, Buffer.alloc(32, 0xab)]]);
      if (fn === "recovery") return { key_hash: Buffer.alloc(32, 0xab), ready_at: BigInt(now + 3600) };
      if (fn === "backup") return Buffer.alloc(61);
      if (fn === "account_wasm") return Buffer.alloc(32, 1);
      throw new Error(fn);
    };
    r.chain.contractWasmHash = async () => "01".repeat(32);
    const s = await r.security(VAULT);
    expect(s.guard).toEqual({ limits: [{ token: "XLM", tokenContract: XLM, amount: "1000", spent: "300" }], delay: 86_400, periodStart: now - 60 });
    expect(s.scheduled[0]).toMatchObject({ id: "2", token: "XLM", amount: "5000" });
    expect(s.guardians).toEqual({ guardians: [GUARDIAN], threshold: 1, delay: 3600 });
    expect(s.votes).toEqual([{ guardian: GUARDIAN, keyHash: "ab".repeat(32) }]);
    expect(s.recovery?.keyHash).toBe("ab".repeat(32));
    expect(s.hasBackup).toBe(true);
    expect(s.upToDate).toBe(true);
    expect(s.offeredCode).toBe("01".repeat(32));
    r.chain.contractWasmHash = async () => "02".repeat(32);
    expect((await r.security(VAULT)).upToDate).toBe(false);
  });

  it("signs an update for one exact version of the code", async () => {
    const { hostFunction } = vaultRelayer();
    const { func, signer } = await hostFunction({ type: "upgradeVault", account: VAULT, wasmHash: "ab".repeat(32) });
    expect(signer).toBe(VAULT);
    const { fn, args } = callOf(func);
    expect(fn).toBe("upgrade");
    expect(args.map(bytesHex)).toEqual(["ab".repeat(32)]);
  });

  it("reports who can change the vault code and what is waiting", async () => {
    const { r } = vaultRelayer();
    let pending: unknown = undefined;
    (r as unknown as Record<string, unknown>).view = async (func: xdr.HostFunction) => {
      const { fn } = callOf(func);
      if (fn === "admin") return TREASURY;
      if (fn === "delay") return 86_400n;
      if (fn === "account_wasm") return Buffer.alloc(32, 1);
      if (fn === "pending_change") return pending;
      if (fn === "threshold") return 2;
      if (fn === "signers") return [1, 2, 3];
      throw new Error(fn);
    };
    expect(await r.release()).toMatchObject({
      admin: TREASURY,
      threshold: 2,
      signers: 3,
      delay: 86_400,
      accountWasmHash: "01".repeat(32),
      pending: null,
    });
    pending = { change: ["AccountWasm", Buffer.alloc(32, 2)], ready_at: 1_800_000_000n };
    expect((await r.release()).pending).toEqual({ kind: "code", wasmHash: "02".repeat(32), readyAt: 1_800_000_000 });
    pending = { change: ["Admin", VAULT], ready_at: 5n };
    expect((await r.release()).pending).toEqual({ kind: "admin", admin: VAULT, readyAt: 5 });
  });

  it("reports a lock and a waiting change of guardians, and copes with older vault code", async () => {
    const { r } = vaultRelayer();
    const OTHER = StrKey.encodeContract(Buffer.alloc(32, 4));
    const key = Buffer.alloc(32, 0xab);
    let threshold = 2;
    let votes = new Map([[GUARDIAN, key], [OTHER, key]]);
    let old = false;
    (r as unknown as Record<string, unknown>).view = async (func: xdr.HostFunction) => {
      const { fn } = callOf(func);
      if (fn === "guard") return { limits: [], delay: 0n, period_start: 0n, spent: [] };
      if (fn === "scheduled") return [];
      if (fn === "guardians") return { guardians: [GUARDIAN, OTHER], threshold, delay: 3600n };
      if (fn === "guardians_change") {
        if (old) throw new Error("no such function");
        return { guardians: [], threshold: 0, delay: 0n, ready_at: 99n };
      }
      if (fn === "recovery_votes") return votes;
      if (fn === "recovery") return { key_hash: key, ready_at: 100n };
      if (fn === "account_wasm") return key;
      return undefined;
    };
    r.chain.contractWasmHash = async () => "ab".repeat(32);
    expect(await r.security(VAULT)).toMatchObject({
      locked: true,
      changesWait: true,
      guardiansChange: { guardians: [], threshold: 0, delay: 0, readyAt: 99 },
    });
    votes = new Map([[GUARDIAN, key], [OTHER, Buffer.alloc(32, 1)]]);
    expect((await r.security(VAULT)).locked).toBe(false);
    threshold = 1;
    expect((await r.security(VAULT)).locked).toBe(false);
    votes = new Map([[GUARDIAN, key], [OTHER, key]]);
    threshold = 2;
    old = true;
    expect(await r.security(VAULT)).toMatchObject({ locked: false, changesWait: false, guardiansChange: null });
  });

  it("explains security errors", () => {
    expect(simulationMessage("HostError: Error(Auth, InvalidAction)\n failed with Error(Contract, #112)")).toMatch(/daily limit/);
    expect(simulationMessage("HostError: Error(Contract, #119)")).toMatch(/waiting period is on/);
    expect(simulationMessage("HostError: Error(Contract, #115)")).toMatch(/not over/);
    expect(simulationMessage("HostError: Error(Contract, #122)")).toMatch(/trusted people/);
    expect(simulationMessage("HostError: Error(Contract, #133)")).toMatch(/locked/);
  });
});

describe("repeating payments and limit orders", () => {
  const EURC = StrKey.encodeContract(Buffer.alloc(32, 3));
  function plansRelayer() {
    const r = new Relayer(deployment(), Keypair.random(), { payers: 1, friendbotUrl: null });
    r.isKikkoAccount = async (a: string) => a === VAULT;
    const hostFunction = (r as unknown as { hostFunction(a: unknown): Promise<{ func: xdr.HostFunction; signer: string }> })
      .hostFunction.bind(r);
    return { r, hostFunction };
  }
  const later = () => Math.floor(Date.now() / 1000) + 3600;

  it("builds them for the owner, in EURC too", async () => {
    const { hostFunction } = plansRelayer();
    const to = Keypair.random().publicKey();
    const add = await hostFunction({ type: "addRecurring", account: VAULT, token: "EURC", to, amount: "50", interval: 2_592_000, firstAt: 0, count: 12 });
    expect(add.signer).toBe(VAULT);
    expect(callOf(add.func).fn).toBe("add_recurring");
    expect(callOf(add.func).args.map((a) => scValToNative(a))).toEqual([EURC, to, 50n, 2_592_000n, 0n, 12]);
    const expires = later();
    const order = await hostFunction({ type: "placeOrder", account: VAULT, tokenIn: "USDC", tokenOut: "XLM", amountIn: "100", minOut: "300", expiresAt: expires });
    expect(callOf(order.func).fn).toBe("place_order");
    expect(scValToNative(callOf(order.func).args[0])).toBe(POOL);
    expect(scValToNative(callOf(order.func).args[4])).toBe(BigInt(expires));
    const euro = await hostFunction({ type: "placeOrder", account: VAULT, tokenIn: "XLM", tokenOut: "EURC", amountIn: "100", minOut: "10", expiresAt: expires });
    expect(callOf(euro.func).args.slice(0, 2).map((a) => scValToNative(a))).toEqual([EURC_XLM, XLM]);
    expect(callOf((await hostFunction({ type: "cancelOrder", account: VAULT, id: "3" })).func).fn).toBe("cancel_order");
    expect(callOf((await hostFunction({ type: "cancelRecurring", account: VAULT, id: "1" })).func).fn).toBe("cancel_recurring");
  });

  it("refuses bad ones before simulating", async () => {
    const { hostFunction } = plansRelayer();
    const to = Keypair.random().publicKey();
    const ok = { type: "addRecurring", account: VAULT, token: "XLM", to, amount: "50", interval: 3600, firstAt: 0, count: 0 };
    const order = { type: "placeOrder", account: VAULT, tokenIn: "XLM", tokenOut: "USDC", amountIn: "10", minOut: "5", expiresAt: later() };
    const bad = [
      { ...ok, interval: 59 },
      { ...ok, interval: 400 * 86_400 },
      { ...ok, token: "BTC" },
      { ...ok, to: VAULT },
      { ...ok, amount: "0" },
      { ...ok, count: -1 },
      { ...ok, account: TREASURY },
      { ...order, tokenIn: "USDC" },
      { ...order, tokenOut: "BTC" },
      { ...order, minOut: "0" },
      { ...order, expiresAt: 5 },
      { ...order, expiresAt: later() + 400 * 86_400 },
      { type: "cancelOrder", account: VAULT, id: "x" },
    ];
    for (const action of bad) {
      await expect(hostFunction(action), JSON.stringify(action).slice(0, 90)).rejects.toBeInstanceOf(BadRequest);
    }
  });

  it("lists them, and the keeper pays what is due and fills what is reached", async () => {
    const { r } = plansRelayer();
    const now = Math.floor(Date.now() / 1000);
    const f = r as unknown as Record<string, unknown>;
    f.view = async (func: xdr.HostFunction) => {
      const { fn, args } = callOf(func);
      if (fn === "recurring")
        return [
          { id: 1n, token: EURC, to: VAULT, amount: 5n, interval: 60n, next_at: BigInt(now - 1), remaining: 0 },
          { id: 2n, token: XLM, to: VAULT, amount: 5n, interval: 60n, next_at: BigInt(now + 999), remaining: 3 },
          // Due, but not one of Kikko's tokens: the relayer does not pay fees for it.
          { id: 3n, token: TREASURY, to: VAULT, amount: 5n, interval: 60n, next_at: BigInt(now - 1), remaining: 0 },
        ];
      if (fn === "orders")
        return [
          { id: 7n, pool: POOL, token_in: XLM, amount_in: 100n, min_out: 30n, expires_at: BigInt(now + 999) },
          { id: 8n, pool: POOL, token_in: XLM, amount_in: 100n, min_out: 90n, expires_at: BigInt(now + 999) },
          { id: 9n, pool: POOL, token_in: XLM, amount_in: 100n, min_out: 90n, expires_at: BigInt(now - 5) },
          { id: 11n, pool: EURC_XLM, token_in: XLM, amount_in: 100n, min_out: 30n, expires_at: BigInt(now + 999) },
          // Reached, but at someone else's pool.
          { id: 10n, pool: TREASURY, token_in: XLM, amount_in: 100n, min_out: 30n, expires_at: BigInt(now + 999) },
        ];
      if (fn === "quote") return BigInt(scValToNative(args[1])) / 2n;
      throw new Error(fn);
    };
    const plans = await r.plans(VAULT);
    expect(plans.supported).toBe(true);
    expect(plans.recurring[0]).toMatchObject({ id: "1", token: "EURC", amount: "5", interval: 60, remaining: 0 });
    expect(plans.orders[0]).toMatchObject({ id: "7", tokenIn: "XLM", tokenOut: "USDC", quote: "50" });
    expect(plans.orders.find((o) => o.id === "11")).toMatchObject({ tokenIn: "XLM", tokenOut: "EURC" });
    expect(plans.orders.find((o) => o.id === "10")).toMatchObject({ tokenOut: null });

    const ran: string[] = [];
    r.runOpen = async (call) => {
      ran.push(`${call.fn}:${(call as { id: string }).id}`);
      return { hash: "ab".repeat(32), ledger: 1 };
    };
    // Asking again while a round is going waits for that same round and starts no second one.
    const round = { checked: 1, ran: 4 };
    expect(await Promise.all([r.runKeeper(), r.runKeeper()])).toEqual([round, round]);
    expect(ran).toEqual(["pay_recurring:1", "fill_order:7", "fill_order:9", "fill_order:11"]);
  });

  it("says so for vaults on older code, and runs only the open calls it knows", async () => {
    const { r } = plansRelayer();
    (r as unknown as Record<string, unknown>).view = async () => {
      throw new Error("no such function");
    };
    expect(await r.plans(VAULT)).toMatchObject({ supported: false, recurring: [], orders: [] });
    await expect(r.runOpen({ fn: "pay_recurring", vault: VAULT, id: "x" })).rejects.toBeInstanceOf(BadRequest);
    await expect(r.runOpen({ fn: "fill_order", vault: TREASURY, id: "1" })).rejects.toBeInstanceOf(BadRequest);
  });

  it("explains plan errors", () => {
    expect(simulationMessage("HostError: Error(Contract, #127)")).toMatch(/repeating payment/i);
    expect(simulationMessage("HostError: Error(Contract, #130)")).toMatch(/order/i);
  });
});

describe("vaults from before an update", () => {
  const OLD = StrKey.encodeContract(Buffer.alloc(32, 2));
  const OLD_FACTORY = StrKey.encodeContract(Buffer.alloc(32, 1));
  function relayer(shares = 0n) {
    const r = new Relayer({ ...deployment(), legacyFactories: [OLD_FACTORY] }, Keypair.random(), { payers: 1, friendbotUrl: null });
    r.isKikkoAccount = async (a: string) => a === VAULT;
    (r as unknown as Record<string, unknown>).view = async (func: xdr.HostFunction) => {
      const { fn, args } = callOf(func);
      if (fn === "is_account") return scValToNative(args[0]) === OLD;
      if (fn === "account_of") return OLD;
      if (fn === "balance") return 2_690_094_048n;
      if (fn === "shares_of") return shares;
      if (fn === "preview_withdraw") return [scValToNative(args[0]) * 2n, 9n];
      throw new Error(fn);
    };
    const hostFunction = (r as unknown as { hostFunction(a: unknown): Promise<{ func: xdr.HostFunction; signer: string }> })
      .hostFunction.bind(r);
    return { r, hostFunction };
  }

  it("lists them with what they hold", async () => {
    const { r } = relayer();
    expect(await r.legacyVaults("ab".repeat(32))).toEqual({
      vaults: [{ address: OLD, balances: { XLM: "2690094048", USDC: "2690094048", EURC: "2690094048" } }],
    });
    await expect(r.legacyVaults("nope")).rejects.toBeInstanceOf(BadRequest);
    const inPool = await relayer(50n).r.legacyVaults("ab".repeat(32));
    expect(inPool.vaults[0].earn).toEqual({ pair: "XLM/USDC", shares: "50", withdraw: ["100", "9"] });
  });

  it("sponsors moving their funds into a current vault, and nothing else", async () => {
    const { r, hostFunction } = relayer();
    const move = { type: "transfer", token: "XLM", from: OLD, to: VAULT, amount: "100" };
    expect((await hostFunction(move)).signer).toBe(OLD);
    await expect(hostFunction({ ...move, to: Keypair.random().publicKey() })).rejects.toThrow(/current vault/);
    // Its pool share can come out (to the old vault itself), but nothing new goes in.
    const out = await hostFunction({ type: "removeLiquidity", account: OLD, pair: "XLM/USDC", shares: "50", minA: "1", minB: "1" });
    expect(out.signer).toBe(OLD);
    expect(callOf(out.func).fn).toBe("withdraw");
    await expect(
      hostFunction({ type: "addLiquidity", account: OLD, pair: "XLM/USDC", amountA: "10", amountB: "0", minShares: "1" }),
    ).rejects.toBeInstanceOf(BadRequest);
    await expect(hostFunction({ type: "upgradeLegacyVault", account: OLD })).rejects.toBeInstanceOf(BadRequest);
    r.deployment.legacyVaultCode = "ab".repeat(32);
    const code = await hostFunction({ type: "upgradeLegacyVault", account: OLD });
    expect([code.signer, callOf(code.func).fn, callOf(code.func).args]).toEqual([OLD, "upgrade", []]);
    await expect(hostFunction({ type: "upgradeLegacyVault", account: VAULT })).rejects.toBeInstanceOf(BadRequest);
    await expect(hostFunction({ type: "swap", account: OLD, tokenIn: "XLM", tokenOut: "USDC", amountIn: "10", minOut: "1" })).rejects.toBeInstanceOf(BadRequest);
  });
});

describe("a vault's payments from outside Kikko", () => {
  const FROM = Keypair.random().publicKey();
  const cursorAt = (ledger: number) => `${BigInt(ledger) << 32n}-0`;
  const addr = (a: string) => nativeToScVal(a, { type: "address" });
  const event = (from: string, to: string, ledger: number) => ({
    id: `${ledger}`,
    txHash: ledger.toString(16).padStart(64, "0"),
    ledger,
    ledgerClosedAt: "2026-01-01T00:00:00Z",
    contractId: XLM,
    topic: [xdr.ScVal.scvSymbol("transfer"), addr(from), addr(to), xdr.ScVal.scvString("native")],
    value: nativeToScVal(70n, { type: "i128" }),
  });

  it("are looked up for that vault alone, from where the last lookup stopped", async () => {
    const asked: { startLedger?: number; cursor?: string; filters: { topics: string[][] }[] }[] = [];
    const pages = [[event(FROM, VAULT, 40_000)], [event(VAULT, FROM, 50_001)]];
    const server = {
      getHealth: async () => ({ oldestLedger: 30_000, latestLedger: 50_000 }),
      getEvents: async (q: (typeof asked)[number]) => {
        asked.push(q);
        const events = pages[asked.length - 1] ?? [];
        const latestLedger = 50_000 + asked.length;
        return { events, cursor: cursorAt(latestLedger), latestLedger, oldestLedger: 30_000 };
      },
    };
    const store = new FileActivity(new ActivityStore(null, "CF"));
    const follower = () => new FactoryFollower({ server } as unknown as Chain, store, new LocalShared(), "CF", deployment().tokens);
    const f = follower();
    // Nothing is asked for an address that is no vault of ours.
    await f.syncTransfers(TREASURY);
    expect(asked).toHaveLength(0);

    await store.addVault(VAULT);
    await Promise.all([f.syncTransfers(VAULT), f.syncTransfers(VAULT)]);
    expect(asked).toHaveLength(1);
    expect(asked[0].startLedger).toBe(30_000);
    const me = addr(VAULT).toXdr("base64");
    expect(asked[0].filters[0].topics.map((t) => t.indexOf(me))).toEqual([1, 2]);
    expect(await store.list(VAULT, 10)).toMatchObject([{ kind: "in", token: "XLM", amount: "70", counterparty: FROM }]);

    // Another copy of the relayer carries on from there.
    await follower().syncTransfers(VAULT);
    expect(asked[1]).toMatchObject({ cursor: cursorAt(50_001) });
    expect((await store.list(VAULT, 10)).map((i) => i.kind)).toEqual(["out", "in"]);
  });
});

describe("treasury membership index", () => {
  it("tracks joins and leaves and survives restarts", () => {
    const file = join(tempDir(), "activity.json");
    const a = new ActivityStore(file, "CF");
    a.setMember("T1", "k1", true);
    a.setMember("T2", "k1", true);
    a.setMember("T1", "k2", true);
    a.setMember("T1", "k1", false);
    expect(a.treasuriesOf("k1")).toEqual(["T2"]);
    a.saveNow();
    const b = new ActivityStore(file, "CF");
    expect(b.treasuriesOf("k1")).toEqual(["T2"]);
    expect(b.treasuriesOf("k2")).toEqual(["T1"]);
    expect(b.treasuriesOf("none")).toEqual([]);
  });
});

describe("swaps", () => {
  const swap = { type: "swap" as const, account: VAULT, tokenIn: "XLM" as const, tokenOut: "USDC" as const, amountIn: "1000", minOut: "900" };

  it("builds the pool call for a vault and lists the pools in info", async () => {
    const r = new Relayer(deployment(), Keypair.random(), { payers: 1, friendbotUrl: null });
    r.isKikkoAccount = async (a: string) => a === VAULT;
    const hostFunction = (r as unknown as { hostFunction(a: unknown): Promise<{ func: xdr.HostFunction; signer: string }> })
      .hostFunction.bind(r);
    const { func, signer } = await hostFunction(swap);
    expect(signer).toBe(VAULT);
    const { fn, args } = callOf(func);
    expect(fn).toBe("swap");
    expect(args.map((a) => scValToNative(a))).toEqual([VAULT, XLM, 1000n, 900n]);
    expect(r.info().pools).toEqual(POOLS);
    // The other direction and the other pairs go to their own pool.
    const euro = callOf((await hostFunction({ ...swap, tokenIn: "EURC", tokenOut: "XLM" })).func);
    expect([euro.contract, scValToNative(euro.args[1])]).toEqual([EURC_XLM, deployment().tokens.EURC]);
    expect(r.info().features.swap).toBe(true);

    for (const bad of [
      { ...swap, minOut: "0" },
      { ...swap, minOut: undefined },
      { ...swap, amountIn: "-1" },
      { ...swap, tokenIn: "BTC" },
      { ...swap, tokenOut: "XLM" },
      { ...swap, account: TREASURY },
    ]) {
      await expect(hostFunction(bad), JSON.stringify(bad)).rejects.toBeInstanceOf(BadRequest);
    }
    // A page from before there was more than one pool names no other token.
    await expect(hostFunction({ ...swap, tokenOut: undefined })).rejects.toThrow(/out of date/);
    await expect(r.swapQuote("BTC", "XLM", "10")).rejects.toBeInstanceOf(BadRequest);
    await expect(r.swapQuote("XLM", "XLM", "10")).rejects.toBeInstanceOf(BadRequest);
    await expect(r.swapQuote("XLM", "EURC", "0")).rejects.toBeInstanceOf(BadRequest);
  });

  it("builds deposits and withdrawals for a vault", async () => {
    const r = new Relayer(deployment(), Keypair.random(), { payers: 1, friendbotUrl: null });
    r.isKikkoAccount = async (a: string) => a === VAULT;
    const hostFunction = (r as unknown as { hostFunction(a: unknown): Promise<{ func: xdr.HostFunction; signer: string }> })
      .hostFunction.bind(r);
    const add = { type: "addLiquidity" as const, account: VAULT, pair: "XLM/USDC" as const, amountA: "0", amountB: "500", minShares: "10" };
    const dep = await hostFunction(add);
    expect(dep.signer).toBe(VAULT);
    expect(callOf(dep.func).fn).toBe("deposit");
    expect(callOf(dep.func).args.map((a) => scValToNative(a))).toEqual([VAULT, 0n, 500n, 10n]);
    const remove = { type: "removeLiquidity" as const, account: VAULT, pair: "XLM/USDC" as const, shares: "7", minA: "0", minB: "3" };
    const wd = await hostFunction(remove);
    expect(callOf(wd.func).fn).toBe("withdraw");
    expect(callOf(wd.func).args.map((a) => scValToNative(a))).toEqual([VAULT, 7n, 0n, 3n]);

    for (const bad of [
      { ...add, amountA: "0", amountB: "0" },
      { ...add, pair: "XLM/EURC" },
      { ...add, pair: undefined },
      { ...add, minShares: "0" },
      { ...add, amountB: "-5" },
      { ...add, account: TREASURY },
      { ...remove, shares: "0" },
      { ...remove, minA: "x" },
      { ...remove, account: TREASURY },
    ]) {
      await expect(hostFunction(bad), JSON.stringify(bad)).rejects.toBeInstanceOf(BadRequest);
    }
    await expect(r.depositQuote("XLM/USDC", "0", "0")).rejects.toBeInstanceOf(BadRequest);
    await expect(r.swapPool("XLM/USDC", "nope")).rejects.toBeInstanceOf(BadRequest);
  });

  it("is off without a pool", async () => {
    const r = new Relayer(deployment(false), Keypair.random(), { payers: 1, friendbotUrl: null });
    r.isKikkoAccount = async () => true;
    expect(r.info().pools).toBeUndefined();
    expect(r.info().features.swap).toBe(false);
    await expect(r.swapQuote("XLM", "USDC", "10")).rejects.toThrow(/not available/);
    await expect(r.swapPool("XLM/USDC", undefined)).rejects.toThrow(/not available/);
    await expect(
      (r as unknown as { hostFunction(a: unknown): Promise<unknown> }).hostFunction({
        type: "addLiquidity",
        account: VAULT,
        pair: "XLM/USDC",
        amountA: "1",
        amountB: "0",
        minShares: "1",
      }),
    ).rejects.toThrow(/not available/);
  });

  it("lists a vault's shares of every pool, leaving out the empty ones", async () => {
    const r = new Relayer(deployment(), Keypair.random(), { payers: 1, friendbotUrl: null });
    const f = r as unknown as Record<string, unknown>;
    f.view = async (func: xdr.HostFunction) => {
      const { fn, contract } = callOf(func);
      if (fn === "shares_of") return contract === EURC_XLM ? 40n : 0n;
      if (fn === "preview_withdraw") return [3n, 18n];
      throw new Error(fn);
    };
    expect(await r.poolShares(VAULT)).toEqual({ shares: [{ pair: "EURC/XLM", shares: "40", withdraw: ["3", "18"] }] });
    await expect(r.poolShares("nope")).rejects.toBeInstanceOf(BadRequest);
  });

  it("explains pool errors", () => {
    expect(simulationMessage("HostError: Error(Contract, #403)")).toMatch(/price moved/);
    expect(simulationMessage("HostError: Error(Contract, #404)")).toMatch(/cannot fill/);
    expect(simulationMessage("HostError: Error(Contract, #408)")).toMatch(/not updated/);
    expect(simulationMessage("HostError: Error(Contract, #409)")).toMatch(/pool shares/);
  });
});

describe("fees", () => {
  it("leaves a fifth of room on the resource fee, refunded if unused", () => {
    const sim = { minResourceFee: "100000", transactionData: new SorobanDataBuilder().setResourceFee(100_000n) } as unknown as rpc.Api.SimulateTransactionSuccessResponse;
    const raised = withFeeMargin(sim);
    expect(raised.minResourceFee).toBe("120000");
    expect(raised.transactionData.build().resourceFee.toString()).toBe("120000");
  });
});

describe("error messages", () => {
  it("explains Kikko contract errors, also inside a failed account check", () => {
    const failedCheck = "HostError: Error(Auth, InvalidAction)\nEvent log:\n failed account authentication with error Error(Contract, #104)";
    expect(simulationMessage(failedCheck)).toMatch(/spending limit/);
    expect(simulationMessage("HostError: Error(Contract, #202)")).toBe("Not enough approvals yet");
    expect(simulationMessage("HostError: Error(Contract, #302)")).toMatch(/already signed/);
    expect(simulationMessage("HostError: Error(Auth, InvalidAction)")).toMatch(/rejected the signature/);
    expect(simulationMessage("HostError: Error(Contract, #10)")).toBe("Insufficient balance");
  });

  it("finds the vault's reason in the diagnostic events of a refused account check", () => {
    // Shape the testnet RPC returns when an agent key goes over its limit.
    const vault = "CBMH74SZO23KWTM6IFGZLF4J4TD23LJYMF44AWBOCYI5SNENZNXR73QY";
    const events = [
      { event: { type: "diagnostic", body: { v0: { topics: [{ symbol: "fn_call" }], data: { vec: [{ address: vault }] } } } } },
      {
        event: {
          contract_id: vault,
          body: { v0: { topics: [{ symbol: "error" }, { error: { contract: 104 } }], data: { string: "escalating" } } },
        },
      },
      {
        event: {
          body: {
            v0: {
              topics: [{ symbol: "error" }, { error: { auth: "invalid_action" } }],
              data: { vec: [{ string: "failed account authentication with error" }, { address: vault }, { error: { contract: 104 } }] },
            },
          },
        },
      },
    ];
    expect(eventErrorCodes(events)).toEqual(["104", "104"]);
    expect(simulationMessage("HostError: Error(Auth, InvalidAction)", events)).toMatch(/spending limit/);
    expect(simulationMessage("HostError: Error(Auth, InvalidAction)", [])).toMatch(/rejected the signature/);
    expect(eventErrorCodes(undefined)).toEqual([]);
  });
});

describe("proposal races", () => {
  it("runs once even when approvals arrive together or late", async () => {
    const { r, keys, state } = fakeRelayer([1, 2, 3], 2);
    const p = await r.propose(transfer);
    const approve = (i: number) => signTreasuryApproval(p.authEntries, p.validUntilLedger, PASSPHRASE, keys[i]);
    await r.approve(p.id, approve(0));
    const both = await Promise.all([r.approve(p.id, approve(1)), r.approve(p.id, approve(2))]);
    expect(both.every((x) => x.status === "executed" || x.status === "executing")).toBe(true);
    expect(state.submitted).toHaveLength(1);
    expect((await r.proposal(p.id)).status).toBe("executed");
    await expect(r.executeProposal(p.id)).rejects.toThrow(/executed/);
    expect(state.submitted).toHaveLength(1);
  });
});
