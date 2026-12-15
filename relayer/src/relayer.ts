import { Account, Keypair, nativeToScVal, StrKey, xdr } from "@stellar/stellar-sdk";
import {
  actionCall,
  callHostFunction,
  decodeAuthEntry,
  entrySigner,
  fromBase64,
  keyHash,
  PUBLIC_KEY_LEN,
  toHex,
  type AccountResponse,
  type Action,
  type ActivityItem,
  type ActivityResponse,
  type AgentInfo,
  type AgentsResponse,
  type DeployResponse,
  type HealthResponse,
  type PrepareResponse,
  type RelayerFeatures,
  type RelayerInfo,
  type SubmitResponse,
  type TokenSymbol,
} from "@kikko/sdk";
import { activityId, ActivityStore, FactoryFollower } from "./activity.js";
import { featuresOf, type Deployment } from "./config.js";
import { PayerPool } from "./payers.js";
import { Chain, invokeContract, type Restorer } from "./stellar.js";

export class BadRequest extends Error {}

const TOKENS: TokenSymbol[] = ["XLM", "USDC"];
const MAX_I128 = (1n << 127n) - 1n;
const MAINTAIN_EVERY_MS = 10 * 60_000;
const EXTEND_EVERY_MS = 6 * 60 * 60_000;
// About 29 days at 5 s per ledger, just under the network maximum; re-checked every 6 hours.
export const KEEP_ALIVE_LEDGERS = 500_000;
const MAX_AGENT_TOKENS = 4;
const MAX_AGENT_RECIPIENTS = 10;
const HEX32 = /^[0-9a-f]{64}$/;

export interface RelayerOptions {
  /** Number of fee-paying accounts (the main key plus derived ones). */
  payers?: number;
  /** Where activity history is kept; null keeps it in memory only. */
  activityFile?: string | null;
  /** Friendbot URL for creating and topping up payers; null on networks without one. */
  friendbotUrl?: string | null;
}

/**
 * Sponsors Kikko account transactions. A relayer account is the transaction
 * source and pays the fees; it never signs anything on behalf of a vault.
 * Every request is checked against a small allowlist so the sponsor keys can
 * only be used for Kikko wallet actions.
 */
export class Relayer {
  readonly chain: Chain;
  readonly pool: PayerPool;
  readonly activityStore: ActivityStore;
  readonly features: RelayerFeatures;
  private readonly follower: FactoryFollower;
  private timers: NodeJS.Timeout[] = [];

  constructor(
    readonly deployment: Deployment,
    key: Keypair,
    opts: RelayerOptions = {},
  ) {
    this.chain = new Chain(deployment.rpcUrl, deployment.networkPassphrase);
    const friendbot =
      opts.friendbotUrl !== undefined
        ? opts.friendbotUrl
        : deployment.network === "testnet"
          ? "https://friendbot.stellar.org"
          : null;
    this.pool = new PayerPool(this.chain, key, opts.payers ?? 4, friendbot);
    this.activityStore = new ActivityStore(opts.activityFile ?? null, deployment.factory);
    this.features = featuresOf(deployment);
    this.follower = new FactoryFollower(this.chain, this.activityStore, deployment.factory, deployment.tokens);
  }

  /** Funds the payers and starts the background jobs. */
  async start() {
    await this.pool.maintain();
    this.timers.push(setInterval(() => void this.pool.maintain(), MAINTAIN_EVERY_MS));
    void this.keepAlive();
    this.timers.push(setInterval(() => void this.keepAlive(), EXTEND_EVERY_MS));
    void this.follower.run();
  }

  /**
   * Keeps the factory and the shared account code from being archived while
   * the service is idle. Vaults extend their own instance on every use, and
   * anything archived anyway is restored on demand.
   */
  async keepAlive() {
    try {
      const keys = await this.chain.contractKeys(this.deployment.factory);
      const code = (hash: string) =>
        xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(hash, "hex") }));
      keys.push(code(this.deployment.accountWasmHash));
      await this.pool.run((payer) => this.chain.extendTtl(keys, KEEP_ALIVE_LEDGERS, payer));
      console.log("[relayer] factory and account code kept alive");
    } catch (e) {
      console.error(`[relayer] keep-alive failed: ${(e as Error).message}`);
    }
  }

  /** Restores archived entries through a payer so reads and simulations keep working. */
  private readonly restorer: Restorer = (sim) => this.pool.run((payer) => this.chain.restore(sim, payer));

  stop() {
    this.timers.forEach(clearInterval);
    this.follower.stop();
    this.activityStore.saveNow();
  }

  private get mainKey() {
    return this.pool.main.publicKey();
  }

  info(): RelayerInfo {
    const d = this.deployment;
    return {
      network: d.network,
      networkPassphrase: d.networkPassphrase,
      rpcUrl: d.rpcUrl,
      relayer: this.mainKey,
      factory: d.factory,
      accountWasmHash: d.accountWasmHash,
      tokens: d.tokens,
      usdcIssuer: d.usdcIssuer,
      explorer: d.explorer,
      features: this.features,
    };
  }

  async health(): Promise<HealthResponse> {
    const latest = await this.chain.server.getLatestLedger();
    let factoryAlive = true;
    try {
      await this.isKikkoAccount(this.deployment.factory);
    } catch {
      factoryAlive = false;
    }
    const payers = this.pool.status();
    return { ok: factoryAlive && payers.funded > 0, latestLedger: latest.sequence, factoryAlive, payers };
  }

  activity(address: string, limit: number): ActivityResponse {
    if (!StrKey.isValidContract(address) && !StrKey.isValidEd25519PublicKey(address)) {
      throw new BadRequest("Invalid address");
    }
    return {
      items: this.activityStore.list(address, Number.isFinite(limit) ? limit : 25),
      oldestLedger: this.follower.oldestLedger,
    };
  }

  private view<T>(func: xdr.HostFunction) {
    return this.chain.view<T>(this.mainKey, func, this.restorer);
  }

  async isKikkoAccount(address: string): Promise<boolean> {
    if (!StrKey.isValidContract(address)) return false;
    return this.view<boolean>(
      invokeContract(this.deployment.factory, "is_account", [addr(address)]),
    );
  }

  private require(feature: keyof RelayerFeatures) {
    if (!this.features[feature]) throw new BadRequest("This feature is not available on this deployment yet");
  }

  async lookup(keyHashHex: string): Promise<string | null> {
    if (!/^[0-9a-f]{64}$/.test(keyHashHex)) throw new BadRequest("Invalid key hash");
    const res = await this.view<string | undefined>(
      invokeContract(this.deployment.factory, "account_of", [
        xdr.ScVal.scvBytes(Buffer.from(keyHashHex, "hex")),
      ]),
    );
    return res ?? null;
  }

  async balance(token: TokenSymbol, address: string): Promise<string> {
    try {
      const v = await this.view<bigint>(
        invokeContract(this.deployment.tokens[token], "balance", [addr(address)]),
      );
      return v.toString();
    } catch {
      // Classic accounts without a trustline have no balance entry.
      return "0";
    }
  }

  async account(address: string): Promise<AccountResponse> {
    if (!StrKey.isValidContract(address) && !StrKey.isValidEd25519PublicKey(address)) {
      throw new BadRequest("Invalid address");
    }
    const [isKikko, xlm, usdc] = await Promise.all([
      this.isKikkoAccount(address),
      this.balance("XLM", address),
      this.balance("USDC", address),
    ]);
    const res: AccountResponse = { address, isKikko, balances: { XLM: xlm, USDC: usdc } };
    if (isKikko) {
      this.activityStore.addVault(address);
      const pk = await this.view<Uint8Array>(invokeContract(address, "public_key", []));
      res.keyHash = toHex(keyHash(new Uint8Array(pk)));
    }
    return res;
  }

  async deploy(publicKeyB64: string): Promise<DeployResponse> {
    const pk = decodePublicKey(publicKeyB64);
    const hashHex = toHex(keyHash(pk));
    const existing = await this.lookup(hashHex);
    if (existing) {
      this.activityStore.addVault(existing);
      return { address: existing, created: false };
    }

    const op = this.chain.invokeOp(
      invokeContract(this.deployment.factory, "deploy", [xdr.ScVal.scvBytes(pk)]),
    );
    try {
      const sent = await this.pool.run((payer) => this.chain.submit(op, payer));
      if (sent.pending) {
        const later = await this.lookup(hashHex);
        if (!later) throw new Error("Vault creation is still confirming, try again in a minute");
        return { address: later, created: true, hash: sent.hash };
      }
      const address = String(sent.returnValue);
      this.activityStore.addVault(address);
      this.activityStore.add(address, {
        id: activityId(sent.hash, "created", null),
        hash: sent.hash,
        ledger: sent.ledger,
        time: new Date().toISOString(),
        kind: "created",
        token: null,
        amount: null,
        counterparty: null,
      });
      return { address, created: true, hash: sent.hash };
    } catch (e) {
      // Two requests for the same key can race; the loser finds the winner's vault.
      const raced = await this.lookup(hashHex).catch(() => null);
      if (raced) return { address: raced, created: false };
      throw e;
    }
  }

  /** The host function for an action, after checking it is one we sponsor. */
  private async hostFunction(action: Action): Promise<{ func: xdr.HostFunction; signer: string }> {
    const signer = await this.validate(action);
    const ctx = { tokens: this.deployment.tokens };
    return { signer, func: callHostFunction(actionCall(action, ctx)) };
  }

  /** Checks an action is well-formed and one we sponsor; returns who must sign it. */
  private async validate(action: Action): Promise<string> {
    switch (action?.type) {
      case "transfer": {
        if (!TOKENS.includes(action.token)) throw new BadRequest("Unsupported token");
        checkAddress(action.from, "Invalid sender");
        checkAddress(action.to, "Invalid recipient");
        if (action.to === action.from) throw new BadRequest("Cannot send to yourself");
        parseAmount(action.amount);
        await this.requireKikkoSigner(action.from, "Sender is not a Kikko account");
        return action.from;
      }
      case "rotate":
        decodePublicKey(action.newPublicKey);
        await this.requireVault(action.account);
        return action.account;
      case "addAgent": {
        this.require("agents");
        decodePublicKey(action.publicKey);
        if (!Array.isArray(action.limits) || action.limits.length < 1 || action.limits.length > MAX_AGENT_TOKENS) {
          throw new BadRequest(`Give a limit for 1 to ${MAX_AGENT_TOKENS} tokens`);
        }
        const seen = new Set<string>();
        for (const l of action.limits) {
          if (!TOKENS.includes(l?.token)) throw new BadRequest("Unsupported token");
          if (seen.has(l.token)) throw new BadRequest("Each token can have only one limit");
          seen.add(l.token);
          parseAmount(l.amount);
        }
        const recipients = action.recipients;
        if (!Array.isArray(recipients) || recipients.length > MAX_AGENT_RECIPIENTS) {
          throw new BadRequest(`At most ${MAX_AGENT_RECIPIENTS} recipients`);
        }
        recipients.forEach((r) => checkAddress(r, "Invalid recipient"));
        if (new Set(recipients).size !== recipients.length) throw new BadRequest("Duplicate recipient");
        if (checkU32(action.periodLedgers, "Invalid period") === 0) throw new BadRequest("Invalid period");
        checkU32(action.expiresLedger, "Invalid end date");
        await this.requireVault(action.account);
        return action.account;
      }
      case "revokeAgent":
        this.require("agents");
        hex32(action.agent, "Invalid agent id");
        await this.requireVault(action.account);
        return action.account;
      default:
        throw new BadRequest("Unsupported action");
    }
  }

  private async requireVault(address: unknown) {
    if (typeof address !== "string" || !(await this.isKikkoAccount(address))) {
      throw new BadRequest("Not a Kikko account");
    }
  }

  /** A Kikko vault: the only kind of account that signs with an ML-DSA key. */
  private async requireKikkoSigner(address: string, message: string) {
    if (!(await this.isKikkoAccount(address))) throw new BadRequest(message);
  }

  /** Simulates the action and returns the entries the account has to sign. */
  private async record(action: Action) {
    const { func, signer } = await this.hostFunction(action);
    const tx = this.chain.build(new Account(this.mainKey, "0"), this.chain.invokeOp(func));
    const sim = await this.chain.simulateLive(tx, this.restorer);
    const entries = sim.result?.auth ?? [];
    if (entries.length === 0) throw new BadRequest("Action needs no signature");
    for (const e of entries) {
      // A source-account entry would be authorized by the relayer's own key.
      if (entrySigner(e) !== signer) throw new BadRequest("Unexpected authorization request");
    }
    return { func, signer, entries, latestLedger: sim.latestLedger };
  }

  async prepare(action: Action): Promise<PrepareResponse> {
    const { entries, latestLedger } = await this.record(action);
    return { authEntries: entries.map((e) => e.toXdr("base64")), latestLedger };
  }

  async submit(action: Action, signedB64: string[]): Promise<SubmitResponse> {
    if (!Array.isArray(signedB64)) throw new BadRequest("authEntries must be an array");
    const { func, signer, entries, latestLedger } = await this.record(action);
    if (signedB64.length !== entries.length) throw new BadRequest("Wrong number of signatures");

    const signed = signedB64.map((b64, i) => {
      let entry: xdr.SorobanAuthorizationEntry;
      try {
        entry = decodeAuthEntry(String(b64));
      } catch {
        throw new BadRequest("Malformed authorization entry");
      }
      if (entrySigner(entry) !== signer) throw new BadRequest("Signature for the wrong address");
      // The signed entry must authorize exactly the invocation we simulated.
      if (!entry.rootInvocation.equals(entries[i].rootInvocation)) {
        throw new BadRequest("Signed invocation does not match the action");
      }
      if (signatureExpiration(entry) <= latestLedger) {
        throw new BadRequest("Signature expired, please sign again");
      }
      return entry;
    });

    const op = this.chain.invokeOp(func, signed);
    const sent = await this.pool.run((payer) => this.chain.submit(op, payer));
    this.recordSubmitted(action, sent.hash, sent.ledger || latestLedger);
    return sent.pending ? { hash: sent.hash, ledger: 0, pending: true } : { hash: sent.hash, ledger: sent.ledger };
  }

  private recordSubmitted(action: Action, hash: string, ledger: number) {
    const base = { hash, ledger, time: new Date().toISOString(), token: null, amount: null, counterparty: null };
    const note = (address: string, kind: ActivityItem["kind"], key: string | null = null) =>
      this.activityStore.add(address, { ...base, id: activityId(hash, kind, key), kind });
    switch (action.type) {
      case "transfer": {
        const amount = BigInt(action.amount).toString();
        const transfer = { hash, ledger, time: base.time, token: action.token, amount };
        this.activityStore.add(action.from, {
          ...transfer,
          id: activityId(hash, "out", action.token),
          kind: "out",
          counterparty: action.to,
        });
        this.activityStore.add(action.to, {
          ...transfer,
          id: activityId(hash, "in", action.token),
          kind: "in",
          counterparty: action.from,
        });
        return;
      }
      case "rotate":
        return note(action.account, "rotate");
      case "addAgent":
        return note(action.account, "agent_added");
      case "revokeAgent":
        return note(action.account, "agent_revoked", action.agent);
      default:
        return;
    }
  }

  // ------------------------------------------------------------- agents

  async agents(vault: string): Promise<AgentsResponse> {
    this.require("agents");
    await this.requireVault(vault);
    const [ids, latest] = await Promise.all([
      this.view<Uint8Array[]>(invokeContract(vault, "agents", [])),
      this.chain.server.getLatestLedger(),
    ]);
    const infos = await Promise.all(
      ids.map((id) =>
        this.view<RawAgentInfo | undefined>(invokeContract(vault, "agent", [xdr.ScVal.scvBytes(Buffer.from(id))])),
      ),
    );
    const symbolOf = (token: string) =>
      (Object.entries(this.deployment.tokens) as [TokenSymbol, string][]).find(([, id]) => id === token)?.[0] ?? null;
    const agents: AgentInfo[] = [];
    for (const info of infos) {
      if (!info) continue;
      const expired = info.expires_ledger < latest.sequence;
      // The contract reports spending as of the last use; a finished period counts as zero.
      const periodOver = latest.sequence >= info.period_start + info.period_ledgers;
      agents.push({
        id: toHex(new Uint8Array(info.id)),
        limits: info.limits.map((l, i) => ({
          token: symbolOf(String(l.token)),
          tokenContract: String(l.token),
          amount: BigInt(l.amount).toString(),
          spent: periodOver ? "0" : BigInt(info.spent[i] ?? 0n).toString(),
        })),
        recipients: info.recipients.map(String),
        periodLedgers: info.period_ledgers,
        expiresLedger: info.expires_ledger,
        periodStart: info.period_start,
        expired,
      });
    }
    return { vault, agents, latestLedger: latest.sequence };
  }
}

interface RawAgentInfo {
  id: Uint8Array;
  limits: { token: string; amount: bigint }[];
  recipients: string[];
  period_ledgers: number;
  expires_ledger: number;
  period_start: number;
  spent: bigint[];
}

function signatureExpiration(entry: xdr.SorobanAuthorizationEntry): number {
  const c = entry.credentials;
  switch (c.type) {
    case "sorobanCredentialsAddress":
      return c.address.signatureExpirationLedger;
    case "sorobanCredentialsAddressV2":
      return c.addressV2.signatureExpirationLedger;
    case "sorobanCredentialsAddressWithDelegates":
      return c.addressWithDelegates.addressCredentials.signatureExpirationLedger;
    default:
      return 0;
  }
}

function addr(a: string): xdr.ScVal {
  return nativeToScVal(a, { type: "address" });
}

function checkAddress(a: unknown, message: string): asserts a is string {
  if (typeof a !== "string" || (!StrKey.isValidEd25519PublicKey(a) && !StrKey.isValidContract(a))) {
    throw new BadRequest(message);
  }
}

function checkU32(n: unknown, message: string): number {
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new BadRequest(message);
  return n;
}

function hex32(h: unknown, message: string): Buffer {
  if (typeof h !== "string" || !HEX32.test(h.toLowerCase())) throw new BadRequest(message);
  return Buffer.from(h.toLowerCase(), "hex");
}

export function parseAmount(s: unknown): bigint {
  if (typeof s !== "string" || !/^\d{1,39}$/.test(s)) throw new BadRequest("Invalid amount");
  const v = BigInt(s);
  if (v <= 0n || v > MAX_I128) throw new BadRequest("Invalid amount");
  return v;
}

export function decodePublicKey(b64: unknown): Buffer {
  if (typeof b64 !== "string") throw new BadRequest("Invalid public key");
  let pk: Uint8Array;
  try {
    pk = fromBase64(b64);
  } catch {
    throw new BadRequest("Invalid public key");
  }
  if (pk.length !== PUBLIC_KEY_LEN) throw new BadRequest("Public key must be ML-DSA-65");
  return Buffer.from(pk);
}
