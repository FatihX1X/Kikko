#!/usr/bin/env node
// Kikko MCP server: lets Claude (Desktop, Code or any MCP client) use a Kikko
// vault through an agent key, over stdio.
//
// Settings (environment, or mcp/.env with `npm run mcp`):
//   KIKKO_AGENT_KEY       the agent key text from the Kikko app (kikko-agent-1:...)
//   KIKKO_AGENT_KEY_FILE  or a file that holds it
//   KIKKO_RELAYER_URL     default https://kikko-relayer.vercel.app
//   KIKKO_APP_URL         default https://kikko-xi.vercel.app (for payment links)
//   KIKKO_CONTACTS_FILE   optional JSON {"Mom": "G…"} so Claude can pay by name
//
// Claude Code:
//   claude mcp add kikko --scope user --env KIKKO_AGENT_KEY=kikko-agent-1:… -- node /path/to/Kikko/mcp/kikko-mcp.mjs
// Claude Desktop (claude_desktop_config.json):
//   { "mcpServers": { "kikko": { "command": "node", "args": ["/path/to/Kikko/mcp/kikko-mcp.mjs"],
//       "env": { "KIKKO_AGENT_KEY": "kikko-agent-1:…" } } } }
// The Kikko app (Use with Claude) writes both for you.
// The key can only spend within the limits set in the Kikko app; the vault
// contract refuses anything else.
import { readFileSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { decodeAgentKey, RelayerClient } from "@kikko/sdk";
import { createServer } from "./server.js";

function fatal(msg: string): never {
  // stdout carries the protocol; anything for people goes to stderr.
  process.stderr.write(`kikko-mcp: ${msg}\n`);
  process.exit(1);
}

const keyText = process.env.KIKKO_AGENT_KEY_FILE
  ? readFileSync(process.env.KIKKO_AGENT_KEY_FILE, "utf8")
  : process.env.KIKKO_AGENT_KEY;
if (!keyText?.trim()) fatal("set KIKKO_AGENT_KEY (or KIKKO_AGENT_KEY_FILE) to an agent key from the Kikko app (Settings > Agent keys)");

let key;
try {
  key = decodeAgentKey(keyText);
} catch (e) {
  fatal(`${e instanceof Error ? e.message : String(e)}. Copy the key again from the Kikko app.`);
}

let contacts: Record<string, string> = {};
if (process.env.KIKKO_CONTACTS_FILE) {
  try {
    const raw = JSON.parse(readFileSync(process.env.KIKKO_CONTACTS_FILE, "utf8")) as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      contacts = Object.fromEntries(Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === "string"));
    }
  } catch (e) {
    fatal(`cannot read KIKKO_CONTACTS_FILE: ${e instanceof Error ? e.message : String(e)}`);
  }
}

const server = createServer({
  api: new RelayerClient(process.env.KIKKO_RELAYER_URL || "https://kikko-relayer.vercel.app"),
  key,
  appUrl: process.env.KIKKO_APP_URL || "https://kikko-xi.vercel.app",
  contacts,
});
await server.connect(new StdioServerTransport());
process.stderr.write(`kikko-mcp: ready for vault ${key.vault}\n`);
