import type {
  AccountResponse,
  Action,
  ActivityResponse,
  AgentsResponse,
  BackupResponse,
  DeployResponse,
  DocumentRecordsResponse,
  HealthResponse,
  LegacyVaultsResponse,
  LookupResponse,
  OpenCall,
  PlansResponse,
  PrepareResponse,
  Proposal,
  ProposalsResponse,
  RelayerInfo,
  ReleaseResponse,
  SecurityResponse,
  SubmitResponse,
  SwapQuoteResponse,
  PoolSharesResponse,
  SwapPair,
  SwapPoolResponse,
  PricesResponse,
  DepositQuoteResponse,
  TokenSymbol,
  TreasuriesResponse,
  TreasuryDeployResponse,
  TreasuryResponse,
} from "./api.js";
import { assertEntriesMatch, type ActionContext } from "./actions.js";
import { prepareAgentSignatures, prepareSignatures, type TreasuryApproval } from "./auth.js";
import { keyHash, toBase64, toHex, type PqKeypair } from "./keys.js";

/**
 * True when a failed request may still have reached the network (connection
 * lost, gateway error, timeout). Signing again could then do the same thing twice.
 */
export function isLostReply(e: unknown): boolean {
  if (e instanceof LostReplyError || e instanceof TypeError) return true;
  const m = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  return /failed to fetch|networkerror|load failed|network request failed|fetch failed|econnrefused|\b(502|503|504)\b|request failed \(5\d\d\)|unreadable answer|bad gateway|service unavailable|gateway time-?out|timed? ?out|timeout|aborted/i.test(
    m,
  );
}

/** The signature went out, but no answer came back: the action may or may not have run. */
export class LostReplyError extends Error {
  constructor(options?: { cause?: unknown }) {
    super("It was signed and sent, but no answer came back, so it may have gone through. Check the vault's activity before trying again.", options);
    this.name = "LostReplyError";
  }
}

export class RelayerClient {
  private known?: Promise<RelayerInfo>;

  constructor(private readonly baseUrl: string) {}

  private async request<T>(path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl.replace(/\/$/, "")}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    // A gateway answers in HTML: name the status, so callers can tell a lost reply from a refusal.
    if (!res.ok) throw new Error((typeof data?.error === "string" && data.error) || `Request failed (${res.status})`);
    if (data === null) throw new Error(`The relayer sent an unreadable answer (${res.status})`);
    return data as T;
  }

  info() {
    return this.request<RelayerInfo>("/api/info");
  }

  deploy(publicKey: Uint8Array) {
    return this.request<DeployResponse>("/api/deploy", { publicKey: toBase64(publicKey) });
  }

  account(address: string) {
    return this.request<AccountResponse>(`/api/account/${address}`);
  }

  activity(address: string, limit = 25) {
    return this.request<ActivityResponse>(`/api/activity/${address}?limit=${limit}`);
  }

  health() {
    return this.request<HealthResponse>("/api/health");
  }

  lookup(publicKey: Uint8Array) {
    return this.request<LookupResponse>(`/api/lookup/${toHex(keyHash(publicKey))}`);
  }

  /** Vaults this key owns from earlier deployments, whose funds can be moved over. */
  legacyVaults(publicKey: Uint8Array) {
    return this.request<LegacyVaultsResponse>(`/api/legacy/${toHex(keyHash(publicKey))}`);
  }

  prepare(action: Action) {
    return this.request<PrepareResponse>("/api/prepare", { action });
  }

  submit(action: Action, authEntries: string[]) {
    return this.request<SubmitResponse>("/api/submit", { action, authEntries });
  }

  /** Submits, and names a lost reply as one instead of as a failure. */
  private async submitOnce(action: Action, signed: string[]): Promise<SubmitResponse> {
    try {
      return await this.submit(action, signed);
    } catch (e) {
      throw isLostReply(e) ? new LostReplyError({ cause: e }) : e;
    }
  }

  /** The contract ids this relayer names, asked for once. */
  private async context(): Promise<ActionContext> {
    this.known ??= this.info().catch((e) => {
      this.known = undefined;
      throw e;
    });
    const { tokens, records, pools } = await this.known;
    return { tokens, records, pools };
  }

  /**
   * The full gasless flow: the relayer simulates the action, the wallet signs
   * the one authorization entry for `signer` with its ML-DSA key, and the
   * relayer submits and pays for the transaction. The entry is checked first:
   * anything but this action is refused unsigned. Pass `ctx` with contract
   * ids you trust to check against those instead of the relayer's own.
   */
  async execute(
    action: Action,
    signer: string,
    keypair: PqKeypair,
    networkPassphrase: string,
    ctx?: ActionContext,
  ): Promise<SubmitResponse> {
    const prep = await this.prepare(action);
    assertEntriesMatch(prep.authEntries, action, ctx ?? (await this.context()));
    const signed = await prepareSignatures(prep, signer, keypair, networkPassphrase);
    return this.submitOnce(action, signed);
  }

  /** Same gasless flow, signed by an agent key acting for `vault`. */
  async executeAsAgent(
    action: Action,
    vault: string,
    agent: PqKeypair,
    networkPassphrase: string,
    ctx?: ActionContext,
  ): Promise<SubmitResponse> {
    const prep = await this.prepare(action);
    assertEntriesMatch(prep.authEntries, action, ctx ?? (await this.context()));
    const signed = await prepareAgentSignatures(prep, vault, agent, networkPassphrase);
    return this.submitOnce(action, signed);
  }

  /** The vault's agent keys with their limits and current spending. */
  agents(vault: string) {
    return this.request<AgentsResponse>(`/api/agents/${vault}`);
  }

  /** Deploys an N-of-M treasury. `salt` defaults to 32 random bytes. */
  deployTreasury(signers: Uint8Array[], threshold: number, salt?: Uint8Array) {
    const s = salt ?? crypto.getRandomValues(new Uint8Array(32));
    return this.request<TreasuryDeployResponse>("/api/treasury/deploy", {
      signers: signers.map(toBase64),
      threshold,
      salt: toHex(s),
    });
  }

  treasury(address: string) {
    return this.request<TreasuryResponse>(`/api/treasury/${address}`);
  }

  /** Treasuries this public key is a signer of. */
  treasuriesOf(publicKey: Uint8Array) {
    return this.request<TreasuriesResponse>(`/api/treasuries/${toHex(keyHash(publicKey))}`);
  }

  proposals(treasury: string) {
    return this.request<ProposalsResponse>(`/api/proposals?treasury=${treasury}`);
  }

  proposal(id: string) {
    return this.request<Proposal>(`/api/proposals/${id}`);
  }

  /** Opens a proposal for a treasury action; signers then approve it. */
  propose(action: Action) {
    return this.request<Proposal>("/api/proposals", { action });
  }

  /** Adds an approval. The action runs as soon as enough approvals are in. */
  approveProposal(id: string, approval: TreasuryApproval) {
    return this.request<Proposal>(`/api/proposals/${id}/approve`, approval);
  }

  /** Retries running a proposal that has enough approvals. */
  executeProposal(id: string) {
    return this.request<Proposal>(`/api/proposals/${id}/execute`, {});
  }

  /** Market USD prices of the tokens, from the Chainlink price feed. */
  prices() {
    return this.request<PricesResponse>("/api/prices");
  }

  /** What `amountIn` stroops of `tokenIn` would get in `tokenOut` from their pair's pool right now. */
  swapQuote(tokenIn: TokenSymbol, tokenOut: TokenSymbol, amountIn: string) {
    return this.request<SwapQuoteResponse>(
      `/api/swap/quote?tokenIn=${tokenIn}&tokenOut=${tokenOut}&amountIn=${encodeURIComponent(amountIn)}`,
    );
  }

  /** A pair's swap pool, with `account`'s shares when given. */
  swapPool(pair: SwapPair, account?: string) {
    return this.request<SwapPoolResponse>(
      `/api/swap/pool?pair=${encodeURIComponent(pair)}${account ? `&account=${encodeURIComponent(account)}` : ""}`,
    );
  }

  /** `account`'s part of every swap pool it has one in. */
  poolShares(account: string) {
    return this.request<PoolSharesResponse>(`/api/swap/shares?account=${encodeURIComponent(account)}`);
  }

  /** Pool shares a deposit of these stroops (the pair's first and second token) would get right now. */
  depositQuote(pair: SwapPair, amountA: string, amountB: string) {
    return this.request<DepositQuoteResponse>(
      `/api/swap/deposit-quote?pair=${encodeURIComponent(pair)}&a=${encodeURIComponent(amountA)}&b=${encodeURIComponent(amountB)}`,
    );
  }

  /** A vault's waiting period, scheduled sends, guardians and recovery. */
  security(vault: string) {
    return this.request<SecurityResponse>(`/api/vault/${encodeURIComponent(vault)}/security`);
  }

  /** Who can change the code new vaults get, and what is about to change. */
  release() {
    return this.request<ReleaseResponse>("/api/release");
  }

  /** A vault's repeating payments and limit orders. */
  plans(vault: string) {
    return this.request<PlansResponse>(`/api/vault/${encodeURIComponent(vault)}/plans`);
  }

  /** Asks the relayer to make due repeating payments and fill orders now. */
  runKeeper() {
    return this.request<{ checked: number; ran: number }>("/api/keeper", {});
  }

  /** A vault's passkey-encrypted backup, if it has one. */
  backup(vault: string) {
    return this.request<BackupResponse>(`/api/vault/${encodeURIComponent(vault)}/backup`);
  }

  /**
   * Sends a contract call that a vault approved in another app: the call's
   * `HostFunction` and the signed entries, all base64 XDR. The relayer pays the fee.
   */
  submitAppCall(func: string, authEntries: string[]) {
    return this.request<SubmitResponse>("/api/apps/submit", { func, authEntries });
  }

  /** Runs a vault call that needs no signature (a send whose wait is over, a finished recovery). */
  runOpen(call: OpenCall) {
    return this.request<SubmitResponse>("/api/vault/run", { call });
  }

  /** On-chain signatures of a document hash (hex). */
  documentRecords(documentHex: string) {
    return this.request<DocumentRecordsResponse>(`/api/records/${documentHex}`);
  }
}
