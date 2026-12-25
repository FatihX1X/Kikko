import { Account, Address, Contract, hash, Keypair, nativeToScVal, Operation, StrKey, TransactionBuilder, xdr, type rpc, type Transaction } from "@stellar/stellar-sdk";
import { fromBase64, keypairFromSeed, SIGNATURE_LEN, SIGNATURE_TTL_LEDGERS, verifyPayload, type RelayerInfo } from "@kikko/sdk";
import { describe, expect, it, vi } from "vitest";
import { allowedOrigin, approvePlan, gainsOf, parseAppRequest, planRequest, RefusedRequest, reviewCalls, tokenAmount, type AppRequest } from "./apps";
import { PASSPHRASE, TOKENS, VAULT } from "./entries.testutil";

const FACTORY = StrKey.encodeContract(Buffer.alloc(32, 20));
const POOL = StrKey.encodeContract(Buffer.alloc(32, 21));
const APP = StrKey.encodeContract(Buffer.alloc(32, 22));
const OLD_VAULT = StrKey.encodeContract(Buffer.alloc(32, 23));
const NOBODY = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const LATEST = 1_000;
const owner = keypairFromSeed(new Uint8Array(32).fill(5));
const info = { networkPassphrase: PASSPHRASE, factory: FACTORY, tokens: TOKENS, relayer: Keypair.random().publicKey(), rpcUrl: "https://rpc.invalid" } as unknown as RelayerInfo;

const adr = (a: string) => new Address(a).toScVal();
const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });

interface Call {
  contract: string;
  fn: string;
  args: xdr.ScVal[];
  sub?: Call[];
}
const tree = (c: Call): xdr.SorobanAuthorizedInvocation =>
  new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(c.contract).toScAddress(), functionName: c.fn, args: c.args }),
    ),
    subInvocations: (c.sub ?? []).map(tree),
  });
const pay = (amount: bigint, from = VAULT): Call => ({ contract: TOKENS.XLM, fn: "transfer", args: [adr(from), adr(APP), i128(amount)] });
const swap: Call = {
  contract: POOL,
  fn: "swap",
  args: [adr(VAULT), adr(TOKENS.XLM), i128(100n), i128(9n)],
  sub: [{ contract: TOKENS.XLM, fn: "transfer", args: [adr(VAULT), adr(POOL), i128(100n)] }],
};

const entry = (c: Call, signer = VAULT) =>
  new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({ address: new Address(signer).toScAddress(), nonce: 7n, signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid() }),
    ),
    rootInvocation: tree(c),
  });
const txOf = (c: Call, auth: xdr.SorobanAuthorizationEntry[] = []): Transaction => {
  const op = new Contract(c.contract).call(c.fn, ...c.args);
  const b = new TransactionBuilder(new Account(NOBODY, "0"), { fee: "100", networkPassphrase: PASSPHRASE });
  if (auth.length === 0) return b.addOperation(op).setTimeout(60).build();
  const bare = new TransactionBuilder(new Account(NOBODY, "0"), { fee: "100", networkPassphrase: PASSPHRASE }).addOperation(op).setTimeout(60).build();
  return b.addOperation(Operation.invokeHostFunction({ func: (bare.operations[0] as Operation.InvokeHostFunction).func, auth })).setTimeout(60).build();
};

/** A network where every call works and asks for `auth`. */
const chain = (auth: xdr.SorobanAuthorizationEntry[], extra: object = {}) => ({
  simulateTransaction: vi.fn(async () => ({ latestLedger: LATEST, events: [], result: { auth, retval: xdr.ScVal.scvVoid() }, ...extra }) as unknown as rpc.Api.SimulateTransactionResponse),
  getLatestLedger: vi.fn(async () => ({ sequence: LATEST }) as rpc.Api.GetLatestLedgerResponse),
});
const request = (method: AppRequest["method"], params: AppRequest["params"]): AppRequest => ({ id: "12345678", method, params, origin: "https://app.example" });
const callRequest = (tx: Transaction, params: AppRequest["params"] = {}) => request("signTransaction", { xdr: tx.toXDR(), submit: true, ...params });

describe("requests from other sites", () => {
  const good = { kikko: 1, type: "request", id: "12345678", method: "connect", params: { networkPassphrase: PASSPHRASE } };

  it("takes requests from https sites and from this computer only", () => {
    expect(allowedOrigin("https://app.example")).toBe(true);
    expect(allowedOrigin("http://localhost:5180")).toBe(true);
    for (const bad of ["http://app.example", "http://localhost.app.example", "null", "file://", "", "chrome-extension://abc"]) expect(allowedOrigin(bad)).toBe(false);
  });

  it("uses the origin the browser reports, never one the message claims", () => {
    expect(parseAppRequest({ ...good, origin: "https://bank.example" }, "https://app.example")?.origin).toBe("https://app.example");
  });

  it("ignores anything that is not a request it knows", () => {
    expect(parseAppRequest(good, "https://app.example")).not.toBeNull();
    for (const bad of [null, "hi", {}, { ...good, kikko: 2 }, { ...good, type: "ready" }, { ...good, method: "exportKey" }, { ...good, id: "<b>" }, { ...good, id: 5 }]) {
      expect(parseAppRequest(bad, "https://app.example")).toBeNull();
    }
    expect(parseAppRequest(good, "http://app.example")).toBeNull();
  });

  it("drops fields of the wrong kind and oversized ones", () => {
    const r = parseAppRequest({ ...good, params: { xdr: 5, authEntry: "A".repeat(100_001), submit: "yes", address: ["x"] } }, "https://app.example")!;
    expect(r.params).toEqual({ xdr: undefined, authEntry: undefined, submit: false, address: undefined, networkPassphrase: undefined });
  });
});

describe("what an approval lets out of the vault", () => {
  it("finds a transfer nested in another call", () => {
    const r = reviewCalls([tree(swap)], VAULT, FACTORY);
    expect(r.outflows).toEqual([{ kind: "pay", token: TOKENS.XLM, amount: 100n, to: POOL }]);
    expect(r.others.map((c) => c.fn)).toEqual(["swap"]);
  });

  it("shows allowances and burns, and leaves other people's coins out", () => {
    const approve: Call = { contract: TOKENS.USDC, fn: "approve", args: [adr(VAULT), adr(APP), i128(5n), nativeToScVal(2_000, { type: "u32" })] };
    const burn: Call = { contract: TOKENS.USDC, fn: "burn", args: [adr(VAULT), i128(3n)] };
    const r = reviewCalls([tree(approve), tree(burn), tree(pay(1n, APP))], VAULT, FACTORY);
    expect(r.outflows).toEqual([
      { kind: "allow", token: TOKENS.USDC, amount: 5n, to: APP, until: 2_000 },
      { kind: "burn", token: TOKENS.USDC, amount: 3n, to: null },
    ]);
    expect(r.others.map((c) => c.fn)).toEqual(["transfer"]);
  });

  it("names a call hidden under a harmless one", () => {
    const r = reviewCalls([tree({ ...pay(1n), sub: [{ contract: APP, fn: "drain", args: [adr(VAULT)] }] })], VAULT, FACTORY);
    expect(r.others.map((c) => c.fn)).toEqual(["drain"]);
  });

  it.each([
    ["the vault", { contract: VAULT, fn: "add_agent", args: [] }],
    ["the vault, whatever the function", { contract: VAULT, fn: "transfer", args: [adr(VAULT), adr(APP), i128(1n)] }],
    ["the factory", { contract: FACTORY, fn: "deploy", args: [] }],
    ["another vault's recovery", { contract: OLD_VAULT, fn: "approve_recovery", args: [adr(VAULT)] }],
  ])("never signs a call on %s, not even a nested one", (_, call) => {
    for (const c of [call, { contract: APP, fn: "hello", args: [], sub: [call] }] as Call[]) {
      let error: unknown;
      try {
        reviewCalls([tree(c)], VAULT, FACTORY);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(RefusedRequest);
      expect((error as RefusedRequest).why).toBe("harmful");
    }
  });

  it("nets out what comes in from the token events", () => {
    const event = (token: string, from: string, to: string, amount: bigint) =>
      new xdr.DiagnosticEvent({
        inSuccessfulContractCall: true,
        event: new xdr.ContractEvent({
          ext: xdr.ExtensionPoint.v0(),
          contractId: (new Address(token).toScAddress() as unknown as { contractId: never }).contractId,
          type: xdr.ContractEventType.contract,
          body: xdr.ContractEventBody.v0(
            new xdr.ContractEventV0({ topics: [xdr.ScVal.scvSymbol("transfer"), adr(from), adr(to), xdr.ScVal.scvString("X")], data: i128(amount) }),
          ),
        }),
      });
    const events = [event(TOKENS.XLM, VAULT, POOL, 100n), event(TOKENS.USDC, POOL, VAULT, 9n), event(TOKENS.USDC, POOL, APP, 50n), event(TOKENS.XLM, POOL, VAULT, 40n)];
    expect([...gainsOf(events, VAULT)]).toEqual([[TOKENS.USDC, 9n]]);
  });

  it("writes amounts with any number of decimals", () => {
    expect(tokenAmount(12_345n, 3)).toBe("12.345");
    expect(tokenAmount(12_345_670_000_000n, 7)).toBe("1,234,567");
    expect(tokenAmount(5n, 7)).toBe("0.0000005");
    expect(tokenAmount(1_000n, 0)).toBe("1,000");
  });
});

describe("reading a request", () => {
  it("asks Stellar what the call needs, from an account that approves nothing", async () => {
    const server = chain([entry(swap)]);
    const plan = await planRequest(callRequest(txOf(swap)), VAULT, info, server);
    expect(plan).toMatchObject({ kind: "call", submit: true, mine: [0] });
    const probe = (server.simulateTransaction.mock.calls as unknown as [Transaction][])[0][0];
    expect(probe.source).toBe(info.relayer);
    expect((probe.operations[0] as Operation.InvokeHostFunction).auth).toEqual([]);
  });

  it.each<[string, AppRequest, RegExp]>([
    ["another network", callRequest(txOf(pay(1n)), { networkPassphrase: "Public Global Stellar Network ; September 2015" }), /another Stellar network/],
    ["another vault", callRequest(txOf(pay(1n)), { address: OLD_VAULT }), /not the one in this browser/],
    ["something unreadable", request("signTransaction", { xdr: "AAAA" }), /cannot read/],
    ["nothing", request("signTransaction", {}), /cannot read/],
  ])("refuses %s", async (_, req, reason) => {
    await expect(planRequest(req, VAULT, info, chain([entry(pay(1n))]))).rejects.toThrow(reason);
  });

  it("refuses payments only a regular account can make", async () => {
    const tx = new TransactionBuilder(new Account(NOBODY, "0"), { fee: "100", networkPassphrase: PASSPHRASE })
      .addOperation(Operation.bumpSequence({ bumpTo: "5" }))
      .setTimeout(60)
      .build();
    await expect(planRequest(callRequest(tx), VAULT, info, chain([]))).rejects.toThrow(/regular G/);
  });

  it("refuses calls on the vault before asking the network anything", async () => {
    const server = chain([]);
    await expect(planRequest(callRequest(txOf({ contract: VAULT, fn: "rotate_key", args: [] })), VAULT, info, server)).rejects.toThrow(/never signs that/);
    expect(server.simulateTransaction).not.toHaveBeenCalled();
  });

  it("reviews the authorization the app sent, not the call it is attached to", async () => {
    const big = entry(pay(999n));
    const plan = await planRequest(callRequest(txOf(pay(1n), [big])), VAULT, info, chain([]));
    expect(plan.review.outflows[0].amount).toBe(999n);
  });

  it("does not send a call that someone else must approve too", async () => {
    const auth = [entry(pay(1n)), entry(pay(1n, APP), APP)];
    await expect(planRequest(callRequest(txOf(pay(1n))), VAULT, info, chain(auth))).rejects.toThrow(/someone else's approval/);
    await expect(planRequest(callRequest(txOf(pay(1n)), { submit: false }), VAULT, info, chain(auth))).resolves.toMatchObject({ mine: [0] });
  });

  it("refuses a call that needs nothing from the vault", async () => {
    await expect(planRequest(callRequest(txOf(pay(1n, APP))), VAULT, info, chain([entry(pay(1n, APP), APP)]))).rejects.toThrow(/needs no approval/);
  });

  it("tells an empty vault from a call that fails for another reason", async () => {
    const failing = (error: string) => ({ ...chain([]), simulateTransaction: vi.fn(async () => ({ error, latestLedger: LATEST, events: [] }) as unknown as rpc.Api.SimulateTransactionResponse) });
    await expect(planRequest(callRequest(txOf(pay(1n))), VAULT, info, failing("HostError: Error(Contract, #10)"))).rejects.toMatchObject({ why: "short" });
    await expect(planRequest(callRequest(txOf(pay(1n))), VAULT, info, failing("HostError: Error(Contract, #77)"))).rejects.toMatchObject({ why: null });
  });
});

describe("a lone authorization", () => {
  const preimage = (c: Call, until = LATEST + 100, passphrase = PASSPHRASE) =>
    xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
      new xdr.HashIdPreimageSorobanAuthorization({ networkId: hash(passphrase), nonce: 7n, signatureExpirationLedger: until, invocation: tree(c) } as never),
    ).toXDR("base64");
  const plan = (authEntry: string) => planRequest(request("signAuthEntry", { authEntry }), VAULT, info, chain([]));

  it("reads a whole entry and a bare preimage", async () => {
    await expect(plan(entry(swap).toXDR("base64"))).resolves.toMatchObject({ kind: "entry" });
    await expect(plan(preimage(swap))).resolves.toMatchObject({ kind: "payload" });
  });

  it("refuses entries for another account", async () => {
    await expect(plan(entry(pay(1n, APP), APP).toXDR("base64"))).rejects.toThrow(/another account/);
  });

  it("refuses preimages that are expired, valid for too long or for another network", async () => {
    await expect(plan(preimage(swap, LATEST))).rejects.toThrow(/expired/);
    await expect(plan(preimage(swap, LATEST + 100_000))).rejects.toThrow(/too long/);
    await expect(plan(preimage(swap, LATEST + 100, "Public Global Stellar Network ; September 2015"))).rejects.toThrow(/another Stellar network/);
  });

  it("refuses a preimage that could belong to an earlier vault with the same key", async () => {
    await expect(plan(preimage({ contract: OLD_VAULT, fn: "rotate_key", args: [nativeToScVal(new Uint8Array(32))] }))).rejects.toThrow(/cannot tell/);
    await expect(plan(preimage(pay(1n, OLD_VAULT)))).rejects.toThrow(/cannot tell/);
  });

  it("refuses what never may be signed, in either form", async () => {
    const bad: Call = { contract: VAULT, fn: "set_guard", args: [adr(VAULT)] };
    await expect(plan(entry(bad).toXDR("base64"))).rejects.toMatchObject({ why: "harmful" });
    await expect(plan(preimage(bad))).rejects.toMatchObject({ why: "harmful" });
    await expect(plan("AAAA")).rejects.toThrow(/cannot read/);
  });

  it("signs a preimage's hash with the vault's key", async () => {
    const text = preimage(swap);
    const signed = await approvePlan({ plan: await plan(text), vault: VAULT, keypair: owner, info, submit: vi.fn(), server: chain([]) });
    const payload = Uint8Array.from(hash(xdr.HashIdPreimage.fromXDR(text, "base64").toXDR()));
    const got = fromBase64((signed as { signedAuthEntry: string }).signedAuthEntry);
    expect(got.length).toBe(SIGNATURE_LEN);
    expect(verifyPayload(got, payload, owner.publicKey)).toBe(true);
  });
});

describe("approving", () => {
  it("hands the relayer exactly the call and entries that were shown, now signed", async () => {
    const server = chain([entry(swap)]);
    const tx = txOf(swap);
    const plan = await planRequest(callRequest(tx), VAULT, info, server);
    const submit = vi.fn(async (_func: string, _entries: string[]) => ({ hash: "ab", ledger: 5 }));
    const onSigned = vi.fn();
    const result = await approvePlan({ plan, vault: VAULT, keypair: owner, info, submit, server, onSigned });
    expect(result).toMatchObject({ hash: "ab", status: "success", signerAddress: VAULT });
    expect(onSigned).toHaveBeenCalledOnce();

    const [func, entries] = submit.mock.calls[0];
    expect(func).toBe((tx.operations[0] as Operation.InvokeHostFunction).func.toXDR("base64"));
    const signed = xdr.SorobanAuthorizationEntry.fromXDR(entries[0], "base64");
    expect(signed.rootInvocation.equals(tree(swap))).toBe(true);
    const creds = (signed.credentials as unknown as { address: xdr.SorobanAddressCredentials }).address;
    expect(creds.signatureExpirationLedger).toBe(LATEST + SIGNATURE_TTL_LEDGERS);
    expect(creds.signature.type).toBe("scvBytes");
  });

  it("says when a call was sent but is not confirmed yet", async () => {
    const server = chain([entry(pay(1n))]);
    const plan = await planRequest(callRequest(txOf(pay(1n))), VAULT, info, server);
    const submit = async () => ({ hash: "ab", ledger: 0, pending: true as const });
    expect(await approvePlan({ plan, vault: VAULT, keypair: owner, info, submit, server })).toMatchObject({ status: "pending" });
  });

  it("gives a call back to the app with others' approvals still open", async () => {
    const theirs = entry(pay(1n, APP), APP);
    const server = chain([entry(pay(1n)), theirs]);
    const plan = await planRequest(callRequest(txOf(pay(1n)), { submit: false }), VAULT, info, server);
    const submit = vi.fn();
    const result = (await approvePlan({ plan, vault: VAULT, keypair: owner, info, submit, server })) as { signedTxXdr: string };
    expect(submit).not.toHaveBeenCalled();
    const tx = TransactionBuilder.fromXDR(result.signedTxXdr, PASSPHRASE) as Transaction;
    const auth = (tx.operations[0] as Operation.InvokeHostFunction).auth!;
    expect(auth[1].equals(theirs)).toBe(true);
    expect((auth[0].credentials as unknown as { address: xdr.SorobanAddressCredentials }).address.signature.type).toBe("scvBytes");
  });
});
