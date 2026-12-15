import { createHash } from "node:crypto";
import { Asset, Keypair, nativeToScVal, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { Chain, invokeContract, PayerError } from "./stellar.js";

// Below this balance a payer is topped up; below the minimum it is skipped.
const LOW_BALANCE_STROOPS = 1_000n * 10_000_000n;
const MIN_BALANCE_STROOPS = 5n * 10_000_000n;

interface Payer {
  key: Keypair;
  queue: Promise<unknown>;
  pending: number;
  /** Last known XLM balance; null until the first check. */
  balance: bigint | null;
}

/**
 * Fee-paying accounts. Each has its own sequence number, so up to `size`
 * sponsored transactions run at once instead of queueing behind one account.
 * The extra accounts are derived from the main relayer key, so there is still
 * only one secret to keep.
 */
export class PayerPool {
  readonly payers: Payer[];
  private maintaining: Promise<void> | null = null;

  constructor(
    private readonly chain: Chain,
    main: Keypair,
    size: number,
    private readonly friendbotUrl: string | null,
  ) {
    const keys = [main];
    for (let i = 1; i < size; i++) {
      const seed = createHash("sha256")
        .update(main.rawSecretKey())
        .update(`kikko:payer:${i}`)
        .digest();
      keys.push(Keypair.fromRawEd25519Seed(seed));
    }
    this.payers = keys.map((key) => ({ key, queue: Promise.resolve(), pending: 0, balance: null }));
  }

  get main() {
    return this.payers[0].key;
  }

  /**
   * Runs `fn` with the least busy funded payer; calls on one payer never
   * overlap. If the payer turns out to be missing or empty, it is taken out of
   * rotation and another payer gets the job.
   */
  async run<T>(fn: (payer: Keypair) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const usable = this.payers.filter((p) => p.balance === null || p.balance >= MIN_BALANCE_STROOPS);
      if (usable.length === 0) throw new Error("Sponsored transactions are paused: the fee account is empty");
      const payer = usable.reduce((a, b) => (b.pending < a.pending ? b : a));
      try {
        return await this.withPayer(payer, fn);
      } catch (e) {
        if (!(e instanceof PayerError) || attempt >= this.payers.length) throw e;
        console.error(`[payers] ${payer.key.publicKey()} unusable (${e.message}); switching`);
        payer.balance = 0n;
        void this.maintain();
      }
    }
  }

  private withPayer<T>(payer: Payer, fn: (payer: Keypair) => Promise<T>): Promise<T> {
    payer.pending++;
    const task = () => fn(payer.key);
    const run = payer.queue.then(task, task);
    payer.queue = run.catch(() => undefined);
    return run.finally(() => {
      payer.pending--;
    });
  }

  status() {
    return {
      total: this.payers.length,
      funded: this.payers.filter((p) => p.balance !== null && p.balance >= MIN_BALANCE_STROOPS).length,
    };
  }

  /**
   * The account's XLM balance, or null if the account does not exist.
   * Throws when the network cannot be reached, so a hiccup is never mistaken
   * for a missing account.
   */
  async balanceOf(publicKey: string): Promise<bigint | null> {
    if (!(await this.chain.accountExists(publicKey))) return null;
    const xlm = Asset.native().contractId(this.chain.networkPassphrase);
    const v = await this.chain.view<bigint>(
      publicKey,
      invokeContract(xlm, "balance", [nativeToScVal(publicKey, { type: "address" })]),
    );
    return BigInt(v);
  }

  /** Creates missing payers and tops up low ones. Concurrent calls share one run. */
  maintain(): Promise<void> {
    this.maintaining ??= this.maintainOnce().finally(() => {
      this.maintaining = null;
    });
    return this.maintaining;
  }

  private async maintainOnce(): Promise<void> {
    for (const payer of this.payers) {
      try {
        let balance = await this.balanceOf(payer.key.publicKey());
        if (balance === null) {
          await this.create(payer.key);
          balance = await this.balanceOf(payer.key.publicKey());
        } else if (balance < LOW_BALANCE_STROOPS && this.friendbotUrl) {
          await this.topUp(payer.key);
          balance = await this.balanceOf(payer.key.publicKey());
        }
        payer.balance = balance ?? 0n;
      } catch (e) {
        // Keep the last known balance; the network may just be slow.
        console.error(`[payers] ${payer.key.publicKey()}: ${(e as Error).message}`);
      }
    }
    const s = this.status();
    console.log(`[payers] ${s.funded}/${s.total} funded`);
  }

  private async create(key: Keypair) {
    if (this.friendbotUrl && (await this.friendbot(key.publicKey()))) {
      console.log(`[payers] created ${key.publicKey()} with friendbot`);
      return;
    }
    if (key === this.main) throw new Error("main relayer account does not exist");
    // No friendbot: fund it from the main account, inside the main payer's queue.
    await this.withPayer(this.payers[0], async (main) => {
      const source = await this.chain.getAccount(main.publicKey());
      const tx = new TransactionBuilder(source, { fee: "1000", networkPassphrase: this.chain.networkPassphrase })
        .addOperation(Operation.createAccount({ destination: key.publicKey(), startingBalance: "100" }))
        .setTimeout(60)
        .build();
      tx.sign(main);
      await this.chain.send(tx);
    });
    console.log(`[payers] created ${key.publicKey()} from the main account`);
  }

  /**
   * Friendbot only funds new accounts, so a top-up funds a throwaway account
   * and merges it into the payer.
   */
  private async topUp(key: Keypair) {
    const temp = Keypair.random();
    if (!(await this.friendbot(temp.publicKey()))) return;
    const source = await this.chain.getAccount(temp.publicKey());
    const tx = new TransactionBuilder(source, { fee: "1000", networkPassphrase: this.chain.networkPassphrase })
      .addOperation(Operation.accountMerge({ destination: key.publicKey() }))
      .setTimeout(60)
      .build();
    tx.sign(temp);
    await this.chain.send(tx);
    console.log(`[payers] topped up ${key.publicKey()}`);
  }

  private async friendbot(publicKey: string): Promise<boolean> {
    try {
      const res = await fetch(`${this.friendbotUrl}?addr=${publicKey}`, {
        signal: AbortSignal.timeout(30_000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }
}
