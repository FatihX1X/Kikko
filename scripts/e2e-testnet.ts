// End-to-end check against testnet and a running relayer:
//   create vault -> migrate from a classic account -> gasless send ->
//   rotate key -> old key rejected -> recover with new phrase -> send again,
// then, when the deployment has them: agent keys, an N-of-M treasury,
// signed records and XLM/USDC swaps; and last the vault's security:
// a waiting period, scheduled sends, a passkey backup and recovery by a
// trusted person (about three minutes of waiting in all).
// Usage: npm run relayer   (in another terminal)
//        npm run e2e
import {
  Asset,
  Contract,
  Keypair,
  nativeToScVal,
  Operation,
  rpc,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import {
  fromStroops,
  generateAgentSeed,
  generateMnemonic,
  hashDocument,
  keyHash,
  keypairFromMnemonic,
  keypairFromSeed,
  RelayerClient,
  decodeAuthEntry,
  signAuthEntry,
  signTreasuryApproval,
  toBase64,
  toHex,
  toStroops,
  type Action,
  type PqKeypair,
  type RelayerInfo,
  type TokenSymbol,
} from "@kikko/sdk";

const RELAYER = process.env.RELAYER_URL ?? "http://localhost:8787";
const HORIZON = "https://horizon-testnet.stellar.org";
const client = new RelayerClient(RELAYER);

function step(msg: string) {
  console.log(`\n▶ ${msg}`);
}

async function friendbot(pub: string) {
  const res = await fetch(`https://friendbot.stellar.org/?addr=${pub}`);
  if (!res.ok) throw new Error(`friendbot: ${res.status}`);
}

async function sendClassic(server: rpc.Server, passphrase: string, kp: Keypair, op: xdr.Operation) {
  const source = await server.getAccount(kp.publicKey());
  let tx = new TransactionBuilder(source, { fee: "10000", networkPassphrase: passphrase })
    .addOperation(op)
    .setTimeout(120)
    .build();
  if (op.body.type === "invokeHostFunction") tx = await server.prepareTransaction(tx);
  tx.sign(kp);
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR") throw new Error(`send failed: ${JSON.stringify(sent.errorResult)}`);
  for (let i = 0; i < 60; i++) {
    const r = await server.getTransaction(sent.hash);
    if (r.status === "SUCCESS") return sent.hash;
    if (r.status === "FAILED") throw new Error(`tx ${sent.hash} failed`);
    await new Promise((res) => setTimeout(res, 1000));
  }
  throw new Error("timeout");
}

async function tryGetUsdc(server: rpc.Server, passphrase: string, kp: Keypair, issuer: string) {
  // Swap a little XLM for testnet USDC on the DEX, if there is liquidity.
  const usdc = new Asset("USDC", issuer);
  const source = await server.getAccount(kp.publicKey());
  const tx = new TransactionBuilder(source, { fee: "10000", networkPassphrase: passphrase })
    .addOperation(Operation.changeTrust({ asset: usdc }))
    .addOperation(
      Operation.pathPaymentStrictSend({
        sendAsset: Asset.native(),
        sendAmount: "100",
        destination: kp.publicKey(),
        destAsset: usdc,
        destMin: "0.0000001",
      }),
    )
    .setTimeout(120)
    .build();
  tx.sign(kp);
  const res = await fetch(`${HORIZON}/transactions`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `tx=${encodeURIComponent(tx.toXDR())}`,
  });
  return res.ok;
}

async function main() {
  const info = await client.info();
  const server = new rpc.Server(info.rpcUrl);
  console.log(`relayer ${info.relayer}, factory ${info.factory}`);

  step("create vault (gasless deploy)");
  const phrase1 = generateMnemonic();
  const key1 = keypairFromMnemonic(phrase1);
  const { address: vault, created } = await client.deploy(key1.publicKey);
  console.log(`vault ${vault} created=${created}`);
  const again = await client.deploy(key1.publicKey);
  if (again.address !== vault || again.created) throw new Error("deploy is not idempotent");

  step("migrate XLM (and USDC if the DEX has liquidity) from a classic account");
  const classic = Keypair.random();
  await friendbot(classic.publicKey());
  const gotUsdc = await tryGetUsdc(server, info.networkPassphrase, classic, info.usdcIssuer);
  const before = await client.account(classic.publicKey());
  console.log(`classic balances: ${fromStroops(before.balances.XLM)} XLM, ${fromStroops(before.balances.USDC)} USDC (usdc swap ok=${gotUsdc})`);
  const tokens = [info.tokens.XLM];
  const amounts = [toStroops("500")];
  if (BigInt(before.balances.USDC) > 0n) {
    tokens.push(info.tokens.USDC);
    amounts.push(before.balances.USDC);
  }
  const migrate = new Contract(info.factory).call(
    "migrate",
    nativeToScVal(classic.publicKey(), { type: "address" }),
    nativeToScVal(vault, { type: "address" }),
    xdr.ScVal.scvVec(tokens.map((t) => nativeToScVal(t, { type: "address" }))),
    xdr.ScVal.scvVec(amounts.map((a) => nativeToScVal(BigInt(a), { type: "i128" }))),
  );
  const migrateHash = await sendClassic(server, info.networkPassphrase, classic, migrate);
  let acct = await client.account(vault);
  console.log(`migrate tx ${migrateHash}`);
  console.log(`vault balances: ${fromStroops(acct.balances.XLM)} XLM, ${fromStroops(acct.balances.USDC)} USDC`);
  if (acct.balances.XLM !== toStroops("500")) throw new Error("migration did not arrive");
  if (!acct.isKikko) throw new Error("vault not recognised as Kikko account");

  step("gasless send: 25 XLM from the vault to a fresh account");
  const recipient = Keypair.random().publicKey();
  await friendbot(recipient);
  const relayerBefore = (await client.account(info.relayer)).balances.XLM;
  const sent = await client.execute(
    { type: "transfer", token: "XLM", from: vault, to: recipient, amount: toStroops("25") },
    vault,
    key1,
    info.networkPassphrase,
  );
  const relayerAfter = (await client.account(info.relayer)).balances.XLM;
  acct = await client.account(vault);
  console.log(`tx ${sent.hash}; vault now ${fromStroops(acct.balances.XLM)} XLM`);
  console.log(`relayer paid ${fromStroops(BigInt(relayerBefore) - BigInt(relayerAfter))} XLM in fees`);
  if (acct.balances.XLM !== toStroops("475")) throw new Error("vault did not pay exactly 25 XLM");

  step("relayer health");
  const health = await client.health();
  console.log(JSON.stringify(health));
  if (!health.ok || !health.factoryAlive || health.payers.funded < 2) throw new Error("relayer unhealthy");

  step("6 sponsored sends at the same time");
  const t0 = Date.now();
  const parallel = await Promise.all(
    Array.from({ length: 6 }, () =>
      client.execute(
        { type: "transfer", token: "XLM", from: vault, to: recipient, amount: toStroops("1") },
        vault,
        key1,
        info.networkPassphrase,
      ),
    ),
  );
  acct = await client.account(vault);
  console.log(`${parallel.length} txs in ${((Date.now() - t0) / 1000).toFixed(1)}s; vault now ${fromStroops(acct.balances.XLM)} XLM`);
  if (new Set(parallel.map((p) => p.hash)).size !== 6) throw new Error("duplicate transactions");
  if (acct.balances.XLM !== toStroops("469")) throw new Error("parallel sends did not all land");

  step("an expired signature is refused with a clear message");
  const prep = await client.prepare({ type: "transfer", token: "XLM", from: vault, to: recipient, amount: "1" });
  const stale = await Promise.all(
    prep.authEntries.map(async (b64) =>
      (await signAuthEntry(decodeAuthEntry(b64), key1.secretKey, prep.latestLedger, info.networkPassphrase)).toXdr("base64"),
    ),
  );
  await expectFailure(() =>
    client.submit({ type: "transfer", token: "XLM", from: vault, to: recipient, amount: "1" }, stale),
  );

  step("activity history (migration comes from the factory event follower)");
  let kinds: string[] = [];
  for (let i = 0; i < 20; i++) {
    const act = await client.activity(vault, 50);
    kinds = act.items.map((it) => it.kind);
    if (kinds.includes("created") && kinds.includes("in") && kinds.filter((k) => k === "out").length >= 7) break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  console.log(`activity kinds: ${kinds.join(", ")}`);
  if (!kinds.includes("created") || !kinds.includes("in")) throw new Error("activity is missing the creation or the migration");

  if (BigInt(acct.balances.USDC) > 0n) {
    step("gasless USDC send back to the classic account (it has a USDC trustline)");
    const usdcSent = await client.execute(
      { type: "transfer", token: "USDC", from: vault, to: classic.publicKey(), amount: toStroops("1") },
      vault,
      key1,
      info.networkPassphrase,
    );
    acct = await client.account(vault);
    console.log(`tx ${usdcSent.hash}; vault now ${fromStroops(acct.balances.USDC)} USDC`);

    step("USDC to an account without a trustline is refused with a clear message");
    await expectFailure(() =>
      client.execute(
        { type: "transfer", token: "USDC", from: vault, to: recipient, amount: "1" },
        vault,
        key1,
        info.networkPassphrase,
      ),
    );
  }

  step("a vault can send to another vault (contract to contract)");
  const other = await client.deploy(keypairFromMnemonic(generateMnemonic()).publicKey);
  await client.execute(
    { type: "transfer", token: "XLM", from: vault, to: other.address, amount: toStroops("10") },
    vault,
    key1,
    info.networkPassphrase,
  );
  const otherAcct = await client.account(other.address);
  if (otherAcct.balances.XLM !== toStroops("10")) throw new Error("vault-to-vault transfer failed");
  console.log(`second vault ${other.address} received 10 XLM`);

  step("a wrong key cannot move funds");
  const stranger = keypairFromMnemonic(generateMnemonic());
  await expectFailure(() =>
    client.execute(
      { type: "transfer", token: "XLM", from: vault, to: recipient, amount: "1" },
      vault,
      stranger,
      info.networkPassphrase,
    ),
  );

  step("rotate key");
  const phrase2 = generateMnemonic();
  const key2 = keypairFromMnemonic(phrase2);
  const rotated = await client.execute(
    { type: "rotate", account: vault, newPublicKey: toBase64(key2.publicKey) },
    vault,
    key1,
    info.networkPassphrase,
  );
  console.log(`tx ${rotated.hash}`);

  step("old key is rejected after rotation");
  await expectFailure(() =>
    client.execute(
      { type: "transfer", token: "XLM", from: vault, to: recipient, amount: "1" },
      vault,
      key1,
      info.networkPassphrase,
    ),
  );

  step("recover from the new phrase");
  const recovered = await client.lookup(keypairFromMnemonic(phrase2).publicKey);
  if (recovered.address !== vault) throw new Error(`lookup returned ${recovered.address}`);
  const old = await client.lookup(key1.publicKey);
  if (old.address !== null) throw new Error("old phrase still resolves");
  console.log(`new phrase -> ${recovered.address}; old phrase -> none`);

  step("send with the new key");
  const last = await client.execute(
    { type: "transfer", token: "XLM", from: vault, to: recipient, amount: toStroops("5") },
    vault,
    key2,
    info.networkPassphrase,
  );
  acct = await client.account(vault);
  console.log(`tx ${last.hash}; vault now ${fromStroops(acct.balances.XLM)} XLM`);

  await newFeatures(info, vault, key2, recipient);
  await securityFeatures(info, vault, key2, recipient);

  console.log(`\n✅ all checks passed. Vault: ${info.explorer}/contract/${vault}`);
}

async function newFeatures(info: RelayerInfo, vault: string, owner: PqKeypair, recipient: string) {
  const features = info.features ?? { agents: false, treasury: false, records: false, swap: false };
  const xlm = async (address: string) => BigInt((await client.account(address)).balances.XLM);
  const own = (action: Action) => client.execute(action, vault, owner, info.networkPassphrase);

  if (features.agents) {
    step("agent key: 20 XLM per day, valid for one day");
    const agent = keypairFromSeed(generateAgentSeed());
    const { latestLedger } = await client.agents(vault);
    await own({
      type: "addAgent",
      account: vault,
      publicKey: toBase64(agent.publicKey),
      limits: [{ token: "XLM", amount: toStroops("20") }],
      recipients: [],
      periodLedgers: 17_280,
      expiresLedger: latestLedger + 17_280,
    });
    const id = toHex(keyHash(agent.publicKey));
    const pay = (amount: string) =>
      client.executeAsAgent(
        { type: "transfer", token: "XLM", from: vault, to: recipient, amount: toStroops(amount) },
        vault,
        agent,
        info.networkPassphrase,
      );
    const before = await xlm(vault);
    await pay("15");
    if (before - (await xlm(vault)) !== BigInt(toStroops("15"))) throw new Error("agent payment did not land");
    const listed = (await client.agents(vault)).agents.find((a) => a.id === id);
    console.log(`agent ${id.slice(0, 12)} spent ${fromStroops(listed?.limits[0].spent ?? "0")} XLM`);
    if (listed?.limits[0].spent !== toStroops("15")) throw new Error("agent spending not tracked");

    step("agent key cannot go over its limit or do anything but send");
    await expectFailure(() => pay("10"));
    await expectFailure(() =>
      client.executeAsAgent(
        { type: "rotate", account: vault, newPublicKey: toBase64(agent.publicKey) },
        vault,
        agent,
        info.networkPassphrase,
      ),
    );

    step("removed agent key stops working");
    await own({ type: "revokeAgent", account: vault, agent: id });
    await expectFailure(() => pay("1"));
  }

  let treasury: string | null = null;
  let members: PqKeypair[] = [];
  const approveAll = async (action: Action, signers: PqKeypair[]) => {
    const p = await client.propose(action);
    let last = p;
    for (const signer of signers) {
      last = await client.approveProposal(p.id, signTreasuryApproval(p.authEntries, p.validUntilLedger, info.networkPassphrase, signer));
    }
    return last;
  };

  if (features.treasury) {
    step("treasury: 2 of 3 post-quantum signers");
    members = [owner, keypairFromMnemonic(generateMnemonic()), keypairFromMnemonic(generateMnemonic())];
    const created = await client.deployTreasury(members.map((m) => m.publicKey), 2);
    treasury = created.address;
    const t = await client.treasury(treasury);
    console.log(`treasury ${treasury}: ${t.threshold} of ${t.signers.length}`);
    if (t.threshold !== 2 || t.signers.length !== 3) throw new Error("treasury setup is wrong");
    await own({ type: "transfer", token: "XLM", from: vault, to: treasury, amount: toStroops("50") });

    step("one approval is not enough; the second one sends");
    const send: Action = { type: "transfer", token: "XLM", from: treasury, to: recipient, amount: toStroops("20") };
    const p = await client.propose(send);
    const first = await client.approveProposal(
      p.id,
      signTreasuryApproval(p.authEntries, p.validUntilLedger, info.networkPassphrase, members[1]),
    );
    if (first.status !== "open") throw new Error(`proposal ran with one approval: ${first.status}`);
    // An outsider's approval is refused.
    await expectFailure(() =>
      client.approveProposal(
        p.id,
        signTreasuryApproval(p.authEntries, p.validUntilLedger, info.networkPassphrase, keypairFromMnemonic(generateMnemonic())),
      ),
    );
    const done = await client.approveProposal(
      p.id,
      signTreasuryApproval(p.authEntries, p.validUntilLedger, info.networkPassphrase, members[2]),
    );
    console.log(`proposal ${done.status}, tx ${done.hash}`);
    if (done.status !== "executed") throw new Error(`proposal failed: ${done.error}`);
    if ((await xlm(treasury)) !== BigInt(toStroops("30"))) throw new Error("treasury did not pay exactly 20 XLM");

    step("treasury: raise to 3 of 3 with two approvals");
    const raised = await approveAll({ type: "setThreshold", treasury, threshold: 3 }, [members[0], members[1]]);
    if (raised.status !== "executed" || (await client.treasury(treasury)).threshold !== 3) {
      throw new Error(`threshold change failed: ${raised.error}`);
    }

    step("signers can find their treasury");
    let found: string[] = [];
    for (let i = 0; i < 20 && !found.includes(treasury); i++) {
      found = (await client.treasuriesOf(members[2].publicKey)).treasuries;
      if (!found.includes(treasury)) await new Promise((r) => setTimeout(r, 3000));
    }
    if (!found.includes(treasury)) throw new Error("treasury not listed for its signer");
  }

  if (features.records) {
    step("signed records: the vault signs a document hash");
    const doc = toHex(hashDocument(new TextEncoder().encode(`Kikko e2e document ${Date.now()}`)));
    await own({ type: "signDocument", signer: vault, document: doc });
    let recs = await client.documentRecords(doc);
    const mine = recs.attestations.find((a) => a.signer === vault);
    if (!mine || mine.keyHash !== toHex(keyHash(owner.publicKey))) throw new Error("record or key hash missing");
    console.log(`signed at ledger ${mine.ledger}, key ${mine.keyHash?.slice(0, 12)}`);
    await expectFailure(() => own({ type: "signDocument", signer: vault, document: doc }));

    if (treasury) {
      step("the treasury co-signs with 3 approvals");
      const co = await approveAll({ type: "signDocument", signer: treasury, document: doc }, members);
      if (co.status !== "executed") throw new Error(`treasury signing failed: ${co.error}`);
    }

    step("withdrawing a signature keeps the record, marked");
    await own({ type: "revokeDocument", signer: vault, document: doc });
    recs = await client.documentRecords(doc);
    const withdrawn = recs.attestations.find((a) => a.signer === vault);
    if (!withdrawn || withdrawn.revokedLedger === 0) throw new Error("withdrawal not recorded");
    console.log(`${recs.attestations.length} record(s); vault's withdrawn at ledger ${withdrawn.revokedLedger}`);
  }

  const pool = info.pools?.["XLM/USDC"];
  if (features.swap && pool) {
    const balances = async () => (await client.account(vault)).balances;

    step("swap: 10 XLM for USDC inside the vault, gasless");
    const before = await balances();
    const quote = await client.swapQuote("XLM", "USDC", toStroops("10"));
    const minOut = ((BigInt(quote.amountOut) * 99n) / 100n).toString();
    const swapped = await own({ type: "swap", account: vault, tokenIn: "XLM", tokenOut: "USDC", amountIn: toStroops("10"), minOut });
    const after = await balances();
    const gotUsdc = BigInt(after.USDC) - BigInt(before.USDC);
    if (BigInt(before.XLM) - BigInt(after.XLM) !== BigInt(toStroops("10"))) throw new Error("vault did not pay exactly 10 XLM");
    if (gotUsdc < BigInt(minOut)) throw new Error(`got ${gotUsdc} USDC stroops, less than ${minOut}`);
    console.log(`tx ${swapped.hash}; 10 XLM -> ${fromStroops(gotUsdc)} USDC (quoted ${fromStroops(quote.amountOut)})`);
    // The pool pays the feed's market price less 0.3%, not a price of its own.
    const market = (BigInt(toStroops("10")) * BigInt(quote.prices[0])) / BigInt(quote.prices[1]);
    const fair = (market * 997n) / 1000n;
    if (gotUsdc > fair || gotUsdc < (fair * 99n) / 100n) throw new Error(`swap paid ${gotUsdc}, market less fee is ${fair}`);
    console.log(`market price: 1 XLM = ${fromStroops(BigInt(quote.prices[0]) / 100_000_000_000n)} USD`);

    step("a swap that asks for more than the pool pays is refused, nothing moves");
    const greedy = await client.swapQuote("XLM", "USDC", toStroops("1"));
    await expectFailure(() =>
      own({ type: "swap", account: vault, tokenIn: "XLM", tokenOut: "USDC", amountIn: toStroops("1"), minOut: (BigInt(greedy.amountOut) * 2n).toString() }),
    );
    const unchanged = await balances();
    if (unchanged.XLM !== after.XLM || unchanged.USDC !== after.USDC) throw new Error("a refused swap moved funds");

    step("swap the USDC back to XLM");
    const back = await client.swapQuote("USDC", "XLM", gotUsdc.toString());
    await own({ type: "swap", account: vault, tokenIn: "USDC", tokenOut: "XLM", amountIn: gotUsdc.toString(), minOut: ((BigInt(back.amountOut) * 99n) / 100n).toString() });
    const end = await balances();
    if (end.USDC !== before.USDC) throw new Error("USDC did not go back");
    console.log(`back to ${fromStroops(end.XLM)} XLM (the pool keeps a 0.3% fee each way)`);

    step("liquidity: the vault adds 20 XLM to the pool and takes it out again");
    const lpBefore = await balances();
    const preview = await client.depositQuote("XLM/USDC", toStroops("20"), "0");
    await own({ type: "addLiquidity", account: vault, pair: "XLM/USDC", amountA: toStroops("20"), amountB: "0", minShares: ((BigInt(preview.shares) * 99n) / 100n).toString() });
    let mine = (await client.swapPool("XLM/USDC", vault)).account;
    if (!mine || BigInt(mine.shares) <= 0n) throw new Error("no pool shares after adding liquidity");
    console.log(`got ${mine.shares} shares, worth ${fromStroops(mine.withdraw[0])} XLM + ${fromStroops(mine.withdraw[1])} USDC`);
    await expectFailure(() =>
      own({ type: "removeLiquidity", account: vault, pair: "XLM/USDC", shares: (BigInt(mine!.shares) + 1n).toString(), minA: "0", minB: "0" }),
    );
    await own({ type: "removeLiquidity", account: vault, pair: "XLM/USDC", shares: mine.shares, minA: "0", minB: "0" });
    mine = (await client.swapPool("XLM/USDC", vault)).account;
    if (mine?.shares !== "0") throw new Error("shares left after taking everything out");
    const lpAfter = await balances();
    console.log(
      `back: ${fromStroops(BigInt(lpAfter.XLM) - BigInt(lpBefore.XLM) + BigInt(toStroops("20")))} XLM and ${fromStroops(BigInt(lpAfter.USDC) - BigInt(lpBefore.USDC))} USDC`,
    );

    step("swaps show in the activity list as two legs with the pool");
    const items = (await client.activity(vault)).items.filter((a) => a.counterparty === pool);
    if (!items.some((a) => a.kind === "out" && a.token === "XLM") || !items.some((a) => a.kind === "in" && a.token === "USDC")) {
      throw new Error("swap legs missing from activity");
    }
    console.log(`${items.length} swap leg(s) in activity`);
  }

  if (features.swap && info.pools?.["EURC/XLM"] && info.pools["EURC/USDC"]) {
    const balance = async (t: TokenSymbol) => BigInt((await client.account(vault)).balances[t] ?? "0");
    const swap = async (tokenIn: TokenSymbol, tokenOut: TokenSymbol, amountIn: bigint) => {
      const quote = await client.swapQuote(tokenIn, tokenOut, amountIn.toString());
      const [a, b] = quote.pair.split("/")[0] === tokenIn ? [0, 1] : [1, 0];
      const fair = (((amountIn * BigInt(quote.prices[a])) / BigInt(quote.prices[b])) * 997n) / 1000n;
      const before = await balance(tokenOut);
      await own({ type: "swap", account: vault, tokenIn, tokenOut, amountIn: amountIn.toString(), minOut: ((BigInt(quote.amountOut) * 99n) / 100n).toString() });
      const got = (await balance(tokenOut)) - before;
      if (got > fair || got < (fair * 99n) / 100n) throw new Error(`swap paid ${got}, market less fee is ${fair}`);
      console.log(`${fromStroops(amountIn)} ${tokenIn} -> ${fromStroops(got)} ${tokenOut} (${quote.pair} pool)`);
      return got;
    };

    step("EURC: XLM to EURC, EURC to USDC and USDC back to XLM, each at the Chainlink price");
    const eurc = await swap("XLM", "EURC", BigInt(toStroops("5")));
    const usdc = await swap("EURC", "USDC", eurc);
    await swap("USDC", "XLM", usdc);
    if ((await balance("EURC")) !== 0n) throw new Error("EURC left over");

    step("EURC: the vault adds 5 XLM to the EURC/XLM pool and takes both coins out");
    const preview = await client.depositQuote("EURC/XLM", "0", toStroops("5"));
    await own({ type: "addLiquidity", account: vault, pair: "EURC/XLM", amountA: "0", amountB: toStroops("5"), minShares: ((BigInt(preview.shares) * 99n) / 100n).toString() });
    const { shares } = await client.poolShares(vault);
    if (shares.length !== 1 || shares[0].pair !== "EURC/XLM") throw new Error("the vault's pool shares are not listed by pair");
    await own({ type: "removeLiquidity", account: vault, pair: "EURC/XLM", shares: shares[0].shares, minA: "0", minB: "0" });
    if ((await client.poolShares(vault)).shares.length !== 0) throw new Error("shares left after taking everything out");
    console.log(`took out ${fromStroops(shares[0].withdraw[0])} EURC and ${fromStroops(shares[0].withdraw[1])} XLM`);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Waits until the chain's clock has passed `readyAt` (seconds, as the relayer reports for `vault`). */
async function waitUntil(vault: string, readyAt: number) {
  const { now } = await client.security(vault);
  const seconds = Math.max(0, readyAt - now) + 8;
  console.log(`waiting ${seconds} s…`);
  await sleep(seconds * 1000);
}

async function securityFeatures(info: RelayerInfo, vault: string, owner: PqKeypair, recipient: string) {
  const own = (action: Action) => client.execute(action, vault, owner, info.networkPassphrase);
  const xlm = async (address: string) => BigInt((await client.account(address)).balances.XLM);
  const send = (amount: string) => own({ type: "transfer", token: "XLM", from: vault, to: recipient, amount: toStroops(amount) });

  step("waiting period: 30 XLM a day, larger sends wait a minute");
  await own({ type: "setGuard", account: vault, limits: [{ token: "XLM", amount: toStroops("30") }], delay: 60 });
  let sec = await client.security(vault);
  if (sec.guard?.delay !== 60 || sec.guard.limits[0]?.token !== "XLM") throw new Error("guard not set");

  step("within the limit goes at once; over it is refused");
  await send("20");
  await expectFailure(() => send("20"));
  sec = await client.security(vault);
  console.log(`used today: ${fromStroops(sec.guard!.limits[0].spent)} of ${fromStroops(sec.guard!.limits[0].amount)} XLM`);

  step("the key cannot be changed while the waiting period is on");
  await expectFailure(() => own({ type: "rotate", account: vault, newPublicKey: toBase64(keypairFromMnemonic(generateMnemonic()).publicKey) }));

  step("a larger send is scheduled; it cannot go out early, and another is cancelled");
  const before = await xlm(recipient);
  await own({ type: "scheduleTransfer", account: vault, token: "XLM", to: recipient, amount: toStroops("50") });
  await own({ type: "scheduleTransfer", account: vault, token: "XLM", to: recipient, amount: toStroops("7") });
  sec = await client.security(vault);
  const big = sec.scheduled.find((t) => t.amount === toStroops("50"));
  const small = sec.scheduled.find((t) => t.amount === toStroops("7"));
  if (!big || !small) throw new Error("scheduled sends missing");
  await expectFailure(() => client.runOpen({ fn: "execute_transfer", vault, id: big.id }));
  await own({ type: "cancelTransfer", account: vault, id: small.id });

  step("turning the waiting period off waits too");
  await own({ type: "setGuard", account: vault, limits: [], delay: 0 });
  sec = await client.security(vault);
  if (!sec.guard || !sec.guardChange || sec.guardChange.limits.length !== 0) throw new Error("turning off should wait");
  await expectFailure(() => client.runOpen({ fn: "finish_guard_change", vault }));

  step("after the wait the scheduled send pays out (no signature) and the waiting period turns off");
  await waitUntil(vault, Math.max(big.readyAt, sec.guardChange.readyAt));
  const paid = await client.runOpen({ fn: "execute_transfer", vault, id: big.id });
  if ((await xlm(recipient)) - before !== BigInt(toStroops("50"))) throw new Error("scheduled send did not pay out");
  await client.runOpen({ fn: "finish_guard_change", vault });
  sec = await client.security(vault);
  if (sec.guard || sec.guardChange || sec.scheduled.length !== 0) throw new Error("guard should be off and nothing waiting");
  console.log(`paid out in tx ${paid.hash}`);

  step("a passkey backup is stored on the vault");
  const sealed = toBase64(crypto.getRandomValues(new Uint8Array(61)));
  await own({ type: "setBackup", account: vault, data: sealed });
  if ((await client.backup(vault)).data !== sealed) throw new Error("backup not stored");

  step("recovery: a trusted person's vault approves a new key");
  const guardianKey = keypairFromMnemonic(generateMnemonic());
  const { address: guardian } = await client.deploy(guardianKey.publicKey);
  await own({ type: "setGuardians", account: vault, guardians: [guardian], threshold: 1, delay: 60 });
  const newKey = keypairFromMnemonic(generateMnemonic());
  const newHash = toHex(keyHash(newKey.publicKey));
  const approve = () =>
    client.execute({ type: "approveRecovery", account: guardian, vault, keyHash: newHash }, guardian, guardianKey, info.networkPassphrase);
  await approve();
  sec = await client.security(vault);
  if (sec.recovery?.keyHash !== newHash) throw new Error("recovery did not start");
  const finish = () => client.runOpen({ fn: "finish_recovery", vault, newPublicKey: toBase64(newKey.publicKey) });
  await expectFailure(finish);

  step("the owner can stop a recovery; approved again, it finishes after the wait");
  await own({ type: "cancelRecovery", account: vault });
  if ((await client.security(vault)).recovery) throw new Error("recovery not stopped");
  await approve();
  sec = await client.security(vault);
  await waitUntil(vault, sec.recovery!.readyAt);
  await finish();
  if ((await client.lookup(newKey.publicKey)).address !== vault) throw new Error("new key does not find the vault");
  if ((await client.lookup(owner.publicKey)).address !== null) throw new Error("old key still finds the vault");
  if ((await client.backup(vault)).data !== null) throw new Error("old backup kept");
  await expectFailure(() => send("1"));

  step("the recovered vault sends with the new key");
  const last = await client.execute(
    { type: "transfer", token: "XLM", from: vault, to: recipient, amount: toStroops("1") },
    vault,
    newKey,
    info.networkPassphrase,
  );
  console.log(`tx ${last.hash}`);
  await stolenKey(info, vault, newKey, recipient, { address: guardian, key: guardianKey });

  const kinds = (await client.activity(vault)).items.map((a) => a.kind);
  if (!kinds.includes("recovered") || !kinds.includes("security")) throw new Error("security activity missing");
}

/** Someone else has the owner key: two guardians still get the vault out of their hands. */
async function stolenKey(info: RelayerInfo, vault: string, stolen: PqKeypair, thief: string, first: { address: string; key: PqKeypair }) {
  const thiefSigns = (action: Action) => client.execute(action, vault, stolen, info.networkPassphrase);

  step("changing the trusted people waits, then applies");
  const secondKey = keypairFromMnemonic(generateMnemonic());
  const { address: second } = await client.deploy(secondKey.publicKey);
  const guardians = [first, { address: second, key: secondKey }];
  await thiefSigns({ type: "setGuardians", account: vault, guardians: guardians.map((g) => g.address), threshold: 2, delay: 60 });
  let sec = await client.security(vault);
  if (sec.guardians?.threshold !== 1 || !sec.guardiansChange) throw new Error("the change should wait");
  await expectFailure(() => client.runOpen({ fn: "finish_guardians_change", vault }));
  await waitUntil(vault, sec.guardiansChange.readyAt);
  await client.runOpen({ fn: "finish_guardians_change", vault });
  sec = await client.security(vault);
  if (sec.guardians?.threshold !== 2 || sec.guardiansChange) throw new Error("the change should apply");

  step("a thief with the key asks to drop the trusted people; both approve a new key and the vault locks");
  await thiefSigns({ type: "setGuardians", account: vault, guardians: [], threshold: 0, delay: 0 });
  const safeKey = keypairFromMnemonic(generateMnemonic());
  const hash = toHex(keyHash(safeKey.publicKey));
  const guardianSigns = (g: (typeof guardians)[number], action: Action) => client.execute(action, g.address, g.key, info.networkPassphrase);
  const approve = (g: (typeof guardians)[number]) => guardianSigns(g, { type: "approveRecovery", account: g.address, vault, keyHash: hash });
  await approve(guardians[0]);
  await expectFailure(() => thiefSigns({ type: "cancelRecovery", account: vault }));
  await approve(guardians[1]);
  sec = await client.security(vault);
  if (!sec.locked || sec.recovery?.keyHash !== hash) throw new Error("the vault should be locked");
  await expectFailure(() => thiefSigns({ type: "transfer", token: "XLM", from: vault, to: thief, amount: toStroops("1") }));
  await expectFailure(() => thiefSigns({ type: "cancelRecovery", account: vault }));
  await expectFailure(() => client.runOpen({ fn: "finish_guardians_change", vault }));

  step("a trusted person takes the approval back and the vault unlocks; approved again, it finishes");
  await guardianSigns(guardians[1], { type: "withdrawApproval", account: second, vault });
  sec = await client.security(vault);
  if (sec.locked || sec.recovery) throw new Error("the vault should be unlocked");
  await approve(guardians[1]);
  sec = await client.security(vault);
  await waitUntil(vault, sec.recovery!.readyAt);
  const done = await client.runOpen({ fn: "finish_recovery", vault, newPublicKey: toBase64(safeKey.publicKey) });
  sec = await client.security(vault);
  if (sec.locked || sec.guardiansChange || sec.guardians?.guardians.length !== 2) throw new Error("the thief's change should be gone");
  if ((await client.lookup(safeKey.publicKey)).address !== vault) throw new Error("the new key does not find the vault");
  await expectFailure(() => thiefSigns({ type: "transfer", token: "XLM", from: vault, to: thief, amount: toStroops("1") }));
  await client.execute({ type: "transfer", token: "XLM", from: vault, to: thief, amount: toStroops("1") }, vault, safeKey, info.networkPassphrase);
  console.log(`recovered from a stolen key in tx ${done.hash}`);
}

async function expectFailure(fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (e) {
    console.log(`rejected as expected: ${(e as Error).message.slice(0, 120)}`);
    return;
  }
  throw new Error("expected the action to be rejected");
}

main().catch((e) => {
  console.error(`\n❌ ${e instanceof Error ? e.stack : e}`);
  process.exit(1);
});
