import { useSyncExternalStore } from "react";
import { Account, Address, hash, Operation, rpc, scValToNative, StrKey, TransactionBuilder, xdr, type Transaction } from "@stellar/stellar-sdk";
import {
  decodeAuthEntry,
  describeInvocation,
  entrySigner,
  signAuthEntry,
  NOT_ENOUGH,
  signPayload,
  SIGNATURE_TTL_LEDGERS,
  simulateTransaction,
  simulationError,
  toBase64,
  type InvocationSummary,
  type PqKeypair,
  type RelayerInfo,
  type SubmitResponse,
} from "@kikko/sdk";
import { readContract } from "./chainRead";
import { shortAddress } from "./format";
import { tokenSymbolOf } from "./describe";

/**
 * Other web apps asking for this vault's approval.
 *
 * An app loads `connect.js` (in `public/`), which opens Kikko in a small
 * window and passes one request to it with `postMessage`. The browser says
 * which site a message came from, so a site cannot pose as another one. The
 * vault then signs exactly the authorization the person was shown, or nothing.
 */

const PROTOCOL = 1;
/** SEP-43 error codes. */
export const CODE = { internal: -1, network: -2, invalid: -3, refused: -4 } as const;

export type AppMethod = "connect" | "signTransaction" | "signAuthEntry";
const METHODS: readonly AppMethod[] = ["connect", "signTransaction", "signAuthEntry"];
const MAX_XDR = 100_000;

export interface AppRequest {
  id: string;
  method: AppMethod;
  params: {
    xdr?: string;
    authEntry?: string;
    submit?: boolean;
    address?: string;
    networkPassphrase?: string;
  };
  /** The asking site, as the browser reports it. */
  origin: string;
}

/* ------------------------------------------------------------------ */
/* The request in this window                                          */
/* ------------------------------------------------------------------ */

/** Sites served over https, or from this computer. */
export function allowedOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return url.protocol === "https:" || (url.protocol === "http:" && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname));
  } catch {
    return false;
  }
}

/** Reads a message as a request, or null when it is not one. */
export function parseAppRequest(data: unknown, origin: string): AppRequest | null {
  const d = data as { kikko?: unknown; type?: unknown; id?: unknown; method?: unknown; params?: unknown } | null;
  if (!d || typeof d !== "object" || d.kikko !== PROTOCOL || d.type !== "request" || !allowedOrigin(origin)) return null;
  if (typeof d.id !== "string" || !/^[0-9a-z-]{8,64}$/i.test(d.id) || !METHODS.includes(d.method as AppMethod)) return null;
  const p = (d.params && typeof d.params === "object" ? d.params : {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" && v.length <= MAX_XDR ? v : undefined);
  return {
    id: d.id,
    method: d.method as AppMethod,
    params: {
      xdr: text(p.xdr),
      authEntry: text(p.authEntry),
      submit: p.submit === true,
      address: text(p.address),
      networkPassphrase: text(p.networkPassphrase),
    },
    origin,
  };
}

let current: AppRequest | null = null;
let answered = false;
let closing: number | undefined;
let listening = false;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((l) => l());

const opener = (): Window | null => (typeof window !== "undefined" && window.opener && window.opener !== window ? (window.opener as Window) : null);

/** Whether another site opened this window. */
export const openedByApp = (): boolean => opener() !== null;

/** Starts taking requests from the site that opened this window, and tells it that Kikko is up. */
export function listenForApps(): void {
  const from = opener();
  if (!from) return;
  if (!listening) {
    listening = true;
    window.addEventListener("message", (e) => {
      if (e.source !== opener()) return;
      const request = parseAppRequest(e.data, e.origin);
      // One request per window: what is on screen can never be swapped for something else.
      if (!request || current) return;
      current = request;
      answered = false;
      changed();
    });
    // The site reused this window for its next request.
    window.addEventListener("hashchange", () => {
      if (!window.location.hash.startsWith("#/apps?") || (current && !answered)) return;
      window.clearTimeout(closing);
      current = null;
      changed();
      hello();
    });
  }
  if (!current) hello();
}

// Says nothing but "Kikko is open", so any site may read it. Answers go to the asking site only.
const hello = () => opener()?.postMessage({ kikko: PROTOCOL, type: "ready" }, "*");

/** The request that still waits for an answer, if any. */
export const waitingApp = (): AppRequest | null => (current && !answered ? current : null);

export function useAppRequest(): AppRequest | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
}

/** Answers the site, once. */
export function answerApp(request: AppRequest, answer: { result: unknown } | { error: { code: number; message: string } }): void {
  if (current !== request || answered) return;
  answered = true;
  opener()?.postMessage({ kikko: PROTOCOL, type: "response", id: request.id, ...answer }, request.origin);
}

/** Closes this window after a moment. */
export function closeSoon(ms = 0): void {
  window.clearTimeout(closing);
  closing = window.setTimeout(() => window.close(), ms);
}

/* ------------------------------------------------------------------ */
/* Connected sites                                                     */
/* ------------------------------------------------------------------ */

const APPS_KEY = "kikko.apps";
const MAX_APPS = 100;

export interface ConnectedApp {
  origin: string;
  /** The vault it may ask. */
  vault: string;
  /** When it was connected (ms since epoch). */
  at: number;
}

export function connectedApps(): ConnectedApp[] {
  try {
    const list = JSON.parse(localStorage.getItem(APPS_KEY) ?? "[]") as ConnectedApp[];
    return Array.isArray(list)
      ? list.filter((a) => a && typeof a.origin === "string" && allowedOrigin(a.origin) && typeof a.vault === "string" && typeof a.at === "number")
      : [];
  } catch {
    return [];
  }
}

function saveApps(list: ConnectedApp[]): void {
  try {
    localStorage.setItem(APPS_KEY, JSON.stringify(list.slice(0, MAX_APPS)));
  } catch {
    /* storage unavailable: the site asks to connect again next time */
  }
}

const same = (a: ConnectedApp, origin: string, vault: string) => a.origin === origin && a.vault === vault;

export const isConnected = (origin: string, vault: string): boolean => connectedApps().some((a) => same(a, origin, vault));

export function connectApp(origin: string, vault: string): void {
  saveApps([{ origin, vault, at: Date.now() }, ...connectedApps().filter((a) => !same(a, origin, vault))]);
}

export function disconnectApp(origin: string, vault: string): void {
  saveApps(connectedApps().filter((a) => !same(a, origin, vault)));
}

/** Drops every connected site, with the vault itself. */
export function forgetApps(): void {
  saveApps([]);
}

/* ------------------------------------------------------------------ */
/* What an approval would allow                                        */
/* ------------------------------------------------------------------ */

/** A request Kikko does not pass on to the person: broken, or never allowed. */
export class RefusedRequest extends Error {
  constructor(
    message: string,
    /** `harmful`: the site asked for power over the vault itself. `short`: the vault does not hold enough. */
    readonly why: "harmful" | "short" | null = null,
  ) {
    super(message);
  }
}

/** Something the approval lets leave the vault. */
export interface Outflow {
  kind: "pay" | "burn" | "allow";
  token: string;
  amount: bigint;
  to: string | null;
  /** For an allowance: the last ledger it can be used in. */
  until?: number;
}

export interface Review {
  /** The approved calls, one tree per authorization. */
  calls: InvocationSummary[];
  outflows: Outflow[];
  /** Every approved call, nested ones too, that `outflows` does not already explain. */
  others: InvocationSummary[];
}

const MAX_CALLS = 40;
/** Another vault's guardians use these: they decide who gets that vault. */
const GUARDIAN_CALLS = new Set(["approve_recovery", "withdraw_approval"]);

/** Calls that change a vault are made in Kikko only, never for an app. */
function checkTarget(contract: string, fn: string, vault: string, factory: string): void {
  if (contract === vault || contract === factory) {
    throw new RefusedRequest(`This app tried to change your vault itself (${fn}). Kikko never signs that for an app.`, "harmful");
  }
  if (GUARDIAN_CALLS.has(fn)) {
    throw new RefusedRequest(`This app tried to use your say in someone else's recovery (${fn}). Kikko never signs that for an app.`, "harmful");
  }
}

const isAmount = (v: unknown): v is bigint => typeof v === "bigint" && v >= 0n;

/** What a token call takes from `vault`, by the same rules as the vault's own daily limit. */
function outflowOf(s: InvocationSummary, vault: string): Outflow | null {
  const [from, second, third, fourth] = s.args;
  if (from !== vault) return null;
  if (s.fn === "transfer" && s.args.length === 3 && isAmount(third)) return { kind: "pay", token: s.contract, amount: third, to: String(second) };
  if (s.fn === "approve" && s.args.length === 4 && isAmount(third)) {
    return { kind: "allow", token: s.contract, amount: third, to: String(second), until: Number(fourth) };
  }
  if (s.fn === "burn" && s.args.length === 2 && isAmount(second)) return { kind: "burn", token: s.contract, amount: second, to: null };
  return null;
}

/**
 * Lists everything a set of authorizations allows. An authorization names
 * every call it covers, so nothing can move that is not in this list. Throws
 * for calls that would change the vault: those are made in Kikko only.
 */
export function reviewCalls(roots: xdr.SorobanAuthorizedInvocation[], vault: string, factory: string): Review {
  let calls: InvocationSummary[];
  try {
    calls = roots.map(describeInvocation);
  } catch {
    throw new RefusedRequest("Kikko could not read what this app asks for, so nothing was signed.");
  }
  const outflows: Outflow[] = [];
  const others: InvocationSummary[] = [];
  let count = 0;
  const visit = (s: InvocationSummary) => {
    if (++count > MAX_CALLS) throw new RefusedRequest("This app asks for too many calls at once.");
    if (!s.contract) throw new RefusedRequest("This app asks your vault to create a contract. Kikko does not sign that.");
    checkTarget(s.contract, s.fn, vault, factory);
    const out = outflowOf(s, vault);
    if (out) outflows.push(out);
    else others.push(s);
    s.subInvocations.forEach(visit);
  };
  calls.forEach(visit);
  return { calls, outflows, others };
}

/** Whether a call names `address` among its arguments. */
const mentions = (value: unknown, address: string): boolean =>
  value === address ||
  (Array.isArray(value) && value.some((v) => mentions(v, address))) ||
  (!!value && typeof value === "object" && !(value instanceof Uint8Array) && Object.values(value).some((v) => mentions(v, address)));

/** What the vault should receive, from the token events of a simulated call. */
export function gainsOf(events: readonly xdr.DiagnosticEvent[], vault: string): Map<string, bigint> {
  const net = new Map<string, bigint>();
  for (const { event } of events) {
    if (event.type.name !== "contract" || !event.contractId) continue;
    try {
      const { topics, data } = event.body.v0;
      const kind = topics[0]?.type === "scvSymbol" ? String(topics[0].sym) : "";
      if (kind !== "transfer" && kind !== "mint" && kind !== "burn") continue;
      const names = topics.slice(1).map((t) => (t.type === "scvAddress" ? Address.fromScVal(t).toString() : ""));
      const raw = scValToNative(data) as unknown;
      const amount = typeof raw === "bigint" ? raw : (raw as { amount?: unknown } | null)?.amount;
      if (!isAmount(amount)) continue;
      const id = event.contractId as unknown as Uint8Array | { value: Uint8Array };
      const token = StrKey.encodeContract(id instanceof Uint8Array ? id : id.value);
      const came = kind === "transfer" ? names[1] === vault : kind === "mint" && names.includes(vault);
      const went = kind !== "mint" && names[0] === vault;
      const change = (came ? amount : 0n) - (went ? amount : 0n);
      if (change !== 0n) net.set(token, (net.get(token) ?? 0n) + change);
    } catch {
      /* not a token event after all */
    }
  }
  return new Map([...net].filter(([, v]) => v > 0n));
}

export interface TokenName {
  symbol: string;
  decimals: number;
  /** One of the coins Kikko knows. Anyone can make another token with the same name. */
  known: boolean;
}

/** A token's name for showing amounts, or null when the contract does not give one. */
export async function tokenName(info: RelayerInfo, contract: string): Promise<TokenName | null> {
  const known = tokenSymbolOf(info, contract);
  if (known) return { symbol: known, decimals: 7, known: true };
  try {
    const [symbol, decimals] = await Promise.all([readContract(info, contract, "symbol"), readContract(info, contract, "decimals")]);
    const clean = String(symbol).replace(/[^\x20-\x7e]/g, "").trim().slice(0, 12);
    if (!clean || !Number.isInteger(Number(decimals)) || Number(decimals) < 0 || Number(decimals) > 30) return null;
    return { symbol: clean, decimals: Number(decimals), known: false };
  } catch {
    return null;
  }
}

/** `12345n` with 3 decimals -> "12.345". */
export function tokenAmount(amount: bigint, decimals: number): string {
  const digits = amount.toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = decimals ? digits.slice(-decimals).replace(/0+$/, "") : "";
  return frac ? `${whole}.${frac}` : whole;
}

/* ------------------------------------------------------------------ */
/* Reading a request                                                   */
/* ------------------------------------------------------------------ */

/** Most signatures one request may need. */
const MAX_ENTRIES = 5;
/** Longest a bare signature may stay valid: about an hour of ledgers. */
const MAX_VALID_LEDGERS = 720;

type Entry = xdr.SorobanAuthorizationEntry;

/** A request, read and ready to be shown. Signing uses exactly these objects. */
export type AppPlan = { review: Review; gains: Map<string, bigint>; latestLedger: number } & (
  | { kind: "call"; tx: Transaction; func: xdr.HostFunction; entries: Entry[]; mine: number[]; submit: boolean }
  | { kind: "entry"; entry: Entry }
  | { kind: "payload"; payload: Uint8Array }
);

const unsigned = (e: Entry): boolean => {
  const c = e.credentials;
  if (c.type === "sorobanCredentialsAddress") return c.address.signature.type === "scvVoid" || isEmptyVec(c.address.signature);
  if (c.type === "sorobanCredentialsAddressV2") return c.addressV2.signature.type === "scvVoid" || isEmptyVec(c.addressV2.signature);
  return false;
};
const isEmptyVec = (v: xdr.ScVal) => v.type === "scvVec" && (v.vec?.length ?? 0) === 0;

export const rpcServer = (info: RelayerInfo) => new rpc.Server(info.rpcUrl);
type ChainReader = Pick<rpc.Server, "simulateTransaction" | "getLatestLedger">;

/** Reads what the site asks for and checks that it can work. Signs nothing. */
export async function planRequest(request: AppRequest, vault: string, info: RelayerInfo, server: ChainReader = rpcServer(info)): Promise<AppPlan> {
  const { params } = request;
  if (params.networkPassphrase && params.networkPassphrase !== info.networkPassphrase) {
    throw new RefusedRequest("This app is on another Stellar network. Your vault is on testnet.");
  }
  if (params.address && params.address !== vault) {
    throw new RefusedRequest(`This app asks for vault ${shortAddress(params.address)}, which is not the one in this browser. Connect it again.`);
  }
  if (request.method === "signTransaction") return planCall(params.xdr, params.submit === true, vault, info, server);
  if (request.method === "signAuthEntry") return planEntry(params.authEntry, vault, info, server);
  throw new RefusedRequest("Kikko does not know this request.");
}

async function planCall(text: string | undefined, submit: boolean, vault: string, info: RelayerInfo, server: ChainReader): Promise<AppPlan> {
  let tx: Transaction;
  try {
    const parsed = TransactionBuilder.fromXdr(text ?? "", info.networkPassphrase);
    if ("innerTransaction" in parsed) throw new Error("fee bump");
    tx = parsed;
  } catch {
    throw new RefusedRequest("This app sent a transaction Kikko cannot read.");
  }
  const op = tx.operations[0];
  if (tx.operations.length !== 1 || op.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") {
    throw new RefusedRequest("A vault can only approve contract calls. This app asked for something only a regular G… account can do.");
  }

  checkTarget(Address.fromScAddress(op.func.invokeContract.contractAddress).toString(), String(op.func.invokeContract.functionName), vault, info.factory);

  // Run from an account that approves nothing, so every approval the call needs shows up.
  const probe = new TransactionBuilder(new Account(info.relayer, "0"), { fee: "100", networkPassphrase: info.networkPassphrase })
    .addOperation(Operation.invokeHostFunction({ func: op.func, auth: [] }))
    .setTimeout(60)
    .build();
  const sim = await simulateTransaction(server, probe);
  if (rpc.Api.isSimulationError(sim)) {
    const reason = simulationError(sim).message;
    if (reason === NOT_ENOUGH) throw new RefusedRequest("Your vault does not hold enough for this.", "short");
    throw new RefusedRequest(`This would fail on Stellar right now: ${reason}`);
  }

  const entries = op.auth?.length ? [...op.auth] : (sim.result?.auth ?? []);
  const mine = entries.flatMap((e, i) => (entrySigner(e) === vault && unsigned(e) ? [i] : []));
  if (mine.length === 0) throw new RefusedRequest("This call needs no approval from your vault.");
  if (mine.length > MAX_ENTRIES) throw new RefusedRequest("This app asks for too many signatures at once.");
  if (submit && mine.length !== entries.length) {
    throw new RefusedRequest("This call also needs someone else's approval, so Kikko cannot send it. The app has to collect that and send it.");
  }
  return {
    kind: "call",
    tx,
    func: op.func,
    entries,
    mine,
    submit,
    review: reviewCalls(mine.map((i) => entries[i].rootInvocation), vault, info.factory),
    gains: gainsOf(sim.events ?? [], vault),
    latestLedger: sim.latestLedger,
  };
}

async function planEntry(text: string | undefined, vault: string, info: RelayerInfo, server: ChainReader): Promise<AppPlan> {
  const latestLedger = (await server.getLatestLedger()).sequence;
  let preimage: xdr.HashIdPreimage | null = null;
  try {
    preimage = xdr.HashIdPreimage.fromXdr(text ?? "", "base64");
  } catch {
    /* a whole authorization entry, or nothing we know */
  }
  if (!preimage) {
    let entry: Entry;
    try {
      entry = decodeAuthEntry(text ?? "");
    } catch {
      throw new RefusedRequest("This app sent an authorization Kikko cannot read.");
    }
    if (entrySigner(entry) !== vault) throw new RefusedRequest("This authorization is for another account, not for your vault.");
    if (!unsigned(entry)) throw new RefusedRequest("This authorization is already signed.");
    return { kind: "entry", entry, review: reviewCalls([entry.rootInvocation], vault, info.factory), gains: new Map(), latestLedger };
  }

  let body: { networkId: Uint8Array; invocation: xdr.SorobanAuthorizedInvocation; signatureExpirationLedger: number };
  if (preimage.type === "envelopeTypeSorobanAuthorization") {
    body = preimage.sorobanAuthorization as unknown as typeof body;
  } else if (preimage.type === "envelopeTypeSorobanAuthorizationWithAddress") {
    const p = preimage.sorobanAuthorizationWithAddress;
    if (Address.fromScAddress(p.address).toString() !== vault) throw new RefusedRequest("This authorization is for another account, not for your vault.");
    body = p as unknown as typeof body;
  } else {
    throw new RefusedRequest("This app sent an authorization Kikko cannot read.");
  }
  const network = body.networkId as unknown as Uint8Array | { value: Uint8Array };
  if (toBase64(network instanceof Uint8Array ? network : network.value) !== toBase64(Uint8Array.from(hash(info.networkPassphrase)))) {
    throw new RefusedRequest("This app is on another Stellar network. Your vault is on testnet.");
  }
  if (body.signatureExpirationLedger <= latestLedger) throw new RefusedRequest("This request has expired. Start again in the app.");
  if (body.signatureExpirationLedger > latestLedger + MAX_VALID_LEDGERS) {
    throw new RefusedRequest("This approval would stay valid for too long. Kikko signs for an hour at most.");
  }
  const review = reviewCalls([body.invocation], vault, info.factory);
  // This older form does not say whose approval it is. An earlier vault can have the same
  // key, so the call itself must name this one.
  if (preimage.type === "envelopeTypeSorobanAuthorization" && !mentions(review.calls[0].args, vault)) {
    throw new RefusedRequest("Kikko cannot tell whether this authorization is for your vault. The app has to send the whole authorization entry.");
  }
  return {
    kind: "payload",
    payload: Uint8Array.from(hash(preimage.toXdr())),
    review,
    gains: new Map(),
    latestLedger,
  };
}

/* ------------------------------------------------------------------ */
/* Approving it                                                        */
/* ------------------------------------------------------------------ */

export interface ApproveOptions {
  plan: AppPlan;
  vault: string;
  keypair: PqKeypair;
  info: RelayerInfo;
  /** Sends the call through Kikko, which pays the fee. */
  submit: (func: string, authEntries: string[]) => Promise<SubmitResponse>;
  /** Called once it is signed and about to go out. */
  onSigned?: () => void;
  server?: ChainReader;
}

/** What the site gets back. `hash` is there when Kikko sent the call. */
export type AppResult =
  | { signedTxXdr: string; signerAddress: string; hash?: string; status?: "success" | "pending" }
  | { signedAuthEntry: string; signerAddress: string };

/** Signs what `plan` holds, and nothing else. */
export async function approvePlan(o: ApproveOptions): Promise<AppResult> {
  const { plan, vault, keypair, info } = o;
  const server = o.server ?? rpcServer(info);
  if (plan.kind === "payload") {
    return { signedAuthEntry: toBase64(signPayload(plan.payload, keypair.secretKey)), signerAddress: vault };
  }
  // The person may have read for a while: a signature is valid for a few minutes from now.
  const validUntil = (await server.getLatestLedger()).sequence + SIGNATURE_TTL_LEDGERS;
  const sign = (e: Entry) => signAuthEntry(e, keypair.secretKey, validUntil, info.networkPassphrase);
  if (plan.kind === "entry") {
    return { signedAuthEntry: (await sign(plan.entry)).toXdr("base64"), signerAddress: vault };
  }

  const auth = [...plan.entries];
  for (const i of plan.mine) auth[i] = await sign(auth[i]);
  const op = plan.tx.operations[0] as Operation.InvokeHostFunction;
  const withAuth = TransactionBuilder.cloneFrom(plan.tx)
    .clearOperations()
    .addOperation(Operation.invokeHostFunction({ func: plan.func, auth, source: op.source }))
    .build();
  if (plan.submit) {
    o.onSigned?.();
    const res = await o.submit(plan.func.toXdr("base64"), auth.map((e) => e.toXdr("base64")));
    return { signedTxXdr: withAuth.toXdr(), signerAddress: vault, hash: res.hash, status: res.pending ? "pending" : "success" };
  }
  // Checking the vault's signature costs more than the app's own simulation knew about.
  // With an approval still missing it cannot be measured yet; the app does it then.
  if (auth.some(unsigned)) return { signedTxXdr: withAuth.toXdr(), signerAddress: vault };
  const sim = await simulateTransaction(server, withAuth);
  if (rpc.Api.isSimulationError(sim)) throw simulationError(sim);
  return { signedTxXdr: rpc.assembleTransaction(withAuth, sim).build().toXdr(), signerAddress: vault };
}
