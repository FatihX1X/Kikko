// Kikko agent example: a program that pays for services on its own with a
// Kikko agent key.
//
// The agent key is an ML-DSA-65 (post-quantum) key that the vault owner gave
// limited spending rights: a cap per token per period, an end date and,
// optionally, a list of allowed recipients. The agent has no Stellar account
// and holds no XLM: it only signs, and the Kikko relayer pays the network fees.
// The vault contract checks every payment against the limits, so even a
// hacked agent cannot spend more, pay someone else or take over the vault.
//
// Usage:
//   npm run relayer                      (in another terminal)
//   npm run agent:setup                  (once: demo vault + agent key, testnet)
//   npm run agent                        (pays for the default task list)
//   npm run agent -- --help
//
// Settings come from the environment (examples/agent/.env is loaded):
//   KIKKO_AGENT_KEY    the agent key text from the Kikko app (kikko-agent-1:...)
//   KIKKO_RELAYER_URL  defaults to http://localhost:8787
//   KIKKO_PAY_TO       who to pay when a task names nobody (optional)
import { readFileSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk";
import {
  decodeAgentKey,
  generateAgentSeed,
  keypairFromSeed,
  RelayerClient,
  toBase64,
  type Action,
  type AgentInfo,
  type AgentKey,
  type RelayerInfo,
  type TokenSymbol,
} from "@kikko/sdk";
import {
  allowances,
  bar,
  DEFAULT_TASKS,
  decide,
  duration,
  LEDGER_SECONDS,
  money,
  overspendAmount,
  parseArgs,
  parseTasks,
  periodText,
  plan,
  type Allowance,
  type Task,
} from "./brain.js";

const HELP = `Kikko agent example: pays for services with a limited, post-quantum agent key.

Options:
  --tasks <file>     JSON list of tasks: [{ "service": "...", "price": "4", "token": "XLM", "to": "G..." }]
  --to <address>     who to pay when a task names nobody (default: KIKKO_PAY_TO, the vault's
                     first allowed recipient, or a new testnet merchant account)
  --key-file <file>  read the agent key from a file instead of KIKKO_AGENT_KEY
  --delay <seconds>  pause between steps (default 1.5)
  --dry-run          show the plan without paying
  --no-guardrails    skip the attempts the vault must refuse
  -h, --help         show this help

Get an agent key from the Kikko app (Settings > Agent keys), or run
"npm run agent:setup" for a demo vault on testnet.`;

const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const style = (code: number) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const bold = style(1);
const dim = style(2);
const red = style(31);
const green = style(32);
const yellow = style(33);
const cyan = style(36);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const short = (a: string) => (a.length > 16 ? `${a.slice(0, 6)}…${a.slice(-6)}` : a);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

class Stop extends Error {}

function loadKey(keyFile?: string): AgentKey {
  const text = keyFile ? readFileSync(keyFile, "utf8") : process.env.KIKKO_AGENT_KEY;
  if (!text?.trim()) {
    throw new Stop(
      'No agent key. Set KIKKO_AGENT_KEY (or use --key-file). Run "npm run agent:setup" for a demo key on testnet.',
    );
  }
  try {
    return decodeAgentKey(text);
  } catch (e) {
    throw new Stop(`${message(e)}. Copy the key again from the Kikko app.`);
  }
}

async function main() {
  let args: ReturnType<typeof parseArgs>;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    throw new Stop(message(e));
  }
  if (args.help) {
    console.log(HELP);
    return;
  }
  let tasks: Task[] = DEFAULT_TASKS;
  if (args.tasksFile) {
    try {
      tasks = parseTasks(JSON.parse(readFileSync(args.tasksFile, "utf8")));
    } catch (e) {
      throw new Stop(`Cannot use the task file ${args.tasksFile}: ${message(e)}`);
    }
  }
  const key = loadKey(args.keyFile);
  const relayerUrl = process.env.KIKKO_RELAYER_URL || "http://localhost:8787";
  const client = new RelayerClient(relayerUrl);
  const pause = () => sleep(args.delaySeconds * 1000);

  let info: RelayerInfo;
  try {
    info = await client.info();
  } catch (e) {
    throw new Stop(`Cannot reach the Kikko relayer at ${relayerUrl} (${message(e)}). Start it with "npm run relayer".`);
  }
  if (!info.features?.agents) throw new Stop("This Kikko deployment does not support agent keys.");

  const me = async (): Promise<{ agent: AgentInfo; latestLedger: number }> => {
    const res = await client.agents(key.vault);
    const agent = res.agents.find((a) => a.id === key.id);
    if (!agent) throw new Stop("The vault does not know this agent key. It may have been removed by the owner.");
    return { agent, latestLedger: res.latestLedger };
  };

  console.log(bold("\nKikko agent · spending with a post-quantum key\n"));
  console.log(`  Vault       ${key.vault}`);
  console.log(`  Agent key   ML-DSA-65 (FIPS 204), id ${key.id.slice(0, 16)}`);
  console.log(dim("              no Ed25519 key, no Stellar account, no XLM for fees"));

  let { agent, latestLedger } = await me();
  if (agent.expired) throw new Stop("This agent key has expired. Ask the vault owner for a new one.");
  console.log(bold("\nRules set by the vault owner (enforced by the vault contract)"));
  printAllowances(allowances(agent), agent.periodLedgers);
  console.log(
    `  Recipients  ${agent.recipients.length ? agent.recipients.map(short).join(", ") : "anyone"}`,
  );
  console.log(`  Valid for   ${duration((agent.expiresLedger - latestLedger) * LEDGER_SECONDS)} more`);

  const balances = (await client.account(key.vault)).balances;
  const merchant = await pickMerchant(args.to, agent, info, args.dryRun);

  console.log(bold(`\nShopping list: ${tasks.length} tasks\n`));
  if (args.dryRun) {
    plan(tasks, allowances(agent), agent.recipients, merchant).forEach((d, i) => {
      const head = `  ${i + 1}. ${d.task.service} · ${d.task.price} ${d.task.token}`;
      console.log(d.kind === "pay" ? `${head}  ${green("would pay")}` : `${head}  ${yellow(`skip: ${d.reason}`)}`);
    });
    console.log(dim("\nDry run: nothing was paid."));
    return;
  }

  let paid = 0;
  const spentNow = new Map<TokenSymbol, bigint>();
  for (const [i, task] of tasks.entries()) {
    console.log(`${bold(`  ${i + 1}/${tasks.length}`)}  ${task.service} · ${cyan(`${task.price} ${task.token}`)}`);
    const d = decide(task, allowances(agent), agent.recipients, merchant);
    if (d.kind === "skip") {
      console.log(yellow(`        skipped: ${d.reason}`));
      await pause();
      continue;
    }
    if (BigInt(balances[task.token]) < d.amount) {
      console.log(yellow(`        skipped: the vault holds only ${money(balances[task.token], task.token)}`));
      continue;
    }
    console.log(dim(`        signing with the agent's ML-DSA-65 key, relayer pays the fee…`));
    try {
      const res = await client.executeAsAgent(
        { type: "transfer", token: task.token, from: key.vault, to: d.to, amount: d.amount.toString() },
        key.vault,
        key.keypair,
        info.networkPassphrase,
      );
      paid++;
      balances[task.token] = (BigInt(balances[task.token]) - d.amount).toString();
      spentNow.set(task.token, (spentNow.get(task.token) ?? 0n) + d.amount);
      const state = res.pending ? yellow("sent, waiting for confirmation") : green("paid");
      console.log(`        ${state} ${money(d.amount, task.token)} to ${short(d.to)}  ${dim(`${info.explorer}/tx/${res.hash}`)}`);
    } catch (e) {
      console.log(red(`        refused: ${message(e)}`));
    }
    ({ agent } = await me());
    const a = allowances(agent).find((x) => x.token === task.token);
    if (a) console.log(dim(`        ${bar(a.spent, a.limit)} ${money(a.spent, a.token)} of ${money(a.limit, a.token)} spent`));
    await pause();
  }

  let guardrailsHeld = true;
  if (args.guardrails) {
    console.log(bold("\nWhat if the agent is hacked? The vault itself says no.\n"));
    const attempt = async (title: string, action: Action) => {
      console.log(`  ${title}`);
      try {
        await client.executeAsAgent(action, key.vault, key.keypair, info.networkPassphrase);
        guardrailsHeld = false;
        console.log(red("        NOT refused. This should never happen."));
      } catch (e) {
        console.log(green(`        refused by the vault: ${message(e)}`));
      }
      await pause();
    };

    ({ agent } = await me());
    const fresh = (await client.account(key.vault)).balances;
    for (const a of allowances(agent)) {
      const amount = overspendAmount(a.remaining, BigInt(fresh[a.token]));
      if (amount === null) continue;
      await attempt(`Spend ${money(amount, a.token)} with only ${money(a.remaining, a.token)} left`, {
        type: "transfer",
        token: a.token,
        from: key.vault,
        to: merchant,
        amount: amount.toString(),
      });
      break;
    }
    if (agent.recipients.length > 0 && !agent.recipients.includes(info.relayer)) {
      const token = allowances(agent)[0]?.token ?? "XLM";
      await attempt(`Pay 1 ${token} to an address the owner did not allow`, {
        type: "transfer",
        token,
        from: key.vault,
        to: info.relayer,
        amount: "10000000",
      });
    }
    const attacker = keypairFromSeed(generateAgentSeed());
    await attempt("Take over the vault by replacing the owner's key", {
      type: "rotate",
      account: key.vault,
      newPublicKey: toBase64(attacker.publicKey),
    });
  }

  ({ agent } = await me());
  console.log(bold("\nDone"));
  console.log(`  Paid for ${paid} of ${tasks.length} tasks.`);
  for (const [token, amount] of spentNow) console.log(`  Spent this run: ${money(amount, token)}`);
  printAllowances(allowances(agent), agent.periodLedgers);
  console.log(dim("  Every payment was signed with ML-DSA-65; the Kikko relayer paid all network fees."));
  console.log(dim(`  Vault on the explorer: ${info.explorer}/contract/${key.vault}\n`));
  if (!guardrailsHeld) process.exitCode = 1;
}

function printAllowances(list: Allowance[], periodLedgers: number) {
  for (const a of list) {
    console.log(
      `  ${a.token.padEnd(10)}  ${money(a.limit, a.token)} ${periodText(periodLedgers)} · ` +
        `spent ${money(a.spent, a.token)} · left ${money(a.remaining, a.token)}  ${dim(bar(a.spent, a.limit))}`,
    );
  }
}

/** Who to pay when a task names nobody. */
async function pickMerchant(
  flag: string | undefined,
  agent: AgentInfo,
  info: RelayerInfo,
  dryRun: boolean,
): Promise<string> {
  const chosen = flag ?? process.env.KIKKO_PAY_TO;
  if (chosen) return chosen;
  if (agent.recipients.length > 0) return agent.recipients[0];
  if (dryRun) return "a new testnet merchant";
  if (info.network !== "testnet") throw new Stop("Say who to pay with --to or KIKKO_PAY_TO.");
  const merchant = Keypair.random().publicKey();
  const res = await fetch(`https://friendbot.stellar.org/?addr=${merchant}`);
  if (!res.ok) throw new Stop(`Could not open a test merchant account (friendbot ${res.status}). Use --to instead.`);
  console.log(`  Merchant    ${merchant} ${dim("(new testnet account)")}`);
  return merchant;
}

main().catch((e) => {
  console.error(red(`\n${e instanceof Stop ? e.message : e instanceof Error ? (e.stack ?? e.message) : e}`));
  process.exit(1);
});
