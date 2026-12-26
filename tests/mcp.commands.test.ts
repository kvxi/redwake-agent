import { expect, test } from "bun:test";
import { runMcpCommand } from "../source/mcp/commands.ts";
import { McpManager } from "../source/mcp/manager.ts";
import { configSchema } from "../source/mcp/config.ts";

test("commands inspect, reconnect spaced names, disconnect, and validate reload", async () => {
  const manager = new McpManager(() => ({
    connect: async () => {}, listTools: async () => ({ tools: [{ name: "read", inputSchema: { type: "object" } }] }),
    callTool: async () => ({ content: [] }), close: async () => {},
  }));
  const config = configSchema.parse({ mcpServers: { "My Studio": { command: "fake", toolPolicy: "server" } } });
  const output: string[] = [];
  const emit = (s: string) => { output.push(s); };
  await manager.start(config, emit);
  await runMcpCommand("/mcp", manager, emit);
  expect(output.at(-1)).toContain("My Studio: connected");
  await runMcpCommand("/mcp tools My Studio", manager, emit);
  expect(output.at(-1)).toBe("exposed  read");
  await runMcpCommand("/mcp disconnect My Studio", manager, emit);
  expect(manager.tools()).toHaveLength(0);
  await runMcpCommand("/mcp reconnect My Studio", manager, emit);
  expect(manager.tools()).toHaveLength(1);
  await expect(runMcpCommand("/mcp reconnect missing", manager, emit)).rejects.toThrow("Unknown");
  await runMcpCommand("/mcp tools", manager, emit);
  expect(output.at(-1)).toContain("/mcp help");
  await expect(runMcpCommand("/mcp reload", manager, emit, undefined, () => { throw new Error("invalid config"); })).rejects.toThrow();
  expect(manager.tools()).toHaveLength(1);
  await runMcpCommand("/mcp reload", manager, emit, undefined, () => ({ mcpServers: {} }));
  expect(manager.status()).toEqual([]);
  await manager.close();
});


test("Roblox requires an explicit connect command each session", async () => {
  let launches = 0;
  const manager = new McpManager(() => {
    launches++;
    return {
      connect: async () => {}, listTools: async () => ({ tools: [{ name: "read", inputSchema: { type: "object" } }] }),
      callTool: async () => ({ content: [] }), close: async () => {},
    };
  });
  const config = configSchema.parse({ mcpServers: {
    "My Studio": { command: "fake", preset: "roblox", toolPolicy: "server" },
    Disabled: { command: "fake", preset: "roblox", enabled: false },
  } });
  const output: string[] = [];
  const emit = (s: string) => { output.push(s); };
  try {
    await manager.start(config, emit);
    for (const command of ["/mcp status", "/mcp tools My Studio", "/mcp help", "/mcp reload", "/mcp connect"]) {
      await runMcpCommand(command, manager, emit, undefined, () => config);
    }
    expect(launches).toBe(0);
    expect(manager.tools()).toHaveLength(0);
    await runMcpCommand("/mcp connect My Studio", manager, emit);
    expect(launches).toBe(1);
    expect(manager.tools()).toHaveLength(1);
    await runMcpCommand("/mcp disconnect My Studio", manager, emit);
    await runMcpCommand("/mcp reload", manager, emit, undefined, () => config);
    expect(launches).toBe(1);
    expect(manager.tools()).toHaveLength(0);
    await runMcpCommand("/mcp reconnect My Studio", manager, emit);
    expect(launches).toBe(2);
    await runMcpCommand("/mcp connect Disabled", manager, emit);
    expect(launches).toBe(2);
    await expect(runMcpCommand("/mcp connect missing", manager, emit)).rejects.toThrow("Unknown");
    await manager.close();
    await manager.start(config, emit);
    expect(launches).toBe(2);
    expect(manager.tools()).toHaveLength(0);
  } finally { await manager.close(); }
});
