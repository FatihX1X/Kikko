import type { RelayerClient } from "@kikko/sdk";

/**
 * Wakes the relayer's keeper and waits until it has done something, at most
 * about a minute and a half. One round is not always enough: the chain's clock
 * runs a few seconds behind, so a payment that starts "now" is not due yet, and
 * another copy of the relayer may be in the middle of a round.
 */
export async function keeperUntil(client: RelayerClient, done: () => Promise<boolean>): Promise<boolean> {
  for (let i = 0; i < 18; i++) {
    // The relayer allows two wake-ups a minute.
    if (i % 7 === 1) await client.runKeeper().catch(() => undefined);
    if (await done()) return true;
    await new Promise((r) => setTimeout(r, 5_000));
  }
  return false;
}
