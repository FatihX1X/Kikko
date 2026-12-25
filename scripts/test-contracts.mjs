// The contract tests. They run as ordinary programs, so Rust is all they need:
// no wasm target, no Stellar CLI. With --if-rust (what `npm test` uses) they
// are skipped, and that is said, on a computer without Rust.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../contracts", import.meta.url));
const run = (...args) => spawnSync("cargo", args, { cwd, stdio: "inherit" }).status ?? 1;

if (spawnSync("cargo", ["--version"], { cwd }).status !== 0) {
  console.log("\nRust is not installed, so the contract tests did not run. Install it from https://rustup.rs, then: npm run test:contracts\n");
  process.exit(process.argv.includes("--if-rust") ? 0 : 1);
}
// The second run also tests the build that lets vaults of an earlier deployment move out.
process.exit(run("test") || run("test", "-p", "pq-account", "--features", "moving", "--target-dir", "target/moving"));
