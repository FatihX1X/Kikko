// Builds the last code for vaults of an earlier deployment into its own
// folder, so it can never be mistaken for the current vault code.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const contracts = fileURLToPath(new URL("../contracts", import.meta.url));
const r = spawnSync("stellar", ["contract", "build", "--optimize=false", "--package", "pq-account", "--features", "moving"], {
  cwd: contracts,
  stdio: "inherit",
  env: { ...process.env, CARGO_TARGET_DIR: fileURLToPath(new URL("../contracts/target/moving", import.meta.url)) },
});
process.exit(r.status ?? 1);
