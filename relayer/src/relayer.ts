import { Account, Keypair, nativeToScVal, StrKey, xdr } from "@stellar/stellar-sdk";
import {
  actionCall,
  openCall,
  applyTreasuryApprovals,
  callHostFunction,
  decodeAuthEntry,
  entrySigner,
  fromBase64,
  keyHash,
  PUBLIC_KEY_LEN,
  SIGNATURE_LEN,
  toHex,
  verifyTreasuryApproval,
  type AccountResponse,
  type Action,
  type ActivityItem,
  type ActivityResponse,
  type AgentInfo,
  type AgentsResponse,
  type BackupResponse,
  type DeployResponse,
  type DocumentRecordsResponse,
  type HealthResponse,
  type LegacyVaultsResponse,
  type PoolShare,
  type PoolSharesResponse,
  type OpenCall,
  type PlansResponse,
  type PricesResponse,
  type PrepareResponse,
  type Proposal,
  type RelayerFeatures,
  type RelayerInfo,
  type ReleaseResponse,
  type SecurityResponse,
  type SubmitResponse,
  type SwapQuoteResponse,
  type SwapPoolResponse,
  type SwapPair,
  type DepositQuoteResponse,
  type TokenSymbol,
  SWAP_PAIRS,
  pairOf,
  pairTokens,
  poolContract,
  TOKEN_SYMBOLS,
  type TreasuriesResponse,
  type TreasuryApproval,
  type TreasuryDeployResponse,
  type TreasuryResponse,
} from "@kikko/sdk";
import { AppCalls } from "./apps.js";
import { BadRequest } from "./errors.js";
import { activityId, ActivityStore, FactoryFollower, FileActivity, OLDEST_LEDGER } from "./activity.js";
import { featuresOf, type Deployment } from "./config.js";
import { PayerPool } from "./payers.js";
import { PROPOSAL_LEDGERS, ProposalStore, publicProposal, type StoredProposal } from "./proposals.js";
import { Chain, invokeContract, RejectedError, sleep, type Restorer } from "./stellar.js";
import { Facilitator, servePaid, type PaidReply } from "./x402.js";
import {
  LocalShared,
  MemoryPayments,
  type ActivityRepo,
  type PaymentRepo,
  type ProposalRepo,
  type Shared,
  type Stores,
} from "./store.js";

export { BadRequest };

const TOKENS: readonly TokenSymbol[] = TOKEN_SYMBOLS;
/** Vault plan limits, as set in the account contract. */
const MIN_INTERVAL = 60;
const MAX_INTERVAL = 366 * 24 * 60 * 60;
const MAX_ORDER_LIFETIME = 366 * 24 * 60 * 60;
/** How often due repeating payments and fillable orders are looked for. */
const KEEPER_EVERY_MS = 60_000;
/** Longest one keeper round may hold the job before another copy may take it. */
const KEEPER_LEASE_SECONDS = 240;
/** Most a call anyone may ask for costs in fees (0.5 XLM): no signature to check, so it stays well under this. */
const OPEN_CALL_MAX_FEE = 5_000_000n;
/** The swap pool's fee, as set in its contract. */
const SWAP_FEE_PER_MILLE = 3;
/** How long feed prices are reused before reading them again. */
const PRICE_CACHE_MS = 30_000;
/** The swap pool's oldest usable price, in seconds, as set in its contract. */
const SWAP_MAX_PRICE_AGE = 25 * 60 * 60;
const MAX_I128 = (1n << 127n) - 1n;
const MAINTAIN_EVERY_MS = 10 * 60_000;
/** Longest the history waits for the chain. */
const ACTIVITY_WAIT_MS = 3_000;
const EXTEND_EVERY_MS = 6 * 60 * 60_000;
// About 29 days at 5 s per ledger, just under the network maximum; re-checked every 6 hours.
export const KEEP_ALIVE_LEDGERS = 500_000;
/** Most one keep-alive transaction may cost: 10 XLM. It runs a few times a month at most. */
const KEEP_ALIVE_MAX_FEE = 100_000_000n;
const MAX_TREASURY_SIGNERS = 10;
const MAX_AGENT_TOKENS = 4;
const MAX_AGENT_RECIPIENTS = 10;
const HEX32 = /^[0-9a-f]{64}$/;
/** Vault security limits, as set in the account contract. */
const MIN_DELAY = 60;
const MAX_DELAY = 30 * 24 * 60 * 60;
const MAX_GUARDIANS = 5;
const MAX_BACKUP_LEN = 256;
const MAX_U64 = (1n << 64n) - 1n;

export interface RelayerOptions {
  /** Number of fee-paying accounts (the main key plus derived ones). */
  payers?: number;
  /** Where activity history is kept; null keeps it in memory only. */
  activityFile?: string | null;
  /** Friendbot URL for creating and topping up payers; null on networks without one. */
  friendbotUrl?: string | null;
  /** Where treasury proposals are kept; null keeps them in memory only. */
  proposalFile?: string | null;
  /**
   * Shared stores (a database) for running several copies at once. When
   * given, the two files above are not used.
   */
  stores?: Stores;
  /** Most an x402 settlement may cost in fees, in stroops. */
  x402MaxFeeStroops?: bigint;
}

/** File and memory stores for a single long-running relayer process. */
export function localStores(factory: string, activityFile: string | null = null, proposalFile: string | null = null): Stores {
  return {
    activity: new FileActivity(new ActivityStore(activityFile, factory)),
    proposals: new ProposalStore(proposalFile),
    payments: new MemoryPayments(),
    shared: new LocalShared(),
  };
}

/**
 * Sponsors Kikko account transactions. A relayer account is the transaction
 * source and pays the fees; it never signs anything on behalf of a vault.
 * Every request is checked against a small allowlist, so the sponsor keys only
 * pay for Kikko's own actions and for calls a Kikko vault has signed (apps.ts).
 */
export class Relayer {
  readonly chain: Chain;
  readonly pool: PayerPool;
  readonly activityStore: ActivityRepo;
  readonly proposals: ProposalRepo;
  readonly payments: PaymentRepo;
  readonly shared: Shared;
  readonly features: RelayerFeatures;
  /** The x402 facilitator, for payments from Kikko vaults. */
  readonly x402: Facilitator;
  /** Calls vaults approved in other web apps. */
  readonly apps: AppCalls;
  private readonly follower: FactoryFollower;
  private timers: NodeJS.Timeout[] = [];
  private priceCache: { at: number; value: PricesResponse } | null = null;
  private oldestCache: { at: number; value: number } | null = null;
  /** The keeper round this copy is in the middle of, if any. */
  private keeperRound: Promise<{ checked: number; ran: number }> | null = null;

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
    const stores = opts.stores ?? localStores(deployment.factory, opts.activityFile ?? null, opts.proposalFile ?? null);
    this.activityStore = stores.activity;
    this.proposals = stores.proposals;
    this.payments = stores.payments;
    this.shared = stores.shared;
    this.features = featuresOf(deployment);
    this.follower = new FactoryFollower(this.chain, this.activityStore, this.shared, deployment.factory, deployment.tokens);
    this.x402 = new Facilitator(this, { maxFeeStroops: opts.x402MaxFeeStroops });
    this.apps = new AppCalls(this);
  }

  /** Funds the payers and starts the background jobs. */
  /**
   * Starts the background jobs. `keeper: false` leaves the keeper to requests:
   * a serverless host freezes this process between them, and a round frozen
   * halfway would keep its lease and hold every other copy up.
   */
  async start({ keeper = true }: { keeper?: boolean } = {}) {
    await this.pool.maintain();
    this.timers.push(setInterval(() => void this.pool.maintain(), MAINTAIN_EVERY_MS));
    void this.keepAliveDue();
    this.timers.push(setInterval(() => void this.keepAliveDue(), EXTEND_EVERY_MS));
    void this.follower.run();
    if (keeper && this.features.plans) this.timers.push(setInterval(() => void this.runKeeper(), KEEPER_EVERY_MS));
  }

  /** Runs keepAlive unless any relayer copy did in the last few hours. */
  private async keepAliveDue() {
    try {
      if (!(await this.shared.every("keep-alive", EXTEND_EVERY_MS / 1000))) return;
    } catch (e) {
      console.error(`[relayer] keep-alive check: ${(e as Error).message}`);
      return;
    }
    await this.keepAlive();
  }

  /** Writes that only add history: a failure is logged, never shown to the user. */
  private async note(what: string, write: () => Promise<unknown>) {
    try {
      await write();
    } catch (e) {
      console.error(`[relayer] could not record ${what}: ${(e as Error).message}`);
    }
  }

  /**
   * Keeps the factory and the shared account code from being archived while
   * the service is idle. Vaults extend their own instance on every use, and
   * anything archived anyway is restored on demand.
   */
  async keepAlive() {
    const code = (hash: string) =>
      xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(hash, "hex") }));
    // One transaction per contract, so one that has grown costly to keep
    // (the pool, after a long quiet spell) does not hold the others back.
    const groups: [string, () => Promise<xdr.LedgerKey[]>][] = [
      [
        "factory and account code",
        async () => [
          ...(await this.chain.contractKeys(this.deployment.factory)),
          code(this.deployment.accountWasmHash),
          ...(this.features.treasury ? [code(this.deployment.treasuryWasmHash!)] : []),
        ],
      ],
    ];
    const legacyCode = this.deployment.legacyVaultCode;
    if (legacyCode) groups.push(["code for earlier vaults", async () => [code(legacyCode)]]);
    if (this.deployment.admin) groups.push(["release admin", () => this.chain.contractKeys(this.deployment.admin!)]);
    if (this.features.records) groups.push(["records", () => this.chain.contractKeys(this.deployment.records!)]);
    for (const pair of this.pairs) {
      groups.push([`${pair} swap pool`, () => this.chain.contractKeys(poolContract(this.deployment, pair))]);
    }
    for (const [name, keys] of groups) {
      try {
        const list = await keys();
        await this.pool.run((payer) => this.chain.extendTtl(list, KEEP_ALIVE_LEDGERS, payer, KEEP_ALIVE_MAX_FEE));
        console.log(`[relayer] ${name} kept alive`);
      } catch (e) {
        console.error(`[relayer] keep-alive of ${name} failed: ${(e as Error).message}`);
      }
    }
  }

  /** Restores archived entries through a payer so reads and simulations keep working. */
  private readonly restorer: Restorer = (sim) => this.pool.run((payer) => this.chain.restore(sim, payer));

  stop() {
    this.timers.forEach(clearInterval);
    this.follower.stop();
    this.activityStore.flush();
    this.proposals.flush();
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
      issuers: { USDC: d.usdcIssuer, ...(d.issuers ?? {}) },
      explorer: d.explorer,
      ...(this.features.records ? { records: d.records } : {}),
      ...(this.features.swap ? { pools: d.pools } : {}),
      features: this.features,
      x402: { network: this.x402.network, demo: !!this.x402PayTo },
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
    const storage = this.shared.kind === "local" ? "local" : (await this.shared.ping()) ? "shared" : "unreachable";
    return {
      ok: factoryAlive && payers.funded > 0 && storage !== "unreachable",
      latestLedger: latest.sequence,
      factoryAlive,
      payers,
      storage,
    };
  }

  async activity(address: string, limit: number): Promise<ActivityResponse> {
    if (!StrKey.isValidContract(address) && !StrKey.isValidEd25519PublicKey(address)) {
      throw new BadRequest("Invalid address");
    }
    // Payments made without Kikko come from the chain. A slow answer does not hold the list back.
    await Promise.race([this.follower.syncTransfers(address), sleep(ACTIVITY_WAIT_MS)]);
    const [items, oldestLedger] = await Promise.all([
      this.activityStore.list(address, Number.isFinite(limit) ? limit : 25),
      this.oldestLedger(),
    ]);
    return { items, oldestLedger };
  }

  /** The oldest ledger the chain follower can see, as the copy running it last saw. */
  private async oldestLedger(): Promise<number> {
    if (this.follower.oldestLedger) return this.follower.oldestLedger;
    if (this.oldestCache && Date.now() - this.oldestCache.at < 60_000) return this.oldestCache.value;
    const value = Number((await this.activityStore.getState(OLDEST_LEDGER).catch(() => null)) ?? 0) || 0;
    this.oldestCache = { at: Date.now(), value };
    return value;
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

  /** Whether `address` is a vault of an earlier deployment. */
  async isLegacyVault(address: string): Promise<boolean> {
    if (!StrKey.isValidContract(address)) return false;
    for (const factory of this.deployment.legacyFactories ?? []) {
      if (await this.view<boolean>(invokeContract(factory, "is_account", [addr(address)]))) return true;
    }
    return false;
  }

  /** The vaults a key owns from earlier deployments, and what they hold. */
  async legacyVaults(keyHashHex: string): Promise<LegacyVaultsResponse> {
    if (!HEX32.test(keyHashHex)) throw new BadRequest("Invalid key hash");
    const vaults: LegacyVaultsResponse["vaults"] = [];
    for (const factory of this.deployment.legacyFactories ?? []) {
      const address = await this.view<string | undefined>(
        invokeContract(factory, "account_of", [xdr.ScVal.scvBytes(Buffer.from(keyHashHex, "hex"))]),
      ).catch(() => undefined);
      if (!address) continue;
      const [balances, earn] = await Promise.all([
        this.balances(String(address)),
        this.pairs.includes("XLM/USDC") ? this.poolShare("XLM/USDC", String(address)).catch(() => null) : null,
      ]);
      vaults.push({ address: String(address), balances, ...(earn && earn.shares !== "0" ? { earn } : {}) });
    }
    return { vaults };
  }

  async isTreasury(address: string): Promise<boolean> {
    if (!this.features.treasury || !StrKey.isValidContract(address)) return false;
    return this.view<boolean>(invokeContract(this.deployment.factory, "is_treasury", [addr(address)]));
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

  /** Every token's balance of `address`, in stroops. */
  async balances(address: string): Promise<Record<TokenSymbol, string>> {
    const values = await Promise.all(TOKENS.map((t) => this.balance(t, address)));
    return Object.fromEntries(TOKENS.map((t, i) => [t, values[i]])) as Record<TokenSymbol, string>;
  }

  async balance(token: TokenSymbol, address: string): Promise<string> {
    if (!this.deployment.tokens[token]) return "0";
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
    const [isKikko, balances] = await Promise.all([this.isKikkoAccount(address), this.balances(address)]);
    const res: AccountResponse = { address, isKikko, balances };
    if (isKikko) {
      await this.note("vault", () => this.activityStore.addVault(address));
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
      await this.note("vault", () => this.activityStore.addVault(existing));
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
      await this.note("new vault", async () => {
        await this.activityStore.addVault(address);
        await this.activityStore.add(address, {
          id: activityId(sent.hash, "created", null),
          hash: sent.hash,
          ledger: sent.ledger,
          time: new Date().toISOString(),
          kind: "created",
          token: null,
          amount: null,
          counterparty: null,
        });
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
    const ctx = { tokens: this.deployment.tokens, records: this.deployment.records, pools: this.deployment.pools };
    return { signer, func: callHostFunction(actionCall(action, ctx)) };
  }

  /** Checks an action is well-formed and one we sponsor; returns who must sign it. */
  private async validate(action: Action): Promise<string> {
    switch (action?.type) {
      case "transfer": {
        this.checkToken(action.token);
        checkAddress(action.from, "Invalid sender");
        checkAddress(action.to, "Invalid recipient");
        if (action.to === action.from) throw new BadRequest("Cannot send to yourself");
        parseAmount(action.amount);
        // A vault of an earlier deployment may only move its funds into a current vault.
        if (await this.isLegacyVault(action.from)) {
          if (!(await this.isKikkoAccount(action.to))) {
            throw new BadRequest("A vault from before the update can only move its funds into your current vault");
          }
          return action.from;
        }
        await this.requireKikkoSigner(action.from, "Sender is not a Kikko account");
        return action.from;
      }
      case "swap": {
        this.checkPair(action.tokenOut === undefined ? undefined : pairOf(action.tokenIn, action.tokenOut));
        parseAmount(action.amountIn);
        // A swap always names the least it accepts: never sign one without a floor.
        parseAmount(action.minOut);
        await this.requireVault(action.account);
        return action.account;
      }
      case "addLiquidity": {
        this.checkPair(action.pair);
        const a = parseAmountOrZero(action.amountA);
        const b = parseAmountOrZero(action.amountB);
        if (a === 0n && b === 0n) throw new BadRequest("Invalid amount");
        // Like a swap, a deposit names the least it accepts.
        parseAmount(action.minShares);
        await this.requireVault(action.account);
        return action.account;
      }
      case "removeLiquidity":
        this.checkPair(action.pair);
        parseAmount(action.shares);
        parseAmountOrZero(action.minA);
        parseAmountOrZero(action.minB);
        // A vault of an earlier deployment may take its share out, to move it to its current vault.
        if (!(await this.isLegacyVault(action.account))) await this.requireVault(action.account);
        return action.account;
      case "rotate":
        decodePublicKey(action.newPublicKey);
        await this.requireVault(action.account);
        return action.account;
      case "setGuard": {
        if (!Array.isArray(action.limits) || action.limits.length > MAX_AGENT_TOKENS) {
          throw new BadRequest(`Give a limit for at most ${MAX_AGENT_TOKENS} tokens`);
        }
        const seen = new Set<string>();
        for (const l of action.limits) {
          this.checkToken(l?.token);
          if (seen.has(l.token)) throw new BadRequest("Each token can have only one limit");
          seen.add(l.token);
          parseAmountOrZero(l.amount);
        }
        // Turning the guard off sends a delay of 0, which the contract ignores.
        if (action.limits.length > 0) checkDelay(action.delay);
        else checkU32(action.delay, "Invalid waiting time");
        await this.requireVault(action.account);
        return action.account;
      }
      case "scheduleTransfer":
        this.checkToken(action.token);
        checkAddress(action.to, "Invalid recipient");
        if (action.to === action.account) throw new BadRequest("Cannot send to yourself");
        parseAmount(action.amount);
        await this.requireVault(action.account);
        return action.account;
      case "cancelTransfer":
        parseU64(action.id, "Invalid scheduled send");
        await this.requireVault(action.account);
        return action.account;
      case "setGuardians": {
        const list = action.guardians;
        if (!Array.isArray(list) || list.length > MAX_GUARDIANS) {
          throw new BadRequest(`Name at most ${MAX_GUARDIANS} trusted people`);
        }
        if (new Set(list).size !== list.length) throw new BadRequest("The same vault is listed twice");
        if (list.length > 0) {
          const t = checkU32(action.threshold, "Invalid number of approvals");
          if (t < 1 || t > list.length) throw new BadRequest("Approvals needed must be between 1 and the number of trusted people");
          checkDelay(action.delay);
          for (const g of list) {
            checkAddress(g, "Invalid trusted person");
            if (g === action.account) throw new BadRequest("A vault cannot be its own trusted person");
            // Only Kikko vaults: their approvals are post-quantum signatures too.
            if (!(await this.isKikkoAccount(g))) throw new BadRequest(`${g.slice(0, 6)}… is not a Kikko vault`);
          }
        }
        await this.requireVault(action.account);
        return action.account;
      }
      case "approveRecovery":
        hex32(action.keyHash, "Invalid key");
        await this.requireVault(action.vault);
        await this.requireVault(action.account);
        return action.account;
      case "withdrawApproval":
        await this.requireVault(action.vault);
        await this.requireVault(action.account);
        return action.account;
      case "cancelGuardChange":
      case "cancelGuardiansChange":
      case "cancelRecovery":
        await this.requireVault(action.account);
        return action.account;
      case "upgradeVault":
        if (!HEX32.test(String(action.wasmHash))) throw new BadRequest("Invalid code hash");
        await this.requireVault(action.account);
        return action.account;
      case "upgradeLegacyVault":
        if (!this.deployment.legacyVaultCode || !(await this.isLegacyVault(action.account))) {
          throw new BadRequest("Only a vault from before the update can take this code");
        }
        return action.account;
      case "addRecurring": {
        this.require("plans");
        this.checkToken(action.token);
        checkAddress(action.to, "Invalid recipient");
        if (action.to === action.account) throw new BadRequest("Cannot send to yourself");
        parseAmount(action.amount);
        const interval = checkU32(action.interval, "Invalid interval");
        if (interval < MIN_INTERVAL || interval > MAX_INTERVAL) {
          throw new BadRequest("The time between payments must be between a minute and a year");
        }
        checkU32(action.firstAt, "Invalid start date");
        checkU32(action.count, "Invalid number of payments");
        await this.requireVault(action.account);
        return action.account;
      }
      case "placeOrder": {
        this.require("plans");
        this.checkPair(action.tokenOut === undefined ? undefined : pairOf(action.tokenIn, action.tokenOut));
        parseAmount(action.amountIn);
        // An order always names the least it accepts, like a swap.
        parseAmount(action.minOut);
        const now = Math.floor(Date.now() / 1000);
        const expires = checkU32(action.expiresAt, "Invalid end date");
        if (expires <= now || expires - now > MAX_ORDER_LIFETIME) {
          throw new BadRequest("An order can stay open for at most a year");
        }
        await this.requireVault(action.account);
        return action.account;
      }
      case "cancelRecurring":
      case "cancelOrder":
        this.require("plans");
        parseU64(action.id, action.type === "cancelOrder" ? "Invalid order" : "Invalid repeating payment");
        await this.requireVault(action.account);
        return action.account;
      case "setBackup": {
        if (typeof action.data !== "string") throw new BadRequest("Invalid backup");
        let data: Uint8Array;
        try {
          data = fromBase64(action.data);
        } catch {
          throw new BadRequest("Invalid backup");
        }
        if (data.length > MAX_BACKUP_LEN) throw new BadRequest("The backup is too large");
        await this.requireVault(action.account);
        return action.account;
      }
      case "addAgent": {
        this.require("agents");
        decodePublicKey(action.publicKey);
        if (!Array.isArray(action.limits) || action.limits.length < 1 || action.limits.length > MAX_AGENT_TOKENS) {
          throw new BadRequest(`Give a limit for 1 to ${MAX_AGENT_TOKENS} tokens`);
        }
        const seen = new Set<string>();
        for (const l of action.limits) {
          this.checkToken(l?.token);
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
      case "signDocument":
      case "revokeDocument":
        this.require("records");
        hex32(action.document, "Invalid document hash");
        checkAddress(action.signer, "Invalid signer");
        await this.requireKikkoSigner(action.signer, "Only Kikko vaults and treasuries can sign documents");
        return action.signer;
      case "addSigner":
      case "removeSigner":
      case "replaceSigner":
      case "setThreshold": {
        this.require("treasury");
        if (typeof action.treasury !== "string" || !(await this.isTreasury(action.treasury))) {
          throw new BadRequest("Not a Kikko treasury");
        }
        if (action.type === "addSigner") decodePublicKey(action.publicKey);
        else if (action.type === "removeSigner") hex32(action.signer, "Invalid signer id");
        else if (action.type === "replaceSigner") {
          hex32(action.signer, "Invalid signer id");
          decodePublicKey(action.publicKey);
        } else {
          const t = checkU32(action.threshold, "Invalid number of approvals");
          if (t < 1 || t > MAX_TREASURY_SIGNERS) throw new BadRequest("Invalid number of approvals");
        }
        return action.treasury;
      }
      default:
        throw new BadRequest("Unsupported action");
    }
  }

  /** Throws unless this deployment has `token`. */
  private checkToken(token: unknown): asserts token is TokenSymbol {
    if (!TOKENS.includes(token as TokenSymbol) || !this.deployment.tokens[token as TokenSymbol]) {
      throw new BadRequest("Unsupported token");
    }
  }

  private async requireVault(address: unknown) {
    if (typeof address !== "string" || !(await this.isKikkoAccount(address))) {
      throw new BadRequest("Not a Kikko account");
    }
  }

  /** A vault or a treasury: anything that signs with ML-DSA keys. */
  private async requireKikkoSigner(address: string, message: string) {
    if (!(await this.isKikkoAccount(address)) && !(await this.isTreasury(address))) throw new BadRequest(message);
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
    await this.note("activity", () => this.recordSubmitted(action, sent.hash, sent.ledger || latestLedger, sent.returnValue));
    return sent.pending ? { hash: sent.hash, ledger: 0, pending: true } : { hash: sent.hash, ledger: sent.ledger };
  }

  /** Adds a transfer the relayer settled outside `submit` (an x402 payment) to both sides' history. */
  async noteTransfer(token: TokenSymbol, from: string, to: string, amount: string, hash: string, ledger: number) {
    await this.activityStore.addMany(this.submittedRows({ type: "transfer", token, from, to, amount }, hash, ledger, undefined));
  }

  /** Who the x402 demo resource is paid to, when it is on. */
  get x402PayTo(): string | null {
    const to = process.env.X402_PAY_TO ?? this.deployment.x402?.payTo;
    return to && (StrKey.isValidContract(to) || StrKey.isValidEd25519PublicKey(to)) ? to : null;
  }

  /**
   * The x402 demo: a market snapshot (Chainlink prices and the swap pool)
   * for 0.01 USDC or 0.1 XLM, paid to the demo vault and settled by this
   * relayer's own facilitator.
   */
  async x402Demo(paymentHeader: string | undefined, url: string): Promise<PaidReply> {
    const payTo = this.x402PayTo;
    if (!payTo) throw new BadRequest("The x402 demo is off on this relayer");
    return servePaid(
      this.x402,
      {
        paymentHeader,
        resource: { url, description: "Kikko market snapshot: Chainlink prices and the swap pools", mimeType: "application/json" },
        payTo,
        prices: [
          { token: "USDC", amount: "100000" },
          { token: "XLM", amount: "1000000" },
        ],
        tokens: this.deployment.tokens,
      },
      async () => {
        const [prices, pools] = await Promise.all([
          this.prices().catch(() => null),
          Promise.all(this.pairs.map((p) => this.swapPool(p, undefined).catch(() => null))),
        ]);
        return {
          snapshot: "kikko-market",
          network: this.deployment.network,
          at: new Date().toISOString(),
          prices,
          pools: pools.filter((p) => p !== null),
          paidWith: "x402: a Kikko vault approved this payment with an ML-DSA-65 signature, checked on-chain",
        };
      },
    );
  }

  private async recordSubmitted(action: Action, hash: string, ledger: number, returnValue?: unknown) {
    await this.activityStore.addMany(this.submittedRows(action, hash, ledger, returnValue));
    if (action.type === "addRecurring" || action.type === "placeOrder") await this.activityStore.setPlans(action.account, true);
  }

  /** The history rows a submitted action adds. */
  private submittedRows(action: Action, hash: string, ledger: number, returnValue: unknown): [string, ActivityItem][] {
    const rows: [string, ActivityItem][] = [];
    const base = { hash, ledger, time: new Date().toISOString(), token: null, amount: null, counterparty: null };
    const add = (address: string, item: ActivityItem) => {
      rows.push([address, item]);
    };
    const note = (address: string, kind: ActivityItem["kind"], key: string | null = null) => {
      add(address, { ...base, id: activityId(hash, kind, key), kind });
      return rows;
    };
    switch (action.type) {
      case "transfer": {
        const amount = BigInt(action.amount).toString();
        const transfer = { hash, ledger, time: base.time, token: action.token, amount };
        add(action.from, {
          ...transfer,
          id: activityId(hash, "out", action.token),
          kind: "out",
          counterparty: action.to,
        });
        add(action.to, {
          ...transfer,
          id: activityId(hash, "in", action.token),
          kind: "in",
          counterparty: action.from,
        });
        return rows;
      }
      case "swap": {
        // Shown at once; the transfer follower later sees the same two transfers.
        const pool = poolContract(this.deployment, pairOf(action.tokenIn, action.tokenOut));
        const leg = (kind: "in" | "out", token: TokenSymbol, amount: string) =>
          add(action.account, {
            hash,
            ledger,
            time: base.time,
            id: activityId(hash, kind, token),
            kind,
            token,
            amount,
            counterparty: pool,
          });
        leg("out", action.tokenIn, BigInt(action.amountIn).toString());
        if (typeof returnValue === "bigint") leg("in", action.tokenOut, returnValue.toString());
        return rows;
      }
      case "addLiquidity":
      case "removeLiquidity": {
        const pool = poolContract(this.deployment, action.pair);
        const kind = action.type === "addLiquidity" ? "out" : "in";
        const amounts: unknown[] =
          action.type === "addLiquidity" ? [action.amountA, action.amountB] : Array.isArray(returnValue) ? returnValue : [];
        for (const [i, token] of pairTokens(action.pair).entries()) {
          const amount = BigInt((amounts[i] ?? 0n) as string | bigint);
          if (amount <= 0n) continue;
          add(action.account, {
            hash,
            ledger,
            time: base.time,
            id: activityId(hash, kind, token),
            kind,
            token,
            amount: amount.toString(),
            counterparty: pool,
          });
        }
        return rows;
      }
      case "rotate":
        return note(action.account, "rotate");
      case "setGuard":
      case "cancelGuardChange":
      case "setGuardians":
      case "cancelGuardiansChange":
      case "cancelRecovery":
      case "setBackup":
      case "upgradeVault":
      case "upgradeLegacyVault":
        return note(action.account, "security", action.type);
      case "scheduleTransfer":
        return note(action.account, "security", `schedule-${String(returnValue ?? "")}`);
      case "addRecurring":
      case "placeOrder":
        return note(action.account, "plan", `${action.type}-${String(returnValue ?? "")}`);
      case "cancelRecurring":
      case "cancelOrder":
        return note(action.account, "plan", `${action.type}-${action.id}`);
      case "cancelTransfer":
        return note(action.account, "security", `cancel-${action.id}`);
      case "approveRecovery":
        return note(action.account, "security", `approve-${action.vault}`);
      case "withdrawApproval":
        return note(action.account, "security", `withdraw-${action.vault}`);
      case "addAgent":
        return note(action.account, "agent_added");
      case "revokeAgent":
        return note(action.account, "agent_revoked", action.agent);
      case "signDocument":
        return note(action.signer, "signed", action.document);
      case "revokeDocument":
        return note(action.signer, "unsigned", action.document);
      case "setThreshold":
        return note(action.treasury, "treasury", "threshold");
      default:
        // Signer changes are recorded from the factory's events.
        return rows;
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

  // ----------------------------------------------------------- treasury

  async deployTreasury(signersB64: unknown, threshold: unknown, saltHex: unknown): Promise<TreasuryDeployResponse> {
    this.require("treasury");
    if (!Array.isArray(signersB64) || signersB64.length < 1 || signersB64.length > MAX_TREASURY_SIGNERS) {
      throw new BadRequest(`A treasury needs 1 to ${MAX_TREASURY_SIGNERS} signers`);
    }
    const signers = signersB64.map(decodePublicKey);
    const ids = signers.map((pk) => toHex(keyHash(pk)));
    if (new Set(ids).size !== ids.length) throw new BadRequest("The same key is listed twice");
    const t = checkU32(threshold, "Invalid number of approvals");
    if (t < 1 || t > signers.length) throw new BadRequest("Approvals needed must be between 1 and the number of signers");
    const salt = hex32(saltHex, "Invalid salt");

    const op = this.chain.invokeOp(
      invokeContract(this.deployment.factory, "deploy_treasury", [
        xdr.ScVal.scvVec(signers.map((pk) => xdr.ScVal.scvBytes(pk))),
        xdr.ScVal.scvU32(t),
        xdr.ScVal.scvBytes(salt),
      ]),
    );
    const sent = await this.pool.run((payer) => this.chain.submit(op, payer));
    let address: string;
    if (sent.pending) {
      address = await this.view<string>(
        invokeContract(this.deployment.factory, "predict_treasury", [xdr.ScVal.scvBytes(salt)]),
      );
    } else {
      address = String(sent.returnValue);
    }
    await this.note("new treasury", async () => {
      await this.activityStore.addVault(address);
      for (const id of ids) await this.activityStore.setMember(address, id, true);
      if (!sent.pending) {
        await this.activityStore.add(address, {
          id: activityId(sent.hash, "created", null),
          hash: sent.hash,
          ledger: sent.ledger,
          time: new Date().toISOString(),
          kind: "created",
          token: null,
          amount: null,
          counterparty: null,
        });
      }
    });
    return { address, hash: sent.hash };
  }

  async treasury(address: string): Promise<TreasuryResponse> {
    this.require("treasury");
    if (!(await this.isTreasury(address))) throw new BadRequest("Not a Kikko treasury");
    await this.note("treasury", () => this.activityStore.addVault(address));
    const [threshold, signers, balances] = await Promise.all([
      this.view<number>(invokeContract(address, "threshold", [])),
      this.view<Uint8Array[]>(invokeContract(address, "signers", [])),
      this.balances(address),
    ]);
    return {
      address,
      threshold,
      signers: signers.map((s) => toHex(new Uint8Array(s))),
      balances,
    };
  }

  async treasuriesOf(keyHashHex: string): Promise<TreasuriesResponse> {
    this.require("treasury");
    if (!HEX32.test(keyHashHex)) throw new BadRequest("Invalid key hash");
    return { keyHash: keyHashHex, treasuries: await this.activityStore.treasuriesOf(keyHashHex) };
  }

  /** Opens a proposal: the treasury action plus the entries its signers approve. */
  async propose(action: Action): Promise<Proposal> {
    this.require("treasury");
    const { signer, entries, latestLedger } = await this.record(action);
    if (!(await this.isTreasury(signer))) throw new BadRequest("Proposals are for treasury actions");
    await this.proposals.prune(latestLedger);
    if (!(await this.proposals.hasRoom(signer))) {
      throw new BadRequest("This treasury has too many open proposals; finish or let some expire first");
    }
    const threshold = await this.view<number>(invokeContract(signer, "threshold", []));
    const p = await this.proposals.create({
      treasury: signer,
      action,
      authEntries: entries.map((e) => e.toXdr("base64")),
      validUntilLedger: latestLedger + PROPOSAL_LEDGERS,
      threshold,
    });
    return publicProposal(p);
  }

  async proposalList(treasury: string): Promise<Proposal[]> {
    this.require("treasury");
    if (!StrKey.isValidContract(treasury)) throw new BadRequest("Invalid treasury");
    return (await this.proposals.list(treasury)).map(publicProposal);
  }

  async proposal(id: string): Promise<Proposal> {
    return publicProposal(await this.getProposal(id));
  }

  private async getProposal(id: string): Promise<StoredProposal> {
    const p = typeof id === "string" ? await this.proposals.get(id) : undefined;
    if (!p) throw new BadRequest("Proposal not found");
    return p;
  }

  /** Adds a signer's approval; runs the action once enough are in. */
  async approve(id: string, approval: TreasuryApproval): Promise<Proposal> {
    if (typeof approval?.signer !== "string" || !Array.isArray(approval.signatures)) {
      throw new BadRequest("Invalid approval");
    }
    const signer = approval.signer.toLowerCase();
    if (!HEX32.test(signer)) throw new BadRequest("Invalid signer id");
    const maxLength = Math.ceil(SIGNATURE_LEN / 3) * 4;
    if (approval.signatures.some((sig) => typeof sig !== "string" || sig.length > maxLength)) {
      throw new BadRequest("Invalid signature");
    }
    const latest = await this.chain.server.getLatestLedger();
    await this.proposals.prune(latest.sequence);
    const p = await this.getProposal(id);
    if (p.status !== "open" && p.status !== "failed") throw new BadRequest(`This proposal is ${p.status}`);

    const [pk, threshold] = await Promise.all([
      this.view<Uint8Array | undefined>(
        invokeContract(p.treasury, "signer_key", [xdr.ScVal.scvBytes(Buffer.from(signer, "hex"))]),
      ),
      this.view<number>(invokeContract(p.treasury, "threshold", [])),
    ]);
    if (!pk) throw new BadRequest("This key is not a signer of the treasury");
    const ok = verifyTreasuryApproval(
      p.authEntries,
      p.validUntilLedger,
      this.deployment.networkPassphrase,
      new Uint8Array(pk),
      { signer, signatures: approval.signatures },
    );
    if (!ok) throw new BadRequest("The approval signature is not valid for this proposal");

    // Added in one step on the store, so approvals arriving at once at
    // different relayer copies are all kept.
    const updated = await this.proposals.addApproval(
      id,
      { signer, signatures: approval.signatures, at: new Date().toISOString() },
      threshold,
    );
    if (!updated) throw new BadRequest("Proposal not found");
    if (updated.approvals.length >= threshold && (updated.status === "open" || updated.status === "failed")) {
      return publicProposal(await this.runProposal(id));
    }
    return publicProposal(updated);
  }

  /** Runs a proposal that has enough approvals, e.g. after a failed attempt. */
  async executeProposal(id: string): Promise<Proposal> {
    const latest = await this.chain.server.getLatestLedger();
    await this.proposals.prune(latest.sequence);
    const p = await this.getProposal(id);
    if (p.status !== "open" && p.status !== "failed") throw new BadRequest(`This proposal is ${p.status}`);
    const after = await this.runProposal(id);
    if (after.status === "open") throw new BadRequest("Not enough approvals yet");
    return publicProposal(after);
  }

  /**
   * Runs a proposal at most once at a time, and never again once it has run
   * or expired: the store hands it to one caller only. Returns it as it is
   * afterwards.
   */
  private async runProposal(id: string): Promise<StoredProposal> {
    const p = await this.proposals.claim(id);
    // Someone else is running it, or it has already run.
    if (!p) return this.getProposal(id);
    // What it goes back to if it cannot run yet: a failed attempt keeps its error.
    const before = p.error ? "failed" : "open";
    try {
      // Only approvals from current signers count; signers may have changed since.
      const [threshold, signers] = await Promise.all([
        this.view<number>(invokeContract(p.treasury, "threshold", [])),
        this.view<Uint8Array[]>(invokeContract(p.treasury, "signers", [])),
      ]);
      const current = new Set(signers.map((s) => toHex(new Uint8Array(s))));
      const approvals = p.approvals.filter((a) => current.has(a.signer));
      p.threshold = threshold;
      if (approvals.length < threshold) {
        p.status = before;
        return p;
      }
      const signed = await applyTreasuryApprovals(
        p.authEntries,
        p.validUntilLedger,
        this.deployment.networkPassphrase,
        approvals,
      );
      const res = await this.submit(p.action, signed);
      p.status = "executed";
      p.hash = res.hash;
      p.pending = res.pending;
      p.error = undefined;
    } catch (e) {
      p.status = "failed";
      p.error = (e as Error).message;
      if (!(e instanceof BadRequest || e instanceof RejectedError)) {
        console.error(`[proposals] ${p.id}: ${p.error}`);
      }
    } finally {
      await this.proposals.save(p);
    }
    return p;
  }

  // --------------------------------------------------------------- swap

  /** The pairs this deployment has a pool for. */
  private get pairs(): SwapPair[] {
    return this.features.swap ? SWAP_PAIRS.filter((p) => this.deployment.pools?.[p]) : [];
  }

  /** The pair, or a clear error when this deployment does not trade it. */
  private checkPair(pair: unknown): SwapPair {
    this.require("swap");
    // Pages and tools from before there were several pools do not name one.
    if (pair === undefined) throw new BadRequest("This page is out of date. Reload Kikko and try again");
    const known = this.pairs.find((p) => p === pair);
    if (!known) throw new BadRequest("Kikko has no swap pool for this pair");
    return known;
  }

  /** What `amountIn` of `tokenIn` gets in `tokenOut` from their pool now, with the pool's reserves. */
  async swapQuote(tokenIn: unknown, tokenOut: unknown, amountIn: unknown): Promise<SwapQuoteResponse> {
    const pair = this.checkPair(tokenOut === undefined ? undefined : pairOf(tokenIn as TokenSymbol, tokenOut as TokenSymbol));
    const symbolIn = tokenIn as TokenSymbol;
    const amount = parseAmount(amountIn);
    const pool = poolContract(this.deployment, pair);
    const [out, reserves, prices] = await Promise.all([
      this.view<bigint>(
        invokeContract(pool, "quote", [addr(this.deployment.tokens[symbolIn]), nativeToScVal(amount, { type: "i128" })]),
      ),
      this.view<[bigint, bigint]>(invokeContract(pool, "reserves", [])),
      this.poolPrices(pool),
    ]);
    return {
      pair,
      tokenIn: symbolIn,
      tokenOut: tokenOut as TokenSymbol,
      amountIn: amount.toString(),
      amountOut: BigInt(out).toString(),
      reserves: both(reserves),
      feePerMille: SWAP_FEE_PER_MILLE,
      ...prices,
    };
  }

  /**
   * Market USD prices of every token the Chainlink feed covers, read from the
   * feed itself. Kept for half a minute.
   */
  async prices(): Promise<PricesResponse> {
    const feed = this.deployment.priceFeed;
    if (!feed) throw new BadRequest("No price feed on this network");
    if (this.priceCache && Date.now() - this.priceCache.at < PRICE_CACHE_MS) return this.priceCache.value;
    const ids = (Object.keys(this.deployment.tokens) as TokenSymbol[])
      .map((symbol) => [symbol, feed[symbol]] as const)
      .filter((e): e is readonly [TokenSymbol, string] => typeof e[1] === "string" && /^[0-9a-f]{64}$/i.test(e[1]));
    const rounds = await Promise.all(
      ids.map(([, id]) =>
        this.view<{ answer: bigint; timestamp: bigint }>(
          invokeContract(feed.contract, "latest_round", [
            nativeToScVal(Buffer.from(id, "hex"), { type: "bytes" }),
            nativeToScVal(18, { type: "u32" }),
          ]),
        ).catch(() => null),
      ),
    );
    const value: PricesResponse = { prices: {}, updated: {} };
    ids.forEach(([symbol], i) => {
      const r = rounds[i];
      if (!r || BigInt(r.answer) <= 0n) return;
      value.prices[symbol] = BigInt(r.answer).toString();
      value.updated[symbol] = Number(r.timestamp);
    });
    this.priceCache = { at: Date.now(), value };
    return value;
  }

  /** The feed prices a pool trades at, and when they were produced. */
  private async poolPrices(pool: string): Promise<Pick<SwapPoolResponse, "prices" | "priceUpdated">> {
    const p = await this.view<RawPrices>(invokeContract(pool, "prices", []));
    return {
      prices: both([p.price_a, p.price_b]),
      priceUpdated: [Number(p.updated_a), Number(p.updated_b)],
    };
  }

  /** A pool's holdings, prices and shares; with `account`'s part when given. */
  async swapPool(pairName: unknown, account: unknown): Promise<SwapPoolResponse> {
    const pair = this.checkPair(pairName);
    const pool = poolContract(this.deployment, pair);
    if (account !== undefined) checkAddress(account, "Invalid account");
    const [reserves, total, prices, mine] = await Promise.all([
      this.view<[bigint, bigint]>(invokeContract(pool, "reserves", [])),
      this.view<bigint>(invokeContract(pool, "total_shares", [])),
      this.poolPrices(pool),
      typeof account === "string" ? this.poolShare(pair, account) : null,
    ]);
    return {
      pair,
      reserves: both(reserves),
      totalShares: BigInt(total).toString(),
      ...prices,
      maxPriceAge: SWAP_MAX_PRICE_AGE,
      feePerMille: SWAP_FEE_PER_MILLE,
      ...(mine ? { account: { address: account as string, ...mine } } : {}),
    };
  }

  /** The pools an address has a part of. */
  async poolShares(account: unknown): Promise<PoolSharesResponse> {
    this.require("swap");
    checkAddress(account, "Invalid account");
    const all = await Promise.all(this.pairs.map((p) => this.poolShare(p, account as string)));
    return { shares: all.filter((s) => s.shares !== "0") };
  }

  /** An address's shares of a pool and what they would take out now. */
  private async poolShare(pair: SwapPair, account: string): Promise<PoolShare> {
    const pool = poolContract(this.deployment, pair);
    const shares = BigInt(await this.view<bigint>(invokeContract(pool, "shares_of", [addr(account)])));
    if (shares <= 0n) return { pair, shares: "0", withdraw: ["0", "0"] };
    const out = await this.view<[bigint, bigint]>(
      invokeContract(pool, "preview_withdraw", [nativeToScVal(shares, { type: "i128" })]),
    );
    return { pair, shares: shares.toString(), withdraw: both(out) };
  }

  /** Pool shares a deposit of these stroops (the pair's first and second token) would get right now. */
  async depositQuote(pairName: unknown, amountA: unknown, amountB: unknown): Promise<DepositQuoteResponse> {
    const pair = this.checkPair(pairName);
    const a = parseAmountOrZero(amountA);
    const b = parseAmountOrZero(amountB);
    if (a === 0n && b === 0n) throw new BadRequest("Invalid amount");
    const shares = await this.view<bigint>(
      invokeContract(poolContract(this.deployment, pair), "preview_deposit", [
        nativeToScVal(a, { type: "i128" }),
        nativeToScVal(b, { type: "i128" }),
      ]),
    );
    return { shares: BigInt(shares).toString() };
  }

  // ----------------------------------------------------------- security

  /** A vault's guard, scheduled sends, guardians, recovery and backup. */
  async security(vault: string): Promise<SecurityResponse> {
    await this.requireVault(vault);
    const call = (fn: string) => this.view<unknown>(invokeContract(vault, fn, []));
    const [guard, change, scheduled, guardians, nextGuardians, votes, recovery, backup, code] = await Promise.all([
      call("guard") as Promise<RawGuardInfo>,
      call("guard_change") as Promise<RawGuardChange | undefined>,
      call("scheduled") as Promise<RawScheduled[]>,
      call("guardians") as Promise<RawGuardians | undefined>,
      // Vault code from before changes of guardians waited has no such call.
      (call("guardians_change") as Promise<RawGuardiansChange | undefined>).then(
        (c) => ({ supported: true, change: c }),
        () => ({ supported: false, change: undefined }),
      ),
      call("recovery_votes") as Promise<Map<string, Uint8Array> | Record<string, Uint8Array>>,
      call("recovery") as Promise<RawRecovery | undefined>,
      call("backup") as Promise<Uint8Array | undefined>,
      Promise.all([
        this.chain.contractWasmHash(vault),
        this.view<Uint8Array>(invokeContract(this.deployment.factory, "account_wasm", [])),
      ]).catch(() => null),
    ]);
    const symbolOf = (token: string) =>
      (Object.entries(this.deployment.tokens) as [TokenSymbol, string][]).find(([, id]) => id === token)?.[0] ?? null;
    const limits = (list: RawLimit[], spent: bigint[] = []) =>
      list.map((l, i) => ({
        token: symbolOf(String(l.token)),
        tokenContract: String(l.token),
        amount: BigInt(l.amount).toString(),
        spent: BigInt(spent[i] ?? 0n).toString(),
      }));
    const now = Math.floor(Date.now() / 1000);
    // A finished 24 hours counts as nothing spent, as the contract will count it.
    const periodOver = now >= Number(guard.period_start) + 24 * 60 * 60;
    const voteEntries = (votes instanceof Map ? [...votes.entries()] : Object.entries(votes ?? {})).map(([guardian, hash]) => ({
      guardian: String(guardian),
      keyHash: toHex(new Uint8Array(hash)),
    }));
    const recoveryKey = recovery ? toHex(new Uint8Array(recovery.key_hash)) : null;
    // As the contract decides it: two or more guardians were needed and enough still agree.
    const backing = voteEntries.filter((v) => v.keyHash === recoveryKey && guardians?.guardians.map(String).includes(v.guardian)).length;
    const locked = nextGuardians.supported && !!recovery && !!guardians && guardians.threshold >= 2 && backing >= guardians.threshold;
    return {
      vault,
      now,
      guard:
        guard.limits.length > 0
          ? { limits: limits(guard.limits, periodOver ? [] : guard.spent), delay: Number(guard.delay), periodStart: Number(guard.period_start) }
          : null,
      guardChange: change
        ? { limits: limits(change.limits), delay: Number(change.delay), readyAt: Number(change.ready_at) }
        : null,
      scheduled: scheduled.map((t) => ({
        id: BigInt(t.id).toString(),
        token: symbolOf(String(t.token)),
        tokenContract: String(t.token),
        to: String(t.to),
        amount: BigInt(t.amount).toString(),
        readyAt: Number(t.ready_at),
      })),
      guardians: guardians
        ? { guardians: guardians.guardians.map(String), threshold: guardians.threshold, delay: Number(guardians.delay) }
        : null,
      guardiansChange: nextGuardians.change
        ? {
            guardians: nextGuardians.change.guardians.map(String),
            threshold: nextGuardians.change.threshold,
            delay: Number(nextGuardians.change.delay),
            readyAt: Number(nextGuardians.change.ready_at),
          }
        : null,
      votes: voteEntries,
      recovery: recovery ? { keyHash: recoveryKey!, readyAt: Number(recovery.ready_at) } : null,
      locked,
      changesWait: nextGuardians.supported,
      hasBackup: !!backup && backup.length > 0,
      upToDate: code ? code[0] === toHex(new Uint8Array(code[1])) : true,
      offeredCode: code ? toHex(new Uint8Array(code[1])) : null,
    };
  }

  /** Who can change the code new vaults get, and what is about to change. */
  async release(): Promise<ReleaseResponse> {
    const factory = this.deployment.factory;
    const read = <T>(fn: string) => this.view<T>(invokeContract(factory, fn, []));
    const [admin, delay, wasm, pending] = await Promise.all([
      read<string>("admin"),
      read<bigint>("delay"),
      read<Uint8Array>("account_wasm"),
      read<{ change: [string, Uint8Array | string]; ready_at: bigint } | undefined>("pending_change"),
    ]);
    const [threshold, signers] = await Promise.all([
      this.view<number>(invokeContract(admin, "threshold", [])),
      this.view<unknown[]>(invokeContract(admin, "signers", [])),
    ]);
    const change = (): ReleaseResponse["pending"] => {
      if (!pending) return null;
      const [kind, value] = pending.change;
      const readyAt = Number(pending.ready_at);
      return kind === "Admin"
        ? { kind: "admin", admin: String(value), readyAt }
        : { kind: "code", wasmHash: toHex(new Uint8Array(value as Uint8Array)), readyAt };
    };
    return {
      factory,
      admin,
      threshold,
      signers: signers.length,
      delay: Number(delay),
      accountWasmHash: toHex(new Uint8Array(wasm)),
      now: Math.floor(Date.now() / 1000),
      pending: change(),
    };
  }

  /** A vault's passkey-encrypted backup. */
  async backup(vault: string): Promise<BackupResponse> {
    if (!StrKey.isValidContract(vault)) throw new BadRequest("Invalid vault");
    // A passkey names the vault it was made for, which may be from an earlier deployment.
    if (!(await this.isLegacyVault(vault))) await this.requireVault(vault);
    const data = await this.view<Uint8Array | undefined>(invokeContract(vault, "backup", []));
    return { data: data && data.length > 0 ? Buffer.from(data).toString("base64") : null };
  }

  /**
   * Submits a vault call anyone may make: a scheduled send, or a change of
   * guard or guardians, whose wait is over, or a recovery the guardians approved. The contract
   * checks the wait and the approvals; no signature is involved.
   */
  async runOpen(call: OpenCall): Promise<SubmitResponse> {
    switch (call?.fn) {
      case "execute_transfer":
        parseU64(call.id, "Invalid scheduled send");
        break;
      case "finish_guard_change":
      case "finish_guardians_change":
        break;
      case "finish_recovery":
        decodePublicKey(call.newPublicKey);
        break;
      case "pay_recurring":
        parseU64(call.id, "Invalid repeating payment");
        break;
      case "fill_order":
        parseU64(call.id, "Invalid order");
        break;
      default:
        throw new BadRequest("Unsupported call");
    }
    await this.requireVault(call.vault);
    const func = callHostFunction(openCall(call));
    // Simulate first, so a call that is not ready fails with its reason and costs nothing.
    const tx = this.chain.build(new Account(this.mainKey, "0"), this.chain.invokeOp(func));
    const sim = await this.chain.simulateLive(tx, this.restorer);
    if ((sim.result?.auth ?? []).length > 0) throw new BadRequest("This call needs a signature");
    const sent = await this.pool.run((payer) => this.chain.submit(this.chain.invokeOp(func), payer, OPEN_CALL_MAX_FEE));
    const ledger = sent.ledger || sim.latestLedger;
    const base = { hash: sent.hash, ledger, time: new Date().toISOString(), token: null, amount: null, counterparty: null };
    if (call.fn === "finish_recovery") {
      await this.note("recovery", () =>
        this.activityStore.add(call.vault, { ...base, id: activityId(sent.hash, "recovered", null), kind: "recovered" }),
      );
    } else if (call.fn === "finish_guard_change" || call.fn === "finish_guardians_change") {
      await this.note("security change", () =>
        this.activityStore.add(call.vault, { ...base, id: activityId(sent.hash, "security", call.fn), kind: "security" }),
      );
    }
    // A repeating payment or a filled order shows up through the transfer follower too.
    // A paid-out send shows up through the transfer follower like any other.
    return sent.pending ? { hash: sent.hash, ledger: 0, pending: true } : { hash: sent.hash, ledger: sent.ledger };
  }

  // -------------------------------------------------------------- plans

  /** A vault's repeating payments and limit orders, with what each order would get now. */
  async plans(vault: string): Promise<PlansResponse> {
    await this.requireVault(vault);
    const now = Math.floor(Date.now() / 1000);
    let recurring: RawRecurring[];
    let orders: RawOrder[];
    try {
      [recurring, orders] = await Promise.all([
        this.view<RawRecurring[]>(invokeContract(vault, "recurring", [])),
        this.view<RawOrder[]>(invokeContract(vault, "orders", [])),
      ]);
    } catch {
      // Vault code from before repeating payments existed.
      return { vault, now, supported: false, recurring: [], orders: [] };
    }
    await this.note("plans", () => this.activityStore.setPlans(vault, recurring.length > 0 || orders.length > 0));
    const symbolOf = (token: string) =>
      (Object.entries(this.deployment.tokens) as [TokenSymbol, string][]).find(([, id]) => id === token)?.[0] ?? null;
    // What an order gets back is the other token of its pool's pair.
    const pairAt = (pool: string) => this.pairs.find((p) => this.deployment.pools?.[p] === pool);
    const quotes = await Promise.all(
      orders.map((o) =>
        this.view<bigint>(
          invokeContract(String(o.pool), "quote", [addr(String(o.token_in)), nativeToScVal(BigInt(o.amount_in), { type: "i128" })]),
        )
          .then((q) => BigInt(q).toString())
          .catch(() => null),
      ),
    );
    return {
      vault,
      now,
      supported: true,
      recurring: recurring.map((p) => ({
        id: BigInt(p.id).toString(),
        token: symbolOf(String(p.token)),
        tokenContract: String(p.token),
        to: String(p.to),
        amount: BigInt(p.amount).toString(),
        interval: Number(p.interval),
        nextAt: Number(p.next_at),
        remaining: Number(p.remaining),
      })),
      orders: orders.map((o, i) => {
        const tokenIn = symbolOf(String(o.token_in));
        const pair = pairAt(String(o.pool));
        return {
          id: BigInt(o.id).toString(),
          pool: String(o.pool),
          tokenIn,
          tokenOut: (pair && pairTokens(pair).find((t) => t !== tokenIn)) ?? null,
          amountIn: BigInt(o.amount_in).toString(),
          minOut: BigInt(o.min_out).toString(),
          expiresAt: Number(o.expires_at),
          quote: quotes[i],
        };
      }),
    };
  }

  /**
   * Pays the repeating payments that are due and fills the orders whose
   * price is reached (or closes those past their time). Nothing here needs
   * a signature: the vault itself checks the time and the price. Returns
   * how many calls went through. Asking during a round waits for that round,
   * so whoever asked is not told it is done while it is still going.
   */
  runKeeper(): Promise<{ checked: number; ran: number }> {
    if (!this.features.plans) return Promise.resolve({ checked: 0, ran: 0 });
    this.keeperRound ??= this.keeperOnce().finally(() => (this.keeperRound = null));
    return this.keeperRound;
  }

  private async keeperOnce(): Promise<{ checked: number; ran: number }> {
    let ran = 0;
    let checked = 0;
    let leased = false;
    try {
      // One relayer copy at a time; the others leave this round to it.
      leased = await this.shared.lease("keeper", KEEPER_LEASE_SECONDS);
      if (!leased) return { checked, ran };
      // Now and then, look at every vault we know of for plans made elsewhere.
      let vaults = await this.activityStore.planVaults();
      if (await this.shared.every("keeper-full-scan", 30 * 60)) {
        // Capped so one round stays short; plan vaults always come first.
        vaults = [...new Set([...vaults, ...(await this.activityStore.vaultList(300))])];
      }
      for (const vault of vaults) {
        let plans: PlansResponse;
        try {
          plans = await this.plans(vault);
        } catch {
          continue;
        }
        checked++;
        if (plans.recurring.length === 0 && plans.orders.length === 0) continue;
        // Fees are only paid for Kikko's own tokens and pools: any vault can plan
        // calls to other contracts, and those may cost whatever they like.
        const calls: OpenCall[] = [
          ...plans.recurring.filter((p) => p.token !== null && p.nextAt <= plans.now).map((p) => ({ fn: "pay_recurring" as const, vault, id: p.id })),
          ...plans.orders
            .filter((o) => o.tokenIn !== null && o.tokenOut !== null)
            .filter((o) => o.expiresAt < plans.now || (o.quote !== null && BigInt(o.quote) >= BigInt(o.minOut)))
            .map((o) => ({ fn: "fill_order" as const, vault, id: o.id })),
        ];
        for (const call of calls) {
          try {
            await this.runOpen(call);
            ran++;
          } catch (e) {
            // Not enough funds, over the daily allowance, the price moved: try again next round.
            if (!(e instanceof BadRequest || e instanceof RejectedError)) {
              console.error(`[keeper] ${call.fn} ${vault}: ${(e as Error).message}`);
            }
          }
        }
      }
    } catch (e) {
      console.error(`[keeper] ${(e as Error).message}`);
    } finally {
      if (leased) await this.shared.release("keeper").catch(() => undefined);
    }
    return { checked, ran };
  }

  // ------------------------------------------------------------ records

  async documentRecords(docHex: string): Promise<DocumentRecordsResponse> {
    this.require("records");
    const doc = hex32(docHex, "Invalid document hash");
    const list = await this.view<RawAttestation[]>(
      invokeContract(this.deployment.records!, "attestations", [xdr.ScVal.scvBytes(doc)]),
    );
    return {
      document: doc.toString("hex"),
      attestations: list.map((a) => ({
        signer: String(a.signer),
        ledger: a.ledger,
        timestamp: Number(a.timestamp),
        keyHash: a.key_hash ? toHex(new Uint8Array(a.key_hash)) : null,
        revokedLedger: a.revoked_ledger,
      })),
    };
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

interface RawLimit {
  token: string;
  amount: bigint;
}

interface RawGuardInfo {
  limits: RawLimit[];
  delay: bigint;
  period_start: bigint;
  spent: bigint[];
}

interface RawGuardChange {
  limits: RawLimit[];
  delay: bigint;
  ready_at: bigint;
}

interface RawScheduled {
  id: bigint;
  token: string;
  to: string;
  amount: bigint;
  ready_at: bigint;
}

interface RawGuardians {
  guardians: string[];
  threshold: number;
  delay: bigint;
}

interface RawGuardiansChange extends RawGuardians {
  ready_at: bigint;
}

interface RawRecovery {
  key_hash: Uint8Array;
  ready_at: bigint;
}

interface RawPrices {
  price_a: bigint;
  price_b: bigint;
  updated_a: bigint;
  updated_b: bigint;
}

interface RawRecurring {
  id: bigint;
  token: string;
  to: string;
  amount: bigint;
  interval: bigint;
  next_at: bigint;
  remaining: number;
}

interface RawOrder {
  id: bigint;
  pool: string;
  token_in: string;
  amount_in: bigint;
  min_out: bigint;
  expires_at: bigint;
}

interface RawAttestation {
  signer: string;
  ledger: number;
  timestamp: bigint;
  key_hash?: Uint8Array | null;
  revoked_ledger: number;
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

/** A pair of contract numbers as strings, in the same order. */
const both = (v: readonly [bigint, bigint]): [string, string] => [BigInt(v[0]).toString(), BigInt(v[1]).toString()];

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

function checkDelay(n: unknown): number {
  if (typeof n !== "number" || !Number.isInteger(n) || n < MIN_DELAY || n > MAX_DELAY) {
    throw new BadRequest("The waiting time must be between a minute and 30 days");
  }
  return n;
}

function parseU64(s: unknown, message: string): bigint {
  if (typeof s !== "string" || !/^\d{1,20}$/.test(s)) throw new BadRequest(message);
  const v = BigInt(s);
  if (v > MAX_U64) throw new BadRequest(message);
  return v;
}

/** An amount that may also be "0". */
export function parseAmountOrZero(s: unknown): bigint {
  return s === "0" ? 0n : parseAmount(s);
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
