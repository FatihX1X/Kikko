/**
 * The relayer HTTP API. The relayer is the transaction source and pays every
 * network fee; the wallet only ever signs Soroban authorization entries with
 * its ML-DSA key.
 */

export type TokenSymbol = "XLM" | "USDC";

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
  explorer: string;
  /** The signed-records registry, when deployed. */
  records?: string;
  /** The XLM/USDC swap pool, when deployed. */
  swap?: string;
  /** Which optional contract features this deployment has. */
  features: RelayerFeatures;
}

export interface RelayerFeatures {
  /** Vaults support agent keys. */
  agents: boolean;
  /** The factory can deploy N-of-M treasuries. */
  treasury: boolean;
  /** The signed-records registry is deployed. */
  records: boolean;
  /** The XLM/USDC swap pool is deployed. Missing on older relayers. */
  swap?: boolean;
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
      /** Swap one token for the other in the Kikko pool, from a vault. */
      type: "swap";
      account: string;
      tokenIn: TokenSymbol;
      /** Stroops paid in, integer string. */
      amountIn: string;
      /** Fewest stroops of the other token to accept; the swap fails below it. */
      minOut: string;
    }
  | {
      /** Add liquidity to the swap pool from a vault: either token or both. */
      type: "addLiquidity";
      account: string;
      /** Stroops, integer strings; one of them may be "0". */
      amountXlm: string;
      amountUsdc: string;
      /** Fewest pool shares to accept; the deposit fails below it. */
      minShares: string;
    }
  | {
      /** Take liquidity out of the swap pool to a vault. */
      type: "removeLiquidity";
      account: string;
      /** Pool shares to give back, integer string. */
      shares: string;
      /** Fewest stroops of each token to accept; the withdrawal fails below them. */
      minXlm: string;
      minUsdc: string;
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
      /** Name the guardians (Kikko vaults) who can together hand the vault to a new key. */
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
  | { type: "cancelRecovery"; account: string }
  | {
      /** Store the passkey-encrypted recovery phrase on the vault; "" removes it. */
      type: "setBackup";
      account: string;
      /** Base64. */
      data: string;
    }
  | {
      /** Move the vault to the account code its factory deploys now. */
      type: "upgradeVault";
      account: string;
    };

/**
 * A vault call anyone may make, so the relayer submits it without a
 * signature: it only does what the owner (or the guardians) already approved.
 */
export type OpenCall =
  | { fn: "execute_transfer"; vault: string; /** Integer string. */ id: string }
  | { fn: "finish_guard_change"; vault: string }
  | { fn: "finish_recovery"; vault: string; /** Base64 ML-DSA-65 public key. */ newPublicKey: string };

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

/** Vaults this key owns from earlier deployments, with what they still hold. */
export interface LegacyVaultsResponse {
  vaults: { address: string; balances: Record<TokenSymbol, string> }[];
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
    | "recovered";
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
  tokenIn: TokenSymbol;
  tokenOut: TokenSymbol;
  /** Stroops, integer strings. */
  amountIn: string;
  amountOut: string;
  /** What the pool holds right now, in stroops. */
  reserves: Record<TokenSymbol, string>;
  /** Fee kept by the pool, in thousandths of the amount paid in. */
  feePerMille: number;
  /** The price feed's USD price per whole token, times 10^18 (integer strings). */
  prices: Record<TokenSymbol, string>;
  /** When the feed produced each price, Unix seconds. */
  priceUpdated: Record<TokenSymbol, number>;
}

/** The swap pool, and an account's part of it when one was asked for. */
export interface SwapPoolResponse {
  /** What the pool holds, in stroops. */
  reserves: Record<TokenSymbol, string>;
  /** All pool shares out, integer string. */
  totalShares: string;
  /** The price feed's USD price per whole token, times 10^18 (integer strings). */
  prices: Record<TokenSymbol, string>;
  /** When the feed produced each price, Unix seconds. */
  priceUpdated: Record<TokenSymbol, number>;
  /** The pool stops trading on a price older than this, in seconds. */
  maxPriceAge: number;
  /** Fee on swaps and deposits, in thousandths. */
  feePerMille: number;
  account?: {
    address: string;
    /** Pool shares held, integer string. */
    shares: string;
    /** What those shares take out right now, in stroops. */
    withdraw: Record<TokenSymbol, string>;
  };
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
  /** Which key (hex hash) each guardian has approved. */
  votes: { guardian: string; keyHash: string }[];
  /** A recovery that has enough approvals and is waiting. */
  recovery: { keyHash: string; readyAt: number } | null;
  hasBackup: boolean;
  /** False when the factory offers newer vault code (see the upgradeVault action). */
  upToDate: boolean;
}

export interface BackupResponse {
  /** Base64 passkey-encrypted backup, or null. */
  data: string | null;
}

export interface ApiError {
  error: string;
}
