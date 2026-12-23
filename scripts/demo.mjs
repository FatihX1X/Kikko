#!/usr/bin/env node
// One command for a local Kikko on Stellar testnet: `npm run demo`.
// Uses the contracts already deployed (deployments/testnet.json), so nothing is
// compiled or deployed. On the first run it creates a fee-paying key in
// relayer/.env (testnet only; friendbot funds it), then starts the relayer on
// :8787 and the wallet on :5173, pointed at each other.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";

const root = fileURLToPath(new URL("..", import.meta.url));
const envFile = fileURLToPath(new URL("../relayer/.env", import.meta.url));

const existing = existsSync(envFile) ? readFileSync(envFile, "utf8") : "";
if (!/^RELAYER_SECRET=\S+/m.test(existing)) {
  const kp = Keypair.random();
  const rest = existing.split(/\r?\n/).filter((l) => l && !l.startsWith("RELAYER_SECRET="));
  writeFileSync(envFile, [`RELAYER_SECRET=${kp.secret()}`, ...rest].join("\n") + "\n");
  console.log(`[demo] created a testnet fee payer ${kp.publicKey()} (key saved to relayer/.env, which git ignores)`);
}

if (!/^CLAUDE_TOKEN_SECRET=\S+/m.test(readFileSync(envFile, "utf8"))) {
  const rest = readFileSync(envFile, "utf8").split(/\r?\n/).filter((l) => l && !l.startsWith("CLAUDE_TOKEN_SECRET="));
  writeFileSync(envFile, [...rest, `CLAUDE_TOKEN_SECRET=${randomBytes(32).toString("base64url")}`].join("\n") + "\n");
}

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const children = [];

function start(name, args, env = {}) {
  const child = spawn(npm, args, {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
    shell: process.platform === "win32",
  });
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
    console.log(`${tag}stopped (${code ?? "signal"})`);
    stopAll(code ?? 0);
  });
  children.push(child);
}

let stopping = false;
function stopAll(code) {
  if (stopping) return;
  stopping = true;
  for (const c of children) if (c.exitCode === null) c.kill();
  setTimeout(() => process.exit(code), 300);
}
process.on("SIGINT", () => stopAll(0));
process.on("SIGTERM", () => stopAll(0));

start("relayer", ["run", "-s", "relayer"]);
start("wallet", ["run", "-s", "app", "--", "--strictPort"], { VITE_RELAYER_URL: "http://localhost:8787" });
console.log("[demo] wallet: http://localhost:5173  ·  relayer: http://localhost:8787  ·  Ctrl+C stops both");
