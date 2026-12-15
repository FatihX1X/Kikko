import { describe, expect, it } from "vitest";
import { Keypair, StrKey, xdr } from "@stellar/stellar-sdk";
import { keypairFromSeed, toBase64 } from "@kikko/sdk";
import type { Deployment } from "../src/config.js";
import { BadRequest, Relayer } from "../src/relayer.js";
import { eventErrorCodes, simulationMessage } from "../src/stellar.js";

const PASSPHRASE = "Test SDF Network ; September 2015";
const OTHER = StrKey.encodeContract(Buffer.alloc(32, 9));
const VAULT = StrKey.encodeContract(Buffer.alloc(32, 8));
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

function deployment(): Deployment {
  return {
    network: "testnet",
    networkPassphrase: PASSPHRASE,
    rpcUrl: "http://127.0.0.1:1",
    explorer: "",
    relayer: "",
    factory: StrKey.encodeContract(Buffer.alloc(32, 7)),
    accountWasmHash: "00".repeat(32),
    tokens: { XLM, USDC: StrKey.encodeContract(Buffer.alloc(32, 6)) },
    usdcIssuer: "",
    features: { agents: true },
  };
}

/** Name and arguments of a contract call. */
function callOf(func: xdr.HostFunction) {
  if (func.type !== "hostFunctionTypeInvokeContract") throw new Error(func.type);
  return { fn: func.invokeContract.functionName.toString(), args: func.invokeContract.args };
}

describe("agent actions", () => {
  function vaultRelayer() {
    const r = new Relayer(deployment(), Keypair.random(), { payers: 1, friendbotUrl: null });
    r.isKikkoAccount = async (a: string) => a === VAULT;
    const hostFunction = (r as unknown as { hostFunction(a: unknown): Promise<{ func: xdr.HostFunction; signer: string }> })
      .hostFunction.bind(r);
    return { r, hostFunction };
  }
  const agentKey = toBase64(keypairFromSeed(new Uint8Array(32).fill(3)).publicKey);
  const base = {
    type: "addAgent" as const,
    account: VAULT,
    publicKey: agentKey,
    limits: [{ token: "XLM" as const, amount: "1000" }],
    recipients: [],
    periodLedgers: 17_280,
    expiresLedger: 100_000,
  };

  it("builds add_agent with the token contract and limits", async () => {
    const { hostFunction } = vaultRelayer();
    const { func, signer } = await hostFunction(base);
    expect(signer).toBe(VAULT);
    const { fn, args } = callOf(func);
    expect(fn).toBe("add_agent");
    expect(args).toHaveLength(5);
    const limits = args[1];
    if (limits.type !== "scvVec") throw new Error(limits.type);
    const limit = limits.vec![0];
    if (limit.type !== "scvMap") throw new Error(limit.type);
    expect(limit.map!.map((e) => e.key.toString())).toEqual(
      [xdr.ScVal.scvSymbol("amount").toString(), xdr.ScVal.scvSymbol("token").toString()],
    );
  });

  it("refuses bad policies before simulating", async () => {
    const { hostFunction } = vaultRelayer();
    const bad = [
      { ...base, limits: [] },
      { ...base, limits: [{ token: "BTC", amount: "1" }] },
      { ...base, limits: [{ token: "XLM", amount: "1" }, { token: "XLM", amount: "2" }] },
      { ...base, limits: [{ token: "XLM", amount: "0" }] },
      { ...base, recipients: ["nope"] },
      { ...base, periodLedgers: 0 },
      { ...base, expiresLedger: -1 },
      { ...base, publicKey: "AAAA" },
      { ...base, account: OTHER },
      { type: "revokeAgent", account: VAULT, agent: "xyz" },
    ];
    for (const action of bad) {
      await expect(hostFunction(action), JSON.stringify(action).slice(0, 80)).rejects.toBeInstanceOf(BadRequest);
    }
  });
});

describe("error messages", () => {
  it("explains Kikko contract errors, also inside a failed account check", () => {
    const failedCheck = "HostError: Error(Auth, InvalidAction)\nEvent log:\n failed account authentication with error Error(Contract, #104)";
    expect(simulationMessage(failedCheck)).toMatch(/spending limit/);
    expect(simulationMessage("HostError: Error(Auth, InvalidAction)")).toMatch(/rejected the signature/);
    expect(simulationMessage("HostError: Error(Contract, #10)")).toBe("Insufficient balance");
  });

  it("finds the vault's reason in the diagnostic events of a refused account check", () => {
    // Shape the testnet RPC returns when an agent key goes over its limit.
    const vault = "CBMH74SZO23KWTM6IFGZLF4J4TD23LJYMF44AWBOCYI5SNENZNXR73QY";
    const events = [
      { event: { type: "diagnostic", body: { v0: { topics: [{ symbol: "fn_call" }], data: { vec: [{ address: vault }] } } } } },
      {
        event: {
          contract_id: vault,
          body: { v0: { topics: [{ symbol: "error" }, { error: { contract: 104 } }], data: { string: "escalating" } } },
        },
      },
      {
        event: {
          body: {
            v0: {
              topics: [{ symbol: "error" }, { error: { auth: "invalid_action" } }],
              data: { vec: [{ string: "failed account authentication with error" }, { address: vault }, { error: { contract: 104 } }] },
            },
          },
        },
      },
    ];
    expect(eventErrorCodes(events)).toEqual(["104", "104"]);
    expect(simulationMessage("HostError: Error(Auth, InvalidAction)", events)).toMatch(/spending limit/);
    expect(simulationMessage("HostError: Error(Auth, InvalidAction)", [])).toMatch(/rejected the signature/);
    expect(eventErrorCodes(undefined)).toEqual([]);
  });
});
