import { describe, expect, it } from "vitest";
import { claudeCodeCommand, claudeDesktopConfig } from "./Claude";

const KEY = "kikko-agent-1:CABC:00ff";

describe("Claude setup", () => {
  it("writes a Claude Code command that starts the launcher in the chosen folder", () => {
    const cmd = claudeCodeCommand(KEY, "/home/me/Kikko/");
    expect(cmd).toContain(`--env KIKKO_AGENT_KEY=${KEY}`);
    expect(cmd.endsWith("-- node /home/me/Kikko/mcp/kikko-mcp.mjs")).toBe(true);
  });

  it("quotes a Windows folder with spaces", () => {
    const cmd = claudeCodeCommand(KEY, "C:\\Users\\My Name\\Kikko");
    expect(cmd).toContain('node "C:\\Users\\My Name\\Kikko\\mcp\\kikko-mcp.mjs"');
  });

  it("writes Claude Desktop config as valid JSON with the key in env", () => {
    const cfg = JSON.parse(claudeDesktopConfig(KEY, "C:\\Users\\me\\Kikko"));
    expect(cfg.mcpServers.kikko.command).toBe("node");
    expect(cfg.mcpServers.kikko.args).toEqual(["C:\\Users\\me\\Kikko\\mcp\\kikko-mcp.mjs"]);
    expect(cfg.mcpServers.kikko.env.KIKKO_AGENT_KEY).toBe(KEY);
  });
});
