import {
  Address,
  authorizeEntry,
  buildAuthorizationEntryPreimage,
  hash,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import type { PrepareResponse } from "./api.js";
import type { PqKeypair } from "./keys.js";
import { signPayload } from "./keys.js";

// How long a signature stays valid: about five minutes of ledgers.
export const SIGNATURE_TTL_LEDGERS = 60;

type Credentials = xdr.SorobanAuthorizationEntry["credentials"];

/** The address credential an entry carries, for every address credential kind. */
function addressCredentials(credentials: Credentials) {
  switch (credentials.type) {
    case "sorobanCredentialsAddress":
      return credentials.address;
    case "sorobanCredentialsAddressV2":
      return credentials.addressV2;
    case "sorobanCredentialsAddressWithDelegates":
      return credentials.addressWithDelegates.addressCredentials;
    default:
      return null;
  }
}

/** The address an authorization entry asks a signature from, or null for source-account credentials. */
export function entrySigner(entry: xdr.SorobanAuthorizationEntry): string | null {
  const creds = addressCredentials(entry.credentials);
  return creds ? Address.fromScAddress(creds.address).toString() : null;
}

/**
 * The 32-byte payload an address credential signs. It covers the network,
 * nonce, expiration ledger and the whole invocation tree.
 */
export function authPayload(
  entry: xdr.SorobanAuthorizationEntry,
  validUntilLedger: number,
  networkPassphrase: string,
): Uint8Array {
  const preimage = buildAuthorizationEntryPreimage(entry, validUntilLedger, networkPassphrase);
  return Uint8Array.from(hash(preimage.toXdr()));
}

/**
 * Signs an authorization entry for a Kikko account with its ML-DSA-65 key. The
 * signature is the raw ML-DSA signature as `BytesN<3309>`, which is what the
 * account's `__check_auth` takes. Returns a signed copy.
 */
export async function signAuthEntry(
  entry: xdr.SorobanAuthorizationEntry,
  secretKey: Uint8Array,
  validUntilLedger: number,
  networkPassphrase: string,
): Promise<xdr.SorobanAuthorizationEntry> {
  const signer = entrySigner(entry);
  if (!signer) throw new Error("Entry does not use address credentials");
  return authorizeEntry(
    entry,
    async (_preimage: unknown, payload: Uint8Array) => ({
      signatureScVal: xdr.ScVal.scvBytes(signPayload(payload, secretKey)),
      address: signer,
    }),
    validUntilLedger,
    networkPassphrase,
    signer,
  );
}
export function decodeAuthEntry(b64: string): xdr.SorobanAuthorizationEntry {
  return xdr.SorobanAuthorizationEntry.fromXdr(b64, "base64");
}

/**
 * Signs every entry a relayer `prepare` call returned and gives back the
 * base64 entries to pass to `submit`. Refuses entries for any other address.
 */
export async function prepareSignatures(
  prep: PrepareResponse,
  signer: string,
  keypair: PqKeypair,
  networkPassphrase: string,
): Promise<string[]> {
  const validUntil = prep.latestLedger + SIGNATURE_TTL_LEDGERS;
  return Promise.all(
    prep.authEntries.map(async (b64) => {
      const entry = decodeAuthEntry(b64);
      if (entrySigner(entry) !== signer) {
        throw new Error("Relayer asked for a signature from an unexpected address");
      }
      const signed = await signAuthEntry(entry, keypair.secretKey, validUntil, networkPassphrase);
      return signed.toXdr("base64");
    }),
  );
}

export interface InvocationSummary {
  contract: string;
  fn: string;
  args: unknown[];
  subInvocations: InvocationSummary[];
}

/** A readable view of what an authorization entry allows, for review before signing. */
export function describeInvocation(
  invocation: xdr.SorobanAuthorizedInvocation,
): InvocationSummary {
  const fn = invocation.function;
  const subInvocations = invocation.subInvocations.map(describeInvocation);
  if (fn.type !== "sorobanAuthorizedFunctionTypeContractFn") {
    return { contract: "", fn: "create_contract", args: [], subInvocations };
  }
  const call = fn.contractFn;
  return {
    contract: Address.fromScAddress(call.contractAddress).toString(),
    fn: call.functionName.toString(),
    args: call.args.map((a) => scValToNative(a)),
    subInvocations,
  };
}

export function describeAuthEntries(authEntriesB64: string[]): InvocationSummary[] {
  return authEntriesB64.map((b64) => describeInvocation(decodeAuthEntry(b64).rootInvocation));
}
