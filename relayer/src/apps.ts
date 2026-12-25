import { Account, Address, rpc, xdr } from "@stellar/stellar-sdk";
import { decodeAuthEntry, entrySigner, TOKEN_SYMBOLS, type SubmitResponse } from "@kikko/sdk";
import { BadRequest } from "./errors.js";
import { RejectedError } from "./stellar.js";
import { credentialsOf, readTransfer, type FacilitatorHost } from "./x402.js";

/**
 * Contract calls that a Kikko vault approved in another web app.
 *
 * Which calls a vault signs is decided in the wallet, in front of its owner,
 * and enforced by the vault contract. This only pays the network fee, so it
 * checks what that could cost: one call, approved by Kikko vaults alone, that
 * works in a simulation with the real signatures, within a fee limit. The fee
 * accounts are never part of a call: they approve nothing here.
 */

/** Most one call may cost in fees: 1 XLM. A swap costs about 0.01; the first deposit somewhere up to about 0.3. */
export const APP_CALL_MAX_FEE_STROOPS = 10_000_000n;
const MAX_ENTRIES = 5;
const INCLUSION_FEE = 1_000n;

export type AppCallHost = Omit<FacilitatorHost, "payments"> & { readonly deployment: { factory: string } };

export interface AppCall {
  func: xdr.HostFunction;
  entries: xdr.SorobanAuthorizationEntry[];
  /** The vault that approved it. */
  vault: string;
}

export class AppCalls {
  constructor(
    private readonly host: AppCallHost,
    private readonly maxFee = APP_CALL_MAX_FEE_STROOPS,
  ) {}

  /** Everything that can be checked without the network. */
  check(func: unknown, authEntries: unknown): AppCall {
    let fn: xdr.HostFunction;
    try {
      fn = xdr.HostFunction.fromXdr(String(func), "base64");
    } catch {
      throw new BadRequest("The call could not be read");
    }
    if (fn.type !== "hostFunctionTypeInvokeContract") throw new BadRequest("Only contract calls are sent here");
    if (!Array.isArray(authEntries) || authEntries.length === 0 || authEntries.length > MAX_ENTRIES) {
      throw new BadRequest(`Give 1 to ${MAX_ENTRIES} signed authorization entries`);
    }
    const entries = authEntries.map((b64) => {
      try {
        return decodeAuthEntry(String(b64));
      } catch {
        throw new BadRequest("Malformed authorization entry");
      }
    });
    const vault = entrySigner(entries[0]);
    for (const entry of entries) {
      const creds = credentialsOf(entry);
      if (!vault || !creds || entrySigner(entry) !== vault || creds.signature.type === "scvVoid") {
        throw new BadRequest("Every authorization must be signed by the same Kikko vault");
      }
    }
    const target = Address.fromScAddress(fn.invokeContract.contractAddress).toString();
    if (target === vault || target === this.host.deployment.factory) throw new BadRequest("Changes to a vault are made in Kikko itself");
    return { func: fn, entries, vault: vault! };
  }

  async submit(func: unknown, authEntries: unknown): Promise<SubmitResponse> {
    const call = this.check(func, authEntries);
    const { chain, pool } = this.host;
    if (!(await this.host.isKikkoAccount(call.vault))) throw new BadRequest("Only Kikko vaults can use this");

    const op = chain.invokeOp(call.func, call.entries);
    // With the signatures in place this runs the vault's own check: key, daily limit and all.
    const sim = await chain.simulate(chain.build(new Account(pool.main.publicKey(), "0"), op));
    if (call.entries.some((e) => credentialsOf(e)!.signatureExpirationLedger <= sim.latestLedger)) {
      throw new BadRequest("Signature expired, please approve again");
    }
    const resourceFee = BigInt(sim.minResourceFee) + BigInt(rpc.Api.isSimulationRestore(sim) ? sim.restorePreamble.minResourceFee : 0);
    if (resourceFee + resourceFee / 5n + INCLUSION_FEE > this.maxFee) {
      throw new RejectedError("The network fee for this call is higher than Kikko pays");
    }

    const sent = await pool.run((payer) => chain.submit(op, payer, this.maxFee));
    if (sent.pending) return { hash: sent.hash, ledger: 0, pending: true };
    console.log(`[apps] sent a call from ${call.vault} (${sent.hash})`);
    await this.note(call.vault, sim.events ?? [], sent.hash, sent.ledger).catch((e) => console.error("[apps] history:", (e as Error).message));
    return { hash: sent.hash, ledger: sent.ledger };
  }

  /** Shows the vault's coin moves in its history at once; the transfer follower sees the same ones later. */
  private async note(vault: string, events: readonly xdr.DiagnosticEvent[], hash: string, ledger: number) {
    for (const { event } of events) {
      const t = readTransfer(event);
      const token = t && TOKEN_SYMBOLS.find((s) => this.host.deployment.tokens[s] === t.asset);
      if (!t || !token || t.amount <= 0n || (t.from !== vault && t.to !== vault)) continue;
      await this.host.noteTransfer(token, t.from, t.to, t.amount.toString(), hash, ledger);
    }
  }
}
