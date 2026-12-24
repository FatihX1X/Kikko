/**
 * The relayer HTTP API. The relayer is the transaction source and pays every
 * network fee; the wallet only ever signs Soroban authorization entries with
 * its ML-DSA key.
 */

/** Every token a Kikko vault holds and sends. */
export const TOKEN_SYMBOLS = ["XLM", "USDC", "EURC"] as const;
export type TokenSymbol = (typeof TOKEN_SYMBOLS)[number];

/** The pairs the swap pools trade, one pool each. The first token is the pool's token A. */
export const SWAP_PAIRS = ["XLM/USDC", "EURC/USDC", "EURC/XLM"] as const;
export type SwapPair = (typeof SWAP_PAIRS)[number];

/** A pair's two tokens, in pool order. */
export function pairTokens(pair: SwapPair): [TokenSymbol, TokenSymbol] {
  return pair.split("/") as [TokenSymbol, TokenSymbol];
}

/** The pair that trades these two tokens, whichever way round; null when none does. */
export function pairOf(a: TokenSymbol, b: TokenSymbol): SwapPair | null {
  return SWAP_PAIRS.find((p) => p === `${a}/${b}` || p === `${b}/${a}`) ?? null;
}

/** Classic Stellar assets behind the tokens: code and issuer, null for XLM. */
export interface TokenAsset {
  code: string;
  issuer: string | null;
}

export interface RelayerInfo {
  network: string;
  networkPassphrase: string;
  rpcUrl: string;
  /** Public key of the account that pays fees. */
  relayer: string;
  factory: string;
  accountWasmHash: string;
  tokens: Record<TokenSymbol, string>;
  usdcIssuer: string;
  /** Issuer of each classic asset behind a token (none for XLM). Missing on older relayers. */
  issuers?: Partial<Record<TokenSymbol, string>>;
  explorer: string;
  /** The signed-records registry, when deployed. */
  records?: string;
  /** The swap pool of each pair, when deployed. */
  pools?: Partial<Record<SwapPair, string>>;
  /** Which optional contract features this deployment has. */
  features: RelayerFeatures;
  /**
   * The relayer's x402 facilitator (at /x402) for payments from Kikko vaults,
   * and whether its paid demo resource (/x402/demo) is on. Missing on older relayers.
   */
  x402?: { network: string; demo: boolean };
}

export interface RelayerFeatures {
  /** Vaults support agent keys. */
  agents: boolean;
  /** The factory can deploy N-of-M treasuries. */
  treasury: boolean;
  /** The signed-records registry is deployed. */
  records: boolean;
  /** The swap pools are deployed. Missing on older relayers. */
  swap?: boolean;
  /** Vault code has repeating payments and limit orders. Missing on older relayers. */
  plans?: boolean;
}

/** Per-period spending cap for one token, for an agent key. */
export interface AgentLimitInput {
  token: TokenSymbol;
  /** Stroops (7 decimals), integer string. */
  amount: string;
}

export type Action =
  | {
      type: "transfer";
      token: TokenSymbol;
      /** The Kikko vault or treasury (C...) sending the funds. */
      from: string;
      /** Any Stellar address, G... or C.... */
      to: string;
      /** Amount in the token's smallest unit (7 decimals), as an integer string. */
      amount: string;
    }
  | {
      type: "rotate";
      account: string;
      /** Base64 ML-DSA-65 public key. */
      newPublicKey: string;
    }
  | {
      /** Give an agent key limited spending rights on a vault. */
      type: "addAgent";
      account: string;
      /** Base64 ML-DSA-65 public key of the agent. */
      publicKey: string;
      limits: AgentLimitInput[];
      /** Allowed recipients; empty means anyone. */
      recipients: string[];
      /** Length of a spending period in ledgers (about 5 s each). */
      periodLedgers: number;
      /** Last ledger the agent can sign in. */
      expiresLedger: number;
    }
  | { type: "revokeAgent"; account: string; /** Hex agent id. */ agent: string }
  | {
      /** Record on-chain that a vault or treasury signs a document hash. */
      type: "signDocument";
      signer: string;
      /** Hex SHA-256 of the document. */
      document: string;
    }
  | { type: "revokeDocument"; signer: string; document: string }
  | { type: "addSigner"; treasury: string; /** Base64 public key. */ publicKey: string }
  | { type: "removeSigner"; treasury: string; /** Hex signer id. */ signer: string }
  | { type: "replaceSigner"; treasury: string; signer: string; publicKey: string }
  | { type: "setThreshold"; treasury: string; threshold: number }
  | {
      /** Swap one token for another in the Kikko pool of that pair, from a vault. */
      type: "swap";
      account: string;
      tokenIn: TokenSymbol;
      tokenOut: TokenSymbol;
      /** Stroops paid in, integer string. */
      amountIn: string;
      /** Fewest stroops of `tokenOut` to accept; the swap fails below it. */
      minOut: string;
    }
  | {
      /** Add liquidity to a pair's swap pool from a vault: either token or both. */
      type: "addLiquidity";
      account: string;
      pair: SwapPair;
      /** Stroops of the pair's first and second token, integer strings; one of them may be "0". */
      amountA: string;
      amountB: string;
      /** Fewest pool shares to accept; the deposit fails below it. */
      minShares: string;
    }
  | {
      /** Take liquidity out of a pair's swap pool to a vault. */
      type: "removeLiquidity";
      account: string;
      pair: SwapPair;
      /** Pool shares to give back, integer string. */
      shares: string;
      /** Fewest stroops of the pair's first and second token to accept; the withdrawal fails below them. */
      minA: string;
      minB: string;
    }
  | {
      /**
       * Set the vault's daily allowance per token and the waiting period for
       * anything over it. No limits turns the guard off. A looser setting
       * (or turning it off) waits the current period before it applies.
       */
      type: "setGuard";
      account: string;
      limits: AgentLimitInput[];
      /** Seconds. */
      delay: number;
    }
  | { type: "cancelGuardChange"; account: string }
  | {
      /** Send after the guard's waiting period; can be cancelled until then. */
      type: "scheduleTransfer";
      account: string;
      token: TokenSymbol;
      to: string;
      /** Stroops, integer string. */
      amount: string;
    }
  | { type: "cancelTransfer"; account: string; /** Scheduled transfer id, integer string. */ id: string }
  | {
      /**
       * Name the guardians (Kikko vaults) who can together hand the vault to
       * a new key. Changing or removing them, or naming the first ones while a
       * guard is on, waits before it applies.
       */
      type: "setGuardians";
      account: string;
      /** Empty turns recovery off. */
      guardians: string[];
      threshold: number;
      /** Seconds a recovery waits once enough guardians agree. */
      delay: number;
    }
  | {
      /** A guardian (`account`) approves handing `vault` to the key with this hash. */
      type: "approveRecovery";
      account: string;
      vault: string;
      /** Hex sha256 of the new ML-DSA-65 public key. */
      keyHash: string;
    }
  | {
      /** A guardian (`account`) takes back their approval for `vault`. */
      type: "withdrawApproval";
      account: string;
      vault: string;
    }
  | {
      /** Stop a recovery one guardian alone could start. Where two or more must agree, only they can. */
      type: "cancelRecovery";
      account: string;
    }
  | { type: "cancelGuardiansChange"; account: string }
  | {
      /** Store the passkey-encrypted recovery phrase on the vault; "" removes it. */
      type: "setBackup";
      account: string;
      /** Base64. */
      data: string;
    }
  | {
      /**
       * Move the vault to the account code with this hash. The signature
       * covers the hash, and the vault only takes code its factory offers.
       */
      type: "upgradeVault";
      account: string;
      /** Hex sha256 of the code. */
      wasmHash: string;
    }
  | {
      /**
       * Vaults of an earlier deployment only: take the last code their factory
       * offers, which lets them move to the owner's current vault without the
       * daily limit in the way. Their old code cannot name the version in the
       * signature, so check what the factory offers before signing.
       */
      type: "upgradeLegacyVault";
      account: string;
    }
  | {
      /**
       * Pay `amount` of `token` to `to` every `interval` seconds from
       * `firstAt`, `count` times (0: until cancelled). The vault pays each
       * one itself when it is due; nobody else can change it.
       */
      type: "addRecurring";
      account: string;
      token: TokenSymbol;
      to: string;
      /** Stroops, integer string. */
      amount: string;
      /** Seconds between payments, at least 60. */
      interval: number;
      /** Unix seconds of the first payment; now or earlier means now. */
      firstAt: number;
      /** Number of payments; 0 for until cancelled. */
      count: number;
    }
  | { type: "cancelRecurring"; account: string; /** Integer string. */ id: string }
  | {
      /**
       * A limit order: swap `amountIn` of `tokenIn` for `tokenOut` in the
       * pair's pool as soon as that returns at least `minOut`, until
       * `expiresAt`. The funds stay in the vault until it fills.
       */
      type: "placeOrder";
      account: string;
      tokenIn: TokenSymbol;
      tokenOut: TokenSymbol;
      /** Stroops, integer strings. */
      amountIn: string;
      minOut: string;
      /** Unix seconds. */
      expiresAt: number;
    }
  | { type: "cancelOrder"; account: string; /** Integer string. */ id: string };

/**
 * A vault call anyone may make, so the relayer submits it without a
 * signature: it only does what the owner (or the guardians) already approved.
 */
export type OpenCall =
  | { fn: "execute_transfer"; vault: string; /** Integer string. */ id: string }
  | { fn: "finish_guard_change"; vault: string }
  | { fn: "finish_guardians_change"; vault: string }
  | { fn: "finish_recovery"; vault: string; /** Base64 ML-DSA-65 public key. */ newPublicKey: string }
  | { fn: "pay_recurring"; vault: string; /** Integer string. */ id: string }
  | { fn: "fill_order"; vault: string; /** Integer string. */ id: string };

export interface DeployRequest {
  /** Base64 ML-DSA-65 public key. */
  publicKey: string;
}

export interface DeployResponse {
  address: string;
  created: boolean;
  hash?: string;
}

export interface PrepareResponse {
  /** Base64 XDR SorobanAuthorizationEntry values the account must sign. */
  authEntries: string[];
  latestLedger: number;
}

export interface SubmitRequest {
  action: Action;
  /** Base64 XDR of the signed entries, in the order prepare returned them. */
  authEntries: string[];
}

export interface SubmitResponse {
  hash: string;
  /** 0 while pending. */
  ledger: number;
  /**
   * True when the transaction was sent but not confirmed in time. It may still
   * land: never sign the same action again; check the hash or activity instead.
   */
  pending?: boolean;
}

export interface AccountResponse {
  address: string;
  isKikko: boolean;
  balances: Record<TokenSymbol, string>;
  /** Hex sha256 of the current owner key; Kikko accounts only. */
  keyHash?: string;
}

export interface LookupResponse {
  address: string | null;
}

/** A vault's part of a swap pool. */
export interface PoolShare {
  pair: SwapPair;
  /** Pool shares held, integer string. */
  shares: string;
  /** What those shares take out right now, in stroops, in pair order. */
  withdraw: [string, string];
}

/** The swap pools a vault has a part of. */
export interface PoolSharesResponse {
  shares: PoolShare[];
}

/** Vaults this key owns from earlier deployments, with what they still hold. */
export interface LegacyVaultsResponse {
  /**
   * `earn` is the vault's part of the XLM/USDC pool, the only one earlier
   * vaults could use. Left out when it has none, or it could not be read.
   */
  vaults: { address: string; balances: Record<TokenSymbol, string>; earn?: PoolShare }[];
}

export interface ActivityItem {
  /** Unique event id from the RPC. */
  id: string;
  hash: string;
  ledger: number;
  /** ISO timestamp of the ledger close. */
  time: string;
  /**
   * in / out: a token transfer to or from the account.
   * rotate: the owner key was rotated. created: the vault or treasury was deployed.
   * agent_added / agent_revoked: an agent key was given or taken away.
   * signed / unsigned: a document was signed or the signature withdrawn.
   * treasury: a treasury changed its signers or threshold.
   * security: a waiting period, scheduled send, guardian or backup setting changed.
   * recovered: guardians handed the vault to a new key.
   * plan: a repeating payment or limit order was set up or cancelled.
   */
  kind:
    | "in"
    | "out"
    | "rotate"
    | "created"
    | "agent_added"
    | "agent_revoked"
    | "signed"
    | "unsigned"
    | "treasury"
    | "security"
    | "recovered"
    | "plan";
  token: TokenSymbol | null;
  /** Amount in stroops (integer string) for in / out, otherwise null. */
  amount: string | null;
  /** The other side of a transfer, otherwise null. */
  counterparty: string | null;
}

export interface ActivityResponse {
  items: ActivityItem[];
  /** Oldest ledger the RPC still keeps events for; older activity is not listed. */
  oldestLedger: number;
}

export interface HealthResponse {
  ok: boolean;
  latestLedger: number;
  /** False when the factory is gone, e.g. after a testnet reset. */
  factoryAlive: boolean;
  /** Number of fee-paying accounts and how many can currently pay. */
  payers: { total: number; funded: number };
  /**
   * Where history, proposals and limits are kept: "shared" is a database all
   * relayer copies use, "local" is this process only; "unreachable" when the
   * database does not answer.
   */
  storage?: "shared" | "local" | "unreachable";
}

export interface AgentLimitInfo {
  token: TokenSymbol | null;
  /** Token contract id. */
  tokenContract: string;
  /** Per-period cap and what was spent in the current period, in stroops. */
  amount: string;
  spent: string;
}

export interface AgentInfo {
  /** Hex sha256 of the agent's public key. */
  id: string;
  limits: AgentLimitInfo[];
  recipients: string[];
  periodLedgers: number;
  expiresLedger: number;
  periodStart: number;
  expired: boolean;
}

export interface AgentsResponse {
  vault: string;
  agents: AgentInfo[];
  latestLedger: number;
}

export interface TreasuryDeployRequest {
  /** Base64 ML-DSA-65 public keys of the signers. */
  signers: string[];
  threshold: number;
  /** Hex, 32 random bytes chosen by the creator. */
  salt: string;
}

export interface TreasuryDeployResponse {
  address: string;
  hash: string;
}

export interface TreasuryResponse {
  address: string;
  threshold: number;
  /** Hex signer ids, ascending. */
  signers: string[];
  balances: Record<TokenSymbol, string>;
}

export interface TreasuriesResponse {
  keyHash: string;
  /** Treasuries the key is currently a signer of, as far as the relayer has seen. */
  treasuries: string[];
}

export type ProposalStatus = "open" | "executing" | "executed" | "failed" | "expired";

/**
 * A treasury action waiting for approvals. The relayer only coordinates:
 * every approval is checked again on-chain when the action runs.
 */
export interface Proposal {
  id: string;
  treasury: string;
  action: Action;
  /** Base64 unsigned entries every signer approves. */
  authEntries: string[];
  /** Expiration ledger all approvals are made for. */
  validUntilLedger: number;
  threshold: number;
  approvals: TreasuryApprovalRecord[];
  status: ProposalStatus;
  hash?: string;
  /** Sent but not yet confirmed when the relayer replied. */
  pending?: boolean;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface TreasuryApprovalRecord {
  /** Hex signer id. */
  signer: string;
  at: string;
}

export interface ProposalsResponse {
  proposals: Proposal[];
}

export interface DocumentAttestation {
  signer: string;
  ledger: number;
  /** Seconds since the Unix epoch. */
  timestamp: number;
  /** Hex hash of the vault key that signed; null for a treasury. */
  keyHash: string | null;
  /** Ledger the signature was withdrawn in; 0 while it stands. */
  revokedLedger: number;
}

export interface DocumentRecordsResponse {
  document: string;
  attestations: DocumentAttestation[];
}

export interface SwapQuoteResponse {
  pair: SwapPair;
  tokenIn: TokenSymbol;
  tokenOut: TokenSymbol;
  /** Stroops, integer strings. */
  amountIn: string;
  amountOut: string;
  /** What the pool holds right now, in stroops, in pair order. */
  reserves: [string, string];
  /** Fee kept by the pool, in thousandths of the amount paid in. */
  feePerMille: number;
  /** The price feed's USD price per whole token, times 10^18 (integer strings), in pair order. */
  prices: [string, string];
  /** When the feed produced each price, Unix seconds, in pair order. */
  priceUpdated: [number, number];
}

/** Market prices from the Chainlink price feed, for the tokens it covers. */
export interface PricesResponse {
  /** USD per whole token, times 10^18 (integer strings). */
  prices: Partial<Record<TokenSymbol, string>>;
  /** When the feed produced each price, Unix seconds. */
  updated: Partial<Record<TokenSymbol, number>>;
}

/** One pair's swap pool, and an account's part of it when one was asked for. */
export interface SwapPoolResponse {
  pair: SwapPair;
  /** What the pool holds, in stroops, in pair order. */
  reserves: [string, string];
  /** All pool shares out, integer string. */
  totalShares: string;
  /** The price feed's USD price per whole token, times 10^18 (integer strings), in pair order. */
  prices: [string, string];
  /** When the feed produced each price, Unix seconds, in pair order. */
  priceUpdated: [number, number];
  /** The pool stops trading on a price older than this, in seconds. */
  maxPriceAge: number;
  /** Fee on swaps and deposits, in thousandths. */
  feePerMille: number;
  account?: PoolShare & { address: string };
}

export interface DepositQuoteResponse {
  /** Pool shares a deposit of these amounts gets right now, integer string. */
  shares: string;
}

/** A guarded token: its daily allowance and what left the vault in the current 24 hours. */
export interface GuardLimitInfo {
  token: TokenSymbol | null;
  tokenContract: string;
  /** Stroops. */
  amount: string;
  spent: string;
}

export interface ScheduledTransferInfo {
  /** Integer string. */
  id: string;
  token: TokenSymbol | null;
  tokenContract: string;
  to: string;
  /** Stroops. */
  amount: string;
  /** Unix seconds from when anyone can pay it out. */
  readyAt: number;
}

/** A vault's security settings and everything waiting on them. Times are Unix seconds. */
export interface SecurityResponse {
  vault: string;
  /** The relayer's clock, to count down against. */
  now: number;
  guard: { limits: GuardLimitInfo[]; delay: number; periodStart: number } | null;
  /** A looser guard waiting to apply; `limits` empty means turning it off. */
  guardChange: { limits: GuardLimitInfo[]; delay: number; readyAt: number } | null;
  scheduled: ScheduledTransferInfo[];
  guardians: { guardians: string[]; threshold: number; delay: number } | null;
  /** New guardians waiting to apply; `guardians` empty means recovery turns off. */
  guardiansChange: { guardians: string[]; threshold: number; delay: number; readyAt: number } | null;
  /** Which key (hex hash) each guardian has approved. */
  votes: { guardian: string; keyHash: string }[];
  /** A recovery that has enough approvals and is waiting. */
  recovery: { keyHash: string; readyAt: number } | null;
  /** True while a recovery two or more guardians agreed on is under way: the vault signs nothing until it ends. */
  locked: boolean;
  /** Whether changes of guardians wait and approvals can be taken back; false for older vault code. */
  changesWait: boolean;
  hasBackup: boolean;
  /** False when the factory offers newer vault code (see the upgradeVault action). */
  upToDate: boolean;
  /** Hex hash of the vault code the factory offers now; null when it could not be read. */
  offeredCode: string | null;
}

/**
 * Who can change the code new vaults get, and what is about to change. The
 * admin is an N-of-M ML-DSA-65 multisig; a change waits `delay` seconds
 * after it is announced on-chain.
 */
export interface ReleaseResponse {
  factory: string;
  /** The multisig (a Kikko treasury) that decides. */
  admin: string;
  threshold: number;
  /** How many keys the admin has. */
  signers: number;
  /** Seconds a change waits. */
  delay: number;
  /** Hex hash of the code new vaults get. */
  accountWasmHash: string;
  /** The relayer's clock, Unix seconds. */
  now: number;
  pending:
    | { kind: "code"; wasmHash: string; readyAt: number }
    | { kind: "admin"; admin: string; readyAt: number }
    | null;
}

export interface RecurringInfo {
  /** Integer string. */
  id: string;
  token: TokenSymbol | null;
  tokenContract: string;
  to: string;
  /** Stroops. */
  amount: string;
  /** Seconds between payments. */
  interval: number;
  /** Unix seconds the next payment is due. */
  nextAt: number;
  /** Payments still to make; 0 means until cancelled. */
  remaining: number;
}

export interface OrderInfo {
  /** Integer string. */
  id: string;
  pool: string;
  tokenIn: TokenSymbol | null;
  tokenOut: TokenSymbol | null;
  /** Stroops. */
  amountIn: string;
  minOut: string;
  /** Unix seconds. */
  expiresAt: number;
  /** What the pool would pay for it right now, in stroops; null without a price. */
  quote: string | null;
}

/** A vault's repeating payments and limit orders. */
export interface PlansResponse {
  vault: string;
  /** The relayer's clock, Unix seconds. */
  now: number;
  /** False when the vault runs older code without them (see the upgradeVault action). */
  supported: boolean;
  recurring: RecurringInfo[];
  orders: OrderInfo[];
}

export interface BackupResponse {
  /** Base64 passkey-encrypted backup, or null. */
  data: string | null;
}

export interface ApiError {
  error: string;
}
