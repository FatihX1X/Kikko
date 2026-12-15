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
}

export type Action =
  | {
      type: "transfer";
      token: TokenSymbol;
      /** The Kikko vault (C...) sending the funds. */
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
    };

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

export interface ActivityItem {
  /** Unique event id from the RPC. */
  id: string;
  hash: string;
  ledger: number;
  /** ISO timestamp of the ledger close. */
  time: string;
  /**
   * in / out: a token transfer to or from the account.
   * rotate: the owner key was rotated. created: the vault was deployed.
   */
  kind:
    | "in"
    | "out"
    | "rotate"
    | "created";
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

export interface ApiError {
  error: string;
}
