#!/usr/bin/env node
// Starts the Kikko MCP server from any folder:
//   node /path/to/Kikko/mcp/kikko-mcp.mjs
// Claude Code and Claude Desktop start it like this; see mcp/src/main.ts for
// the settings it reads (KIKKO_AGENT_KEY above all).
import { register } from "tsx/esm/api";

register();
await import("./src/main.ts");
