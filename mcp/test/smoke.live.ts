// Live check: starts the real MCP server over stdio and calls it like Claude would.
// Usage: node --env-file=examples/agent/.env --import tsx mcp/test/smoke.live.ts [payTo]
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL("../kikko-mcp.mjs", import.meta.url))],
  env: {
    ...(process.env as Record<string, string>),
    KIKKO_RELAYER_URL: process.env.KIKKO_RELAYER_URL || "http://localhost:8787",
  },
  stderr: "inherit",
});
const client = new Client({ name: "smoke", version: "1" });
await client.connect(transport);
const show = async (name: string, args: Record<string, unknown> = {}) => {
  const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
  console.log(`--- ${name}${r.isError ? " (error)" : ""}\n${r.content.map((c) => c.text).join("\n")}`);
  return r;
};
console.log("tools:", (await client.listTools()).tools.map((t) => t.name).join(", "));
// The rest means little when the key's vault cannot be read, so say so instead of passing.
if ((await show("kikko_overview")).isError) process.exitCode = 1;
await show("kikko_swap_price", { tokenIn: "XLM", tokenOut: "EURC", amount: "10" });
await show("kikko_plans");
await show("kikko_payment_link", { token: "USDC", amount: "3", note: "test" });
const payTo = process.argv[2];
if (payTo) {
  await show("kikko_send", { to: payTo, amount: "0.1", token: "XLM" });
  await show("kikko_send", { to: payTo, amount: "999999", token: "XLM" });
}
await show("kikko_recent_activity", { limit: 3 });
await client.close();
