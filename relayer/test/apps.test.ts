import { beforeEach, describe, expect, it } from "vitest";
import { Address, Keypair, nativeToScVal, StrKey, xdr } from "@stellar/stellar-sdk";
import { keypairFromSeed, signAuthEntry } from "@kikko/sdk";
import { APP_CALL_MAX_FEE_STROOPS, AppCalls, type AppCallHost } from "../src/apps.js";
import { PayerPool } from "../src/payers.js";
import { Chain, invokeContract, RejectedError, type SendResult } from "../src/stellar.js";

const PASSPHRASE = "Test SDF Network ; September 2015";
const VAULT = StrKey.encodeContract(Buffer.alloc(32, 7));
const OTHER = StrKey.encodeContract(Buffer.alloc(32, 8));
const APP = StrKey.encodeContract(Buffer.alloc(32, 9));
const FACTORY = StrKey.encodeContract(Buffer.alloc(32, 10));
const TOKENS = { XLM: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC" };
const owner = keypairFromSeed(new Uint8Array(32).fill(3));
const LATEST = 5000;

const func = (contract = APP, fn = "deposit") => invokeContract(contract, fn, [new Address(VAULT).toScVal()]);
const b64 = (f: xdr.HostFunction) => f.toXDR("base64");
function unsigned(f: xdr.HostFunction, signer = VAULT) {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({ address: new Address(signer).toScAddress(), nonce: 1n, signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid() }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn((f as unknown as { invokeContract: xdr.InvokeContractArgs }).invokeContract),
      subInvocations: [],
    }),
  });
}
const signed = async (f: xdr.HostFunction, signer = VAULT, until = LATEST + 60) =>
  (await signAuthEntry(unsigned(f, signer), owner.secretKey, until, PASSPHRASE)).toXDR("base64");

const transfer = (from: string, to: string, amount: bigint) =>
  new xdr.DiagnosticEvent({
    inSuccessfulContractCall: true,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: (new Address(TOKENS.XLM).toScAddress() as unknown as { contractId: never }).contractId,
      type: xdr.ContractEventType.contract,
      body: xdr.ContractEventBody.v0(
        new xdr.ContractEventV0({
          topics: [xdr.ScVal.scvSymbol("transfer"), nativeToScVal(from, { type: "address" }), nativeToScVal(to, { type: "address" }), xdr.ScVal.scvString("native")],
          data: nativeToScVal(amount, { type: "i128" }),
        }),
      ),
    }),
  });

function setup() {
  const chain = new Chain("https://rpc.invalid", PASSPHRASE);
  const state = {
    sim: { latestLedger: LATEST, events: [] as xdr.DiagnosticEvent[], minResourceFee: "50000", transactionData: {}, result: {} } as Record<string, unknown>,
    simError: null as Error | null,
    send: { hash: "ab".repeat(32), ledger: LATEST + 1 } as SendResult,
    caps: [] as (bigint | undefined)[],
    kikko: true,
    notes: [] as unknown[][],
  };
  Object.assign(chain, {
    simulate: async () => {
      if (state.simError) throw state.simError;
      return state.sim;
    },
    submit: async (_op: unknown, _payer: unknown, cap?: bigint) => {
      state.caps.push(cap);
      return state.send;
    },
  });
  const host: AppCallHost = {
    chain,
    pool: new PayerPool(chain, Keypair.random(), 1, null),
    deployment: { networkPassphrase: PASSPHRASE, tokens: TOKENS, factory: FACTORY },
    isKikkoAccount: async (a) => state.kikko && a === VAULT,
    noteTransfer: async (...args) => void state.notes.push(args),
  };
  return { apps: new AppCalls(host), state };
}

describe("calls a vault approved in another app", () => {
  let t: ReturnType<typeof setup>;
  beforeEach(() => {
    t = setup();
  });

  it("sends a signed call and pays its fee, up to the limit", async () => {
    t.state.sim.events = [transfer(VAULT, APP, 100n), transfer(APP, OTHER, 100n), transfer(APP, VAULT, 7n)];
    await expect(t.apps.submit(b64(func()), [await signed(func())])).resolves.toEqual({ hash: "ab".repeat(32), ledger: LATEST + 1 });
    expect(t.state.caps).toEqual([APP_CALL_MAX_FEE_STROOPS]);
    // Only what moved in or out of the vault goes into its history.
    expect(t.state.notes.map((n) => n.slice(0, 4))).toEqual([
      ["XLM", VAULT, APP, "100"],
      ["XLM", APP, VAULT, "7"],
    ]);
  });

  it("says when it is not confirmed yet, and writes no history then", async () => {
    t.state.send = { hash: "cd".repeat(32), ledger: 0, pending: true };
    t.state.sim.events = [transfer(VAULT, APP, 100n)];
    await expect(t.apps.submit(b64(func()), [await signed(func())])).resolves.toMatchObject({ pending: true });
    expect(t.state.notes).toEqual([]);
  });

  it("refuses anything but a contract call with signatures from one vault", async () => {
    const good = await signed(func());
    const wasm = xdr.HostFunction.hostFunctionTypeUploadContractWasm(Buffer.from([1, 2, 3]));
    const source = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: unsigned(func()).rootInvocation,
    }).toXDR("base64");
    const bad: [unknown, unknown, RegExp][] = [
      ["nonsense", [good], /could not be read/],
      [undefined, [good], /could not be read/],
      [b64(wasm), [good], /Only contract calls/],
      [b64(func()), [], /1 to 5/],
      [b64(func()), good, /1 to 5/],
      [b64(func()), Array(6).fill(good), /1 to 5/],
      [b64(func()), ["nonsense"], /Malformed/],
      [b64(func()), [unsigned(func()).toXDR("base64")], /signed by the same Kikko vault/],
      [b64(func()), [good, await signed(func(), OTHER)], /signed by the same Kikko vault/],
      // Would be approved by whoever pays the fee, which is the relayer itself.
      [b64(func()), [source], /signed by the same Kikko vault/],
      [b64(func()), [good, source], /signed by the same Kikko vault/],
    ];
    for (const [f, entries, reason] of bad) await expect(t.apps.submit(f, entries)).rejects.toThrow(reason);
    expect(t.state.caps).toEqual([]);
  });

  it("leaves changes to a vault to Kikko's own actions", async () => {
    for (const target of [VAULT, FACTORY]) {
      const f = func(target, "upgrade");
      await expect(t.apps.submit(b64(f), [await signed(f)])).rejects.toThrow(/in Kikko itself/);
    }
  });

  it("pays for Kikko vaults only", async () => {
    t.state.kikko = false;
    await expect(t.apps.submit(b64(func()), [await signed(func())])).rejects.toThrow(/Only Kikko vaults/);
  });

  it("sends nothing that fails in a simulation, has expired or costs too much", async () => {
    const entry = await signed(func());
    t.state.simError = new RejectedError("The vault rejected the signature");
    await expect(t.apps.submit(b64(func()), [entry])).rejects.toThrow(/rejected the signature/);
    t.state.simError = null;
    await expect(t.apps.submit(b64(func()), [await signed(func(), VAULT, LATEST)])).rejects.toThrow(/expired/);
    t.state.sim.minResourceFee = "9000000";
    await expect(t.apps.submit(b64(func()), [entry])).rejects.toThrow(/higher than Kikko pays/);
    // Bringing archived data back is part of the price.
    t.state.sim.minResourceFee = "5000000";
    t.state.sim.restorePreamble = { minResourceFee: "4000000", transactionData: {} };
    await expect(t.apps.submit(b64(func()), [entry])).rejects.toThrow(/higher than Kikko pays/);
    expect(t.state.caps).toEqual([]);
  });
});
