#!/usr/bin/env node
// One command for a local Kikko on Stellar testnet: `npm run demo`.
// Uses the contracts already deployed (deployments/testnet.json), so nothing is
// compiled or deployed. On the first run it creates a fee-paying key in
// relayer/.env (testnet only; friendbot funds it), then starts the relayer on
// :8787, the wallet on :5173 and the example app on :5180 (the next free port
// if one is taken), pointed at each other, and says when they can be used.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { fileURLToPath } from "node:url";

function quit(why) {
  console.error(`[demo] ${why}`);
  process.exit(1);
}

const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 9)) {
  quit(`Kikko needs Node.js 22.9 or newer; this is ${process.version}. Get it from https://nodejs.org`);
}

const dir = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));
if (!existsSync(dir("node_modules/@stellar/stellar-sdk"))) quit("The packages are not installed yet. Run `npm install` first.");
const { Keypair } = await import("@stellar/stellar-sdk");

const envFile = dir("relayer/.env");
const setting = (name) => new RegExp(`^${name}=\\S+`, "m");
function addSetting(name, value) {
  const text = existsSync(envFile) ? readFileSync(envFile, "utf8") : "";
  const rest = text.split(/\r?\n/).filter((l) => l && !l.startsWith(`${name}=`));
  writeFileSync(envFile, [`${name}=${value}`, ...rest].join("\n") + "\n");
}
const existing = existsSync(envFile) ? readFileSync(envFile, "utf8") : "";
const firstRun = !setting("RELAYER_SECRET").test(existing);
if (!setting("CLAUDE_TOKEN_SECRET").test(existing)) addSetting("CLAUDE_TOKEN_SECRET", randomBytes(32).toString("base64url"));
if (firstRun) {
  const kp = Keypair.random();
  addSetting("RELAYER_SECRET", kp.secret());
  console.log(`[demo] created a testnet fee payer ${kp.publicKey()} (key saved to relayer/.env, which git ignores)`);
}

/** Does something already answer on this port, over IPv4 or IPv6? */
const taken = (port) =>
  Promise.all(
    ["127.0.0.1", "::1"].map(
      (host) =>
        new Promise((done) => {
          const s = connect({ port, host });
          const end = (answer) => {
            s.destroy();
            done(answer);
          };
          s.once("connect", () => end(true));
          s.once("error", () => end(false));
          s.setTimeout(1000, () => end(false));
        }),
    ),
  ).then((r) => r.includes(true));

async function freePort(wanted, what) {
  for (let port = wanted; port < wanted + 20; port++) {
    if (await taken(port)) continue;
    if (port !== wanted) console.log(`[demo] port ${wanted} is in use, so the ${what} runs on ${port}`);
    return port;
  }
  quit(`No free port for the ${what} between ${wanted} and ${wanted + 19}. Close what uses them and try again.`);
}
// Vite runs once per project folder, so a second demo next to a running one would only fail with a riddle.
const page = await fetch("http://localhost:5173/", { signal: AbortSignal.timeout(3000) }).then((r) => r.text(), () => "");
if (page.includes("<title>Kikko")) quit("Kikko already runs: open http://localhost:5173, or stop it first to start it again.");
const relayerUrl = `http://localhost:${await freePort(8787, "relayer")}`;
const walletUrl = `http://localhost:${await freePort(5173, "wallet")}`;
const dappUrl = `http://localhost:${await freePort(5180, "example app")}/dapp/`;

const children = [];
let stopping = false;
function stopAll(code) {
  if (stopping) return;
  stopping = true;
  for (const c of children) if (c.exitCode === null) c.kill();
  setTimeout(() => process.exit(code), 300);
}
process.on("SIGINT", () => stopAll(0));
process.on("SIGTERM", () => stopAll(0));

// Started with node itself, not through npm, so stopping the demo stops them on every system.
function start(name, cwd, args, env) {
  const child = spawn(process.execPath, args, { cwd: dir(cwd), env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  const tag = `[${name}] `;
  for (const stream of [child.stdout, child.stderr]) {
    let buf = "";
    stream.on("data", (d) => {
      buf += d;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) process.stdout.write(tag + line + "\n");
    });
  }
  child.on("exit", (code) => {
    if (!stopping) console.log(`${tag}stopped (${code ?? "signal"})`);
    stopAll(code ?? 0);
  });
  children.push(child);
}

const vite = createRequire(dir("app/package.json")).resolve("vite/package.json").replace(/package\.json$/, "bin/vite.js");
start("relayer", "relayer", ["--env-file-if-exists=.env", "--import", "tsx", "src/server.ts"], {
  PORT: new URL(relayerUrl).port,
  KIKKO_APP_URL: walletUrl,
});
const serve = (url) => [vite, "--port", new URL(url).port, "--strictPort", "--logLevel", "warn"];
start("wallet", "app", serve(walletUrl), { VITE_RELAYER_URL: relayerUrl, VITE_DEMO_APP_URL: dappUrl });
start("example", "examples/dapp", serve(dappUrl), { VITE_WALLET_URL: walletUrl });

console.log(`[demo] starting…${firstRun ? " The first start funds the fee payers and takes up to a minute." : ""}`);
const answers = (url) => fetch(url, { signal: AbortSignal.timeout(5000) }).then((r) => r.ok, () => false);
const slow = setTimeout(
  () => console.log("[demo] still starting: Stellar's testnet (soroban-testnet.stellar.org, friendbot.stellar.org) is slow or out of reach"),
  90_000,
);
while (!stopping && !((await answers(`${relayerUrl}/api/info`)) && (await answers(walletUrl)) && (await answers(dappUrl)))) await new Promise((r) => setTimeout(r, 500));
clearTimeout(slow);
if (!stopping) console.log(`\n[demo] Kikko is ready: open ${walletUrl}\n[demo] example app: ${dappUrl}\n[demo] relayer: ${relayerUrl}  ·  Ctrl+C stops all\n`);
