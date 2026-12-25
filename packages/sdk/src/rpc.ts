import { rpc, type FeeBumpTransaction, type Transaction } from "@stellar/stellar-sdk";

/** What a crowded Stellar RPC says, as an error or as an answer. It is about the RPC, not about the transaction. */
export const RPC_CROWDED = /queue full|processing limit/i;

const WAITS_MS = [400, 800, 1600];

/** Simulates a transaction, asking again a few times when the RPC is too crowded to look at it. */
export async function simulateTransaction(
  server: Pick<rpc.Server, "simulateTransaction">,
  tx: Transaction | FeeBumpTransaction,
): Promise<rpc.Api.SimulateTransactionResponse> {
  for (let attempt = 0; ; attempt++) {
    const last = attempt >= WAITS_MS.length;
    try {
      const sim = await server.simulateTransaction(tx);
      if (last || !rpc.Api.isSimulationError(sim) || !RPC_CROWDED.test(sim.error)) return sim;
    } catch (e) {
      // A JSON-RPC error is passed on as a plain object with a message.
      if (last || !RPC_CROWDED.test(String((e as { message?: unknown })?.message ?? e))) throw e;
    }
    await new Promise((r) => setTimeout(r, WAITS_MS[attempt]));
  }
}
