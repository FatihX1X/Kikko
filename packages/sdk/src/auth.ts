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
import {
  AGENT_CONTEXT,
  fromBase64,
  fromHex,
  keyHash,
  signPayload,
  toBase64,
  toHex,
  TREASURY_CONTEXT,
  verifyPayload,
} from "./keys.js";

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

/**
 * A contract struct as Soroban encodes it: a map with symbol keys in sorted
 * order.
 */
export function scStruct(fields: Record<string, xdr.ScVal>): xdr.ScVal {
  return xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((key) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val: fields[key] })),
  );
}

/** Signs an entry with a ready-made signature value. */
async function authorizeWith(
  entry: xdr.SorobanAuthorizationEntry,
  validUntilLedger: number,
  networkPassphrase: string,
  makeSignature: (payload: Uint8Array) => xdr.ScVal,
): Promise<xdr.SorobanAuthorizationEntry> {
  const signer = entrySigner(entry);
  if (!signer) throw new Error("Entry does not use address credentials");
  return authorizeEntry(
    entry,
    async (_preimage: unknown, payload: Uint8Array) => ({
      signatureScVal: makeSignature(payload),
      address: signer,
    }),
    validUntilLedger,
    networkPassphrase,
    signer,
  );
}

// ------------------------------------------------------------------ agents

/** The vault's `AgentSignature { agent, signature }` value. */
export function agentSignatureScVal(agentPublicKey: Uint8Array, signature: Uint8Array): xdr.ScVal {
  return scStruct({
    agent: xdr.ScVal.scvBytes(keyHash(agentPublicKey)),
    signature: xdr.ScVal.scvBytes(signature),
  });
}

/**
 * Signs a vault's authorization entry with an agent key. The vault accepts
 * it only for token transfers within the agent's limits.
 */
export function signAuthEntryAsAgent(
  entry: xdr.SorobanAuthorizationEntry,
  agent: PqKeypair,
  validUntilLedger: number,
  networkPassphrase: string,
): Promise<xdr.SorobanAuthorizationEntry> {
  return authorizeWith(entry, validUntilLedger, networkPassphrase, (payload) =>
    agentSignatureScVal(agent.publicKey, signPayload(payload, agent.secretKey, AGENT_CONTEXT)),
  );
}

/** Like `prepareSignatures`, for an agent key acting for `vault`. */
export async function prepareAgentSignatures(
  prep: PrepareResponse,
  vault: string,
  agent: PqKeypair,
  networkPassphrase: string,
): Promise<string[]> {
  const validUntil = prep.latestLedger + SIGNATURE_TTL_LEDGERS;
  return Promise.all(
    prep.authEntries.map(async (b64) => {
      const entry = decodeAuthEntry(b64);
      if (entrySigner(entry) !== vault) {
        throw new Error("Relayer asked for a signature from an unexpected address");
      }
      return (await signAuthEntryAsAgent(entry, agent, validUntil, networkPassphrase)).toXdr("base64");
    }),
  );
}

// ---------------------------------------------------------------- treasury

/** One signer's approval of every entry of a treasury proposal. */
export interface TreasuryApproval {
  /** Hex sha256 of the signer's public key. */
  signer: string;
  /** Base64 ML-DSA signatures, one per entry, in entry order. */
  signatures: string[];
}

/** The payloads treasury signers approve, one per entry. */
export function treasuryPayloads(
  authEntriesB64: string[],
  validUntilLedger: number,
  networkPassphrase: string,
): Uint8Array[] {
  return authEntriesB64.map((b64) =>
    authPayload(decodeAuthEntry(b64), validUntilLedger, networkPassphrase),
  );
}

export function signTreasuryApproval(
  authEntriesB64: string[],
  validUntilLedger: number,
  networkPassphrase: string,
  keypair: PqKeypair,
): TreasuryApproval {
  return {
    signer: toHex(keyHash(keypair.publicKey)),
    signatures: treasuryPayloads(authEntriesB64, validUntilLedger, networkPassphrase).map((p) =>
      toBase64(signPayload(p, keypair.secretKey, TREASURY_CONTEXT)),
    ),
  };
}

/** Checks an approval against the signer's public key before it is counted. */
export function verifyTreasuryApproval(
  authEntriesB64: string[],
  validUntilLedger: number,
  networkPassphrase: string,
  publicKey: Uint8Array,
  approval: TreasuryApproval,
): boolean {
  if (toHex(keyHash(publicKey)) !== approval.signer) return false;
  if (approval.signatures.length !== authEntriesB64.length) return false;
  const payloads = treasuryPayloads(authEntriesB64, validUntilLedger, networkPassphrase);
  return payloads.every((p, i) => {
    try {
      return verifyPayload(fromBase64(approval.signatures[i]), p, publicKey, TREASURY_CONTEXT);
    } catch {
      return false;
    }
  });
}

/**
 * The treasury's `Vec<Approval { signer, signature }>` value, sorted by
 * signer id as the contract requires.
 */
export function treasurySignatureScVal(approvals: { signer: string; signature: string }[]): xdr.ScVal {
  const sorted = [...approvals].sort((x, y) => (x.signer < y.signer ? -1 : x.signer > y.signer ? 1 : 0));
  return xdr.ScVal.scvVec(
    sorted.map((a) =>
      scStruct({
        signature: xdr.ScVal.scvBytes(fromBase64(a.signature)),
        signer: xdr.ScVal.scvBytes(fromHex(a.signer.toLowerCase())),
      }),
    ),
  );
}

/** Puts collected approvals on each entry; returns base64 signed entries. */
export async function applyTreasuryApprovals(
  authEntriesB64: string[],
  validUntilLedger: number,
  networkPassphrase: string,
  approvals: TreasuryApproval[],
): Promise<string[]> {
  return Promise.all(
    authEntriesB64.map(async (b64, i) => {
      const signature = treasurySignatureScVal(
        approvals.map((a) => ({ signer: a.signer, signature: a.signatures[i] })),
      );
      const signed = await authorizeWith(decodeAuthEntry(b64), validUntilLedger, networkPassphrase, () => signature);
      return signed.toXdr("base64");
    }),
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
