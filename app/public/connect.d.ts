export declare const KIKKO_URL: string;
export declare const KIKKO_ID: "kikko";

/** `code` is a SEP-43 code: -1 internal, -2 network, -3 invalid request, -4 refused by the person. */
export declare class KikkoError extends Error {
  readonly code: number;
  constructor(code: number, message: string);
}

export interface SignOptions {
  /** The vault that should sign. Defaults to the connected one. */
  address?: string;
  networkPassphrase?: string;
}

export interface SignedTransaction {
  /** The transaction with the vault's approval in it. */
  signedTxXdr: string;
  signerAddress: string;
}

export interface SubmittedTransaction extends SignedTransaction {
  /** "pending": sent, but not confirmed yet. */
  status: "success" | "pending";
  hash: string;
}

/** A Kikko vault for a web app, with the methods of SEP-43 and the shape of a wallet picker's module. */
export declare class KikkoWallet {
  // `any`, so it fits a picker's own enum of module types.
  readonly moduleType: any;
  readonly productId: "kikko";
  readonly productName: string;
  readonly productUrl: string;
  readonly productIcon: string;
  constructor(options?: { walletUrl?: string; networkPassphrase?: string });
  /** The connected vault (C…), or null. */
  get address(): string | null;
  isAvailable(): Promise<boolean>;
  getAddress(params?: { skipRequestAccess?: boolean }): Promise<{ address: string }>;
  getNetwork(): Promise<{ network: string; networkPassphrase: string }>;
  signTransaction(xdr: string, opts: SignOptions & { submit: true }): Promise<SubmittedTransaction>;
  signTransaction(xdr: string, opts?: SignOptions & { submit?: boolean }): Promise<SignedTransaction>;
  /** Kikko sends the call and pays the network fee. */
  signAndSubmitTransaction(xdr: string, opts?: SignOptions): Promise<SubmittedTransaction>;
  signAuthEntry(authEntry: string, opts?: SignOptions): Promise<{ signedAuthEntry: string; signerAddress: string }>;
  /** Always refused: a vault signs contract calls only. */
  signMessage(message?: string, opts?: SignOptions): Promise<never>;
  disconnect(): Promise<void>;
}
