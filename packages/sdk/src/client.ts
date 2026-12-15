import type {
  AccountResponse,
  Action,
  ActivityResponse,
  DeployResponse,
  HealthResponse,
  LookupResponse,
  PrepareResponse,
  RelayerInfo,
  SubmitResponse,
} from "./api.js";
import { prepareSignatures } from "./auth.js";
import { keyHash, toBase64, toHex, type PqKeypair } from "./keys.js";

export class RelayerClient {
  constructor(private readonly baseUrl: string) {}

  private async request<T>(path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl.replace(/\/$/, "")}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({ error: res.statusText }));
    if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`);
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

  prepare(action: Action) {
    return this.request<PrepareResponse>("/api/prepare", { action });
  }

  submit(action: Action, authEntries: string[]) {
    return this.request<SubmitResponse>("/api/submit", { action, authEntries });
  }

  /**
   * The full gasless flow: the relayer simulates the action, the wallet signs
   * the authorization entries for `signer` with its ML-DSA key, and the
   * relayer submits and pays for the transaction.
   */
  async execute(
    action: Action,
    signer: string,
    keypair: PqKeypair,
    networkPassphrase: string,
  ): Promise<SubmitResponse> {
    const prep = await this.prepare(action);
    const signed = await prepareSignatures(prep, signer, keypair, networkPassphrase);
    return this.submit(action, signed);
  }
}
