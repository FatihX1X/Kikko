import { beforeEach, describe, expect, it, vi } from "vitest";
import { Account, Address, Keypair, nativeToScVal, Operation, rpc, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import {
  actionCall,
  authorizedInvocation,
  createX402Payment,
  decodeX402,
  encodeX402,
  keypairFromSeed,
  X402_HEADERS,
  type Action,
  type PaymentPayload,
  type PaymentRequired,
  type PaymentRequirements,
  type PrepareResponse,
  type SettleResponse,
} from "@kikko/sdk";
import { isPrivateAddress, pinnedOptions, resolvePublic } from "../src/netguard.js";
import { PayerPool } from "../src/payers.js";
import { Chain, RejectedError, type SendResult } from "../src/stellar.js";
import { MemoryPayments } from "../src/store.js";
import { checkTransferEvents, Facilitator, servePaid, type FacilitatorHost } from "../src/x402.js";

const PASSPHRASE = "Test SDF Network ; September 2015";
const VAULT = StrKey.encodeContract(Buffer.alloc(32, 7));
const SHOP = StrKey.encodeContract(Buffer.alloc(32, 9));
const TOKENS = {
  XLM: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
  USDC: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  EURC: "CCUUDM434BMZMYWYDITHFXHDMIVTGGD6T2I5UKNX5BSLXLW7HVR4MCGZ",
};
const owner = keypairFromSeed(new Uint8Array(32).fill(3));
const feePayer = Keypair.random();

const req: PaymentRequirements = {
  scheme: "exact",
  network: "stellar:testnet",
  amount: "100000",
  asset: TOKENS.USDC,
  payTo: SHOP,
  maxTimeoutSeconds: 60,
  extra: { areFeesSponsored: true },
};
const required: PaymentRequired = { x402Version: 2, accepts: [req] };

function unsignedEntry(action: Action, signer = VAULT) {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(signer).toScAddress(),
        nonce: BigInt(Math.floor(Math.random() * 1e12)),
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: authorizedInvocation(actionCall(action, { tokens: TOKENS })),
  });
}

const prepare = async (action: Action): Promise<PrepareResponse> => ({
  authEntries: [unsignedEntry(action).toXDR("base64")],
  latestLedger: 5000,
});

const pay = (requirement = req) =>
  createX402Payment(required, { requirement, token: "USDC" }, { vault: VAULT, signer: { owner }, networkPassphrase: PASSPHRASE, tokens: TOKENS, prepare });

function transferEvent(asset: string, from: string, to: string, amount: bigint, type = xdr.ContractEventType.contract) {
  return new xdr.DiagnosticEvent({
    inSuccessfulContractCall: true,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: (new Address(asset).toScAddress() as unknown as { contractId: never }).contractId,
      type,
      body: xdr.ContractEventBody.v0(
        new xdr.ContractEventV0({
          topics: [
            xdr.ScVal.scvSymbol("transfer"),
            nativeToScVal(from, { type: "address" }),
            nativeToScVal(to, { type: "address" }),
            xdr.ScVal.scvString("USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5"),
          ],
          data: nativeToScVal(amount, { type: "i128" }),
        }),
      ),
    }),
  });
}

/** A relayer stand-in: a real chain object whose network calls are replaced. */
function fakeHost() {
  const chain = new Chain("https://rpc.invalid", PASSPHRASE);
  const pool = new PayerPool(chain, feePayer, 1, null);
  const state = {
    latestLedger: 5000,
    events: [transferEvent(TOKENS.USDC, VAULT, SHOP, 100000n)],
    minResourceFee: "20000",
    simError: null as Error | null,
    send: { hash: "ab".repeat(32), ledger: 5001 } as SendResult,
    submitted: 0,
    kikko: true,
    landed: false,
    notes: [] as unknown[],
  };
  Object.assign(chain, {
    simulate: async () => {
      if (state.simError) throw state.simError;
      return { latestLedger: state.latestLedger, events: state.events, minResourceFee: state.minResourceFee } as unknown;
    },
    submit: async () => {
      state.submitted++;
      return state.send;
    },
  });
  Object.assign(chain.server, {
    getTransaction: async () => ({ status: state.landed ? rpc.Api.GetTransactionStatus.SUCCESS : rpc.Api.GetTransactionStatus.NOT_FOUND }),
  });
  const host: FacilitatorHost = {
    chain,
    pool,
    payments: new MemoryPayments(),
    deployment: { networkPassphrase: PASSPHRASE, tokens: TOKENS },
    isKikkoAccount: async (a) => state.kikko && a === VAULT,
    noteTransfer: async (...args) => {
      state.notes.push(args);
    },
  };
  return { host, state };
}

/** The payment's transaction rebuilt with other operations or source. */
function rebuild(payment: PaymentPayload, edit: (op: Operation.InvokeHostFunction) => xdr.Operation[], source = Keypair.random().publicKey()) {
  const tx = TransactionBuilder.fromXDR(payment.payload.transaction, PASSPHRASE);
  if ("innerTransaction" in tx) throw new Error("fee bump");
  const builder = new TransactionBuilder(new Account(source, "0"), { fee: "100", networkPassphrase: PASSPHRASE });
  for (const op of edit(tx.operations[0] as Operation.InvokeHostFunction)) builder.addOperation(op);
  return { ...payment, payload: { transaction: builder.setTimeout(60).build().toXDR() } };
}

describe("x402 facilitator: what it can check offline", () => {
  let fac: Facilitator;
  beforeEach(() => {
    fac = new Facilitator(fakeHost().host);
  });

  it("supports exact on testnet and names its fee account", () => {
    expect(fac.supported()).toEqual({
      kinds: [{ x402Version: 2, scheme: "exact", network: "stellar:testnet", extra: { areFeesSponsored: true } }],
      extensions: [],
      signers: { "stellar:*": [feePayer.publicKey()] },
    });
  });

  it("accepts a payment that is exactly the asked transfer, signed by the vault", async () => {
    const p = fac.check(await pay(), req);
    expect("isValid" in p).toBe(false);
    if ("isValid" in p) return;
    expect(p).toMatchObject({ from: VAULT, to: SHOP, amount: 100000n, token: "USDC", asset: TOKENS.USDC });
    expect(p.id).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses everything else", async () => {
    const good = await pay();
    const reason = (payload: unknown, r: unknown = req) => {
      const out = fac.check(payload as PaymentPayload, r as PaymentRequirements);
      return "isValid" in out ? out.invalidReason : "ok";
    };
    expect(reason({ ...good, x402Version: 1 })).toBe("invalid_x402_version");
    expect(reason(good, { ...req, scheme: "upto" })).toBe("unsupported_scheme");
    expect(reason(good, { ...req, network: "stellar:pubnet" })).toBe("invalid_network");
    expect(reason(good, { ...req, asset: StrKey.encodeContract(Buffer.alloc(32, 4)) })).toBe("invalid_payment_requirements");
    expect(reason(good, { ...req, amount: "-5" })).toBe("invalid_payment_requirements");
    expect(reason({ ...good, payload: { transaction: "not xdr" } })).toBe("invalid_exact_stellar_payload_malformed");
    // The resource server's price wins over what the payment claims to accept.
    expect(reason(good, { ...req, amount: "200000" })).toBe("invalid_exact_stellar_payload_wrong_amount");
    expect(reason(good, { ...req, payTo: Keypair.random().publicKey() })).toBe("invalid_exact_stellar_payload_wrong_recipient");
    expect(reason(good, { ...req, asset: TOKENS.XLM })).toBe("invalid_exact_stellar_payload_wrong_asset");
    // The fee account must never be the source of what it signs.
    expect(reason(rebuild(good, (op) => [Operation.invokeHostFunction(op)], feePayer.publicKey()))).toBe(
      "invalid_exact_stellar_payload_unsafe_tx_or_op_source",
    );
    expect(reason(rebuild(good, (op) => [Operation.invokeHostFunction({ ...op, source: feePayer.publicKey() })]))).toBe(
      "invalid_exact_stellar_payload_unsafe_tx_or_op_source",
    );
    expect(reason(rebuild(good, (op) => [Operation.invokeHostFunction(op), Operation.invokeHostFunction(op)]))).toBe(
      "invalid_exact_stellar_payload_wrong_operation",
    );
    // Unsigned, missing or extra authorizations.
    const action: Action = { type: "transfer", token: "USDC", from: VAULT, to: SHOP, amount: "100000" };
    expect(reason(rebuild(good, (op) => [Operation.invokeHostFunction({ ...op, auth: [unsignedEntry(action)] })]))).toBe(
      "invalid_exact_stellar_payload_missing_payer_signature",
    );
    expect(reason(rebuild(good, (op) => [Operation.invokeHostFunction({ ...op, auth: [] })]))).toBe("invalid_exact_stellar_payload_no_auth_entries");
    expect(reason(rebuild(good, (op) => [Operation.invokeHostFunction({ ...op, auth: [op.auth![0], op.auth![0]] })]))).toBe(
      "invalid_exact_stellar_payload_unexpected_pending_signatures",
    );
    expect(reason(rebuild(good, (op) => [Operation.invokeHostFunction({ ...op, auth: [unsignedEntry(action, feePayer.publicKey())] })]))).toBe(
      "invalid_exact_stellar_payload_facilitator_in_auth",
    );
    // A classic account signs with Ed25519: only Kikko vaults pay here.
    const classic = Keypair.random().publicKey();
    const fromClassic = rebuild(good, () => [
      Operation.invokeHostFunction({ func: xdr.HostFunction.hostFunctionTypeInvokeContract(new xdr.InvokeContractArgs({
        contractAddress: new Address(TOKENS.USDC).toScAddress(),
        functionName: "transfer",
        args: [nativeToScVal(classic, { type: "address" }), nativeToScVal(SHOP, { type: "address" }), nativeToScVal(100000n, { type: "i128" })],
      })), auth: [] }),
    ]);
    expect(reason(fromClassic)).toBe("invalid_exact_stellar_payer_not_kikko_vault");
  });
});

describe("x402 transfer events", () => {
  const expected = { asset: TOKENS.USDC, from: VAULT, to: SHOP, amount: 100000n };
  const ok = transferEvent(TOKENS.USDC, VAULT, SHOP, 100000n);
  it("wants exactly one transfer of exactly the price", () => {
    expect(checkTransferEvents([ok], expected)).toBeNull();
    // Host diagnostics (calls and returns) are not contract events.
    expect(checkTransferEvents([transferEvent(TOKENS.USDC, VAULT, SHOP, 1n, xdr.ContractEventType.diagnostic), ok], expected)).toBeNull();
    expect(checkTransferEvents([], expected)).toBe("invalid_exact_stellar_payload_no_transfer_events");
    expect(checkTransferEvents([ok, ok], expected)).toBe("invalid_exact_stellar_payload_multiple_transfers");
    expect(checkTransferEvents([transferEvent(TOKENS.XLM, VAULT, SHOP, 100000n)], expected)).toBe("invalid_exact_stellar_payload_event_wrong_asset");
    expect(checkTransferEvents([transferEvent(TOKENS.USDC, SHOP, SHOP, 100000n)], expected)).toBe("invalid_exact_stellar_payload_event_wrong_from");
    expect(checkTransferEvents([transferEvent(TOKENS.USDC, VAULT, VAULT, 100000n)], expected)).toBe("invalid_exact_stellar_payload_event_wrong_to");
    expect(checkTransferEvents([transferEvent(TOKENS.USDC, VAULT, SHOP, 99999n)], expected)).toBe("invalid_exact_stellar_payload_event_wrong_amount");
  });
});

describe("x402 facilitator: verify and settle", () => {
  const body = async (r = req) => ({ x402Version: 2, paymentPayload: await pay(r), paymentRequirements: r });

  it("verifies without sending anything, settles once, and refuses the same payment again", async () => {
    const { host, state } = fakeHost();
    const fac = new Facilitator(host);
    const b = await body();
    expect(await fac.verify(b)).toEqual({ isValid: true, payer: VAULT });
    expect(state.submitted).toBe(0);
    const settled = await fac.settle(b);
    expect(settled).toEqual({ success: true, payer: VAULT, transaction: "ab".repeat(32), network: "stellar:testnet" });
    expect(state.submitted).toBe(1);
    expect(state.notes).toEqual([["USDC", VAULT, SHOP, "100000", "ab".repeat(32), 5001]]);
    const again = await fac.settle(b);
    expect(again).toMatchObject({ success: false, errorReason: "invalid_exact_stellar_payload_already_settled", transaction: "ab".repeat(32) });
    expect(state.submitted).toBe(1);
  });

  it("checks the vault, the signature's lifetime, the events and the fee with the network", async () => {
    const run = async (set: (s: ReturnType<typeof fakeHost>["state"]) => void, maxFeeStroops?: bigint) => {
      const { host, state } = fakeHost();
      set(state);
      const res = await new Facilitator(host, { maxFeeStroops }).verify(await body());
      return res.invalidReason ?? "ok";
    };
    expect(await run(() => undefined)).toBe("ok");
    expect(await run((s) => (s.kikko = false))).toBe("invalid_exact_stellar_payer_not_kikko_vault");
    expect(await run((s) => (s.latestLedger = 5012))).toBe("invalid_exact_stellar_signature_expired");
    expect(await run((s) => (s.latestLedger = 4000))).toBe("invalid_exact_stellar_signature_expiration_too_far");
    expect(await run((s) => (s.events = [...s.events, ...s.events]))).toBe("invalid_exact_stellar_payload_multiple_transfers");
    expect(await run((s) => (s.simError = new RejectedError("Insufficient balance")))).toBe("insufficient_funds");
    expect(await run((s) => (s.simError = new RejectedError("The vault rejected the signature")))).toBe("invalid_exact_stellar_payload_simulation_failed");
    expect(await run(() => undefined, 10_000n)).toBe("invalid_exact_stellar_payload_fee_exceeds_maximum");
  });

  it("lets a failed payment be tried again", async () => {
    const { host, state } = fakeHost();
    const fac = new Facilitator(host);
    const b = await body();
    state.simError = new RejectedError("Insufficient balance");
    expect(await fac.settle(b)).toMatchObject({ success: false, errorReason: "insufficient_funds", transaction: "" });
    state.simError = null;
    expect((await fac.settle(b)).success).toBe(true);
  });

  it("reports a payment that is sent but not yet confirmed, then confirms it", async () => {
    const { host, state } = fakeHost();
    const fac = new Facilitator(host);
    const b = await body();
    state.send = { hash: "cd".repeat(32), ledger: 0, pending: true };
    expect(await fac.settle(b)).toMatchObject({ success: false, errorReason: "settlement_pending", transaction: "cd".repeat(32) });
    expect(await fac.settle(b)).toMatchObject({ success: false, errorReason: "settlement_pending" });
    state.landed = true;
    expect(await fac.settle(b)).toMatchObject({ success: true, transaction: "cd".repeat(32) });
    expect(await fac.settle(b)).toMatchObject({ success: false, errorReason: "invalid_exact_stellar_payload_already_settled" });
    expect(state.submitted).toBe(1);
  });

  it("never starts a payment again once it was sent, however long it takes", async () => {
    const { host, state } = fakeHost();
    const fac = new Facilitator(host);
    const b = await body();
    state.send = { hash: "cd".repeat(32), ledger: 0, pending: true };
    await fac.settle(b);
    vi.setSystemTime(Date.now() + 10 * 60_000);
    try {
      expect(await fac.settle(b)).toMatchObject({ success: false, errorReason: "settlement_pending" });
      state.landed = true;
      expect(await fac.settle(b)).toMatchObject({ success: true, transaction: "cd".repeat(32) });
    } finally {
      vi.useRealTimers();
    }
    expect(state.submitted).toBe(1);
  });
});

describe("x402 paid resource", () => {
  const serve = (fac: Facilitator, paymentHeader?: string) =>
    servePaid(
      fac,
      {
        paymentHeader,
        resource: { url: "https://relayer.example/x402/demo" },
        payTo: SHOP,
        prices: [
          { token: "USDC", amount: "100000" },
          { token: "XLM", amount: "1000000" },
        ],
        tokens: TOKENS,
      },
      async () => ({ secret: 42 }),
    );

  it("asks for payment, then serves a paid request once", async () => {
    const fac = new Facilitator(fakeHost().host);
    const ask = await serve(fac);
    expect(ask.status).toBe(402);
    const asked = decodeX402<PaymentRequired>(ask.headers[X402_HEADERS.required]);
    expect(asked.accepts.map((a) => [a.asset, a.amount])).toEqual([
      [TOKENS.USDC, "100000"],
      [TOKENS.XLM, "1000000"],
    ]);
    const header = encodeX402(await pay());
    const ok = await serve(fac, header);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ secret: 42 });
    expect(decodeX402<SettleResponse>(ok.headers[X402_HEADERS.response]).success).toBe(true);
    const replay = await serve(fac, header);
    expect(replay.status).toBe(402);
    expect(decodeX402<SettleResponse>(replay.headers[X402_HEADERS.response]).errorReason).toBe("invalid_exact_stellar_payload_already_settled");
  });

  it("refuses a payment for a price it did not offer", async () => {
    const fac = new Facilitator(fakeHost().host);
    const cheap = await pay({ ...req, amount: "1" });
    const res = await serve(fac, encodeX402(cheap));
    expect(res.status).toBe(402);
    expect((res.body as PaymentRequired).error).toMatch(/not for one of the accepted prices/);
    expect((await serve(fac, "%%%")).status).toBe(402);
  });
});

describe("links the hosted tools may open", () => {
  it("knows private addresses", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "0:0:0:0:0:ffff:7f00:1", "::7f00:1", "fec0::1", "64:ff9b::7f00:1", "64:ff9b:1::1", "2002:7f00:1::", "2001:db8::1", "2001::1", "192.0.0.8", "192.0.2.1", "203.0.113.9", "198.51.100.7", "nonsense"]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ["8.8.8.8", "1.1.1.1", "172.32.0.1", "192.0.66.1", "2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:8.8.8.8"]) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });

  it("opens plain public https links only", async () => {
    const at = (...ips: string[]) => async () => ips.map((address) => ({ address }));
    expect(await resolvePublic(new URL("https://shop.example/x"), at("2606:4700::1", "8.8.8.8"))).toEqual({ address: "8.8.8.8", family: 4 });
    expect(await resolvePublic(new URL("https://shop.example/x"), at("2606:4700::1"))).toEqual({ address: "2606:4700::1", family: 6 });
    // One private answer among public ones is enough to refuse.
    await expect(resolvePublic(new URL("https://shop.example/x"), at("8.8.8.8", "10.0.0.1"))).rejects.toThrow(/public internet/);
    await expect(resolvePublic(new URL("https://shop.example/x"), at())).rejects.toThrow(/public internet/);
    await expect(resolvePublic(new URL("https://[::ffff:127.0.0.1]/x"))).rejects.toThrow(/public internet/);
    for (const url of ["http://shop.example/", "https://a:b@shop.example/", "https://shop.example:8443/"]) {
      await expect(resolvePublic(new URL(url), at("8.8.8.8")), url).rejects.toThrow(/https|user name/);
    }
  });

  it("connects to the address it checked, whatever the name says later", () => {
    const pin = { address: "8.8.8.8", family: 4 as const };
    const o = pinnedOptions(new URL("https://shop.example/a?b=1"), pin, { headers: { accept: "text/plain" } });
    expect(o).toMatchObject({ hostname: "shop.example", path: "/a?b=1", method: "GET", headers: { accept: "text/plain" } });
    const answers: unknown[] = [];
    const look = o.lookup as unknown as (h: string, opts: object, done: (...a: unknown[]) => void) => void;
    look("shop.example", { all: true }, (...a) => answers.push(a));
    look("shop.example", {}, (...a) => answers.push(a));
    expect(answers).toEqual([[null, [pin]], [null, "8.8.8.8", 4]]);
  });
});
