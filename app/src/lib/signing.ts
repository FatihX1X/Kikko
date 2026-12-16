import { StrKey, xdr } from "@stellar/stellar-sdk";
import {
  entryMatchesAction,
  prepareSignatures,
  type Action,
  type ActionContext,
  type PqKeypair,
  type PrepareResponse,
  type RelayerInfo,
  type SubmitResponse,
} from "@kikko/sdk";
import { errorMessage, isAmbiguousSubmitError, nextPaint } from "./format";

/** The part of the relayer client that owner-signed actions use. */
export interface ActionRelayer {
  prepare(action: Action): Promise<PrepareResponse>;
  submit(action: Action, authEntries: string[]): Promise<SubmitResponse>;
}

/** The signature went out but the reply was lost: the action may or may not have happened. */
export class SentUnsure extends Error {
  constructor() {
    super("The reply was lost after sending");
  }
}

const EXPIRED = /expir|stale/i;

/** The contract ids the wallet checks actions against: always the pinned ones. */
export function actionContext(info: RelayerInfo): ActionContext {
  return { tokens: info.tokens, records: info.records, swap: info.swap };
}

/**
 * Throws unless every entry is exactly the action's call for the right signer
 * with no nested calls beyond the action's own. Run this on anything a relayer hands over before signing.
 */
export function assertEntriesMatch(
  entries: (string | xdr.SorobanAuthorizationEntry)[],
  action: Action,
  ctx: ActionContext,
): void {
  if (entries.length === 0) throw new Error("The relayer returned nothing to sign");
  for (const e of entries) {
    if (!entryMatchesAction(e, action, ctx)) {
      throw new Error("What the relayer asked you to sign does not match your request. Nothing was signed.");
    }
  }
}

export interface OwnerActionOptions {
  relayer: ActionRelayer;
  action: Action;
  /** The vault address that signs. */
  signer: string;
  keypair: PqKeypair;
  info: RelayerInfo;
  /** Called right before signing; throw to cancel (e.g. the screen was closed). */
  beforeSign?: () => void;
}

/**
 * Prepare, verify, sign with the owner key, submit. Signs only entries that
 * match the action exactly. Throws SentUnsure when the reply to the submit was
 * lost, so the caller never asks for a second signature.
 */
export async function signOwnerAction(o: OwnerActionOptions): Promise<SubmitResponse> {
  const ctx = actionContext(o.info);
  const attempt = async (): Promise<SubmitResponse> => {
    const prep = await o.relayer.prepare(o.action);
    assertEntriesMatch(prep.authEntries, o.action, ctx);
    await nextPaint();
    o.beforeSign?.();
    const signed = await prepareSignatures(prep, o.signer, o.keypair, o.info.networkPassphrase);
    try {
      return await o.relayer.submit(o.action, signed);
    } catch (e) {
      if (isAmbiguousSubmitError(e)) throw new SentUnsure();
      throw e;
    }
  };
  try {
    return await attempt();
  } catch (e) {
    if (e instanceof SentUnsure || !EXPIRED.test(errorMessage(e))) throw e;
    return attempt(); // the signature ran out before it landed: ask for fresh entries once
  }
}

export function isStellarAddress(v: string): boolean {
  return StrKey.isValidEd25519PublicKey(v) || StrKey.isValidContract(v);
}
