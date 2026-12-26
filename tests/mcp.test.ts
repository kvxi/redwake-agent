import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configSchema, loadMcpConfig, allowedTools, type McpConfig } from "../source/mcp/config.ts";
import { McpManager, createConnection, type McpConnection } from "../source/mcp/manager.ts";
import { adaptTool, normalizeResult, toolName } from "../source/mcp/tools.ts";
import { ToolRegistry } from "../source/tools/registry.ts";
import { createToolContext } from "../source/tools/context.ts";

const tool = { name: "script_read", description: "Read", inputSchema: {
  type: "object" as const, properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false,
} };
const config = () => configSchema.parse({ mcpServers: { Roblox: { command: "unused", preset: "roblox" } } });

async function startConnected(manager: McpManager, settings: McpConfig, notice: (text: string) => void) {
  await manager.start(settings, notice);
  await manager.reconnect("Roblox", notice);
  return manager.tools();
}

test("private config is optional, validated, and never leaks values in errors", () => {
  const dir = mkdtempSync(join(tmpdir(), "rwa-mcp-"));
  const path = join(dir, "mcp.json");
  try {
    expect(loadMcpConfig(path)).toEqual({ mcpServers: {} });
    writeFileSync(path, JSON.stringify(config()));
    expect(allowedTools(loadMcpConfig(path).mcpServers.Roblox!)).toContain("script_read");
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    writeFileSync(path, '{"secret":"do-not-log"}');
    expect(() => loadMcpConfig(path)).toThrow("Cannot load private MCP configuration");
    expect(() => configSchema.parse({ mcpServers: { x: { command: "x", timeoutMs: -1 } } })).toThrow();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("names are stable, bounded and distinguish sanitized collisions", () => {
  expect(toolName("a.b", "read")).not.toBe(toolName("a_b", "read"));
  expect(toolName("x".repeat(100), "y")).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
  expect(toolName("x", "y")).toBe(toolName("x", "y"));
});

test("registry exposes matching external schemas and validates before dispatch", async () => {
  let called = false;
  const external = adaptTool("Roblox", tool, async (input, signal) => {
    called = true;
    expect(input).toEqual({ path: "game.Test" });
    expect(signal).toBeDefined();
    return { content: [{ type: "text", text: "hello" }] };
  });
  const registry = new ToolRegistry([external]);
  expect(registry.toAnthropicTools().at(-1)?.input_schema).toEqual(tool.inputSchema);
  expect(registry.toOpenAITools().at(-1)?.parameters).toEqual(tool.inputSchema);
  await expect(Promise.resolve().then(() => registry.run(external.name, { path: 1 }, createToolContext()))).rejects.toThrow("Invalid MCP");
  expect(called).toBe(false);
  await registry.run(external.name, { path: "game.Test" }, createToolContext(), new AbortController().signal);
  expect(called).toBe(true);
  expect(() => new ToolRegistry([external, external])).toThrow("Duplicate tool");
});

test("results preserve errors and structured data, omit media, and bound text", () => {
  expect(() => normalizeResult({ isError: true, content: [{ type: "text", text: "bad" }] })).toThrow("bad");
  expect(normalizeResult({ content: [], structuredContent: { ok: true } })).toEqual({ content: [], structuredContent: { ok: true } });
  expect(JSON.stringify(normalizeResult({ content: [{ type: "image", data: "secret-base64", mimeType: "image/png" }] }))).not.toContain("secret-base64");
  expect(normalizeResult({ content: [{ type: "text", text: "x".repeat(30_000) }] })).toHaveProperty("truncated", true);
});

test("discovery paginates, enforces allowlist, forwards arguments and closes once", async () => {
  const calls: unknown[] = [];
  let closed = 0;
  const connection: McpConnection = {
    connect: async () => {},
    listTools: async (cursor) => cursor
      ? { tools: [{ ...tool, name: "execute_luau" }] }
      : { tools: [tool], nextCursor: "next" },
    callTool: async (name, input, signal) => { calls.push([name, input, signal]); return { content: [] }; },
    close: async () => { closed++; },
  };
  const manager = new McpManager(() => connection);
  const discovered = await startConnected(manager, config(), () => {});
  expect(discovered).toHaveLength(1);
  const signal = new AbortController().signal;
  await discovered[0]!.execute({ path: "game.Test" }, createToolContext(), signal);
  expect(calls).toEqual([["script_read", { path: "game.Test" }, signal]]);
  await manager.close();
  await manager.close();
  expect(closed).toBe(1);
});

test("connection failure is isolated and cleaned up, disabled servers never launch", async () => {
  let closed = 0;
  const notices: string[] = [];
  const manager = new McpManager(() => ({
    connect: async () => { throw new Error("secret transport detail"); },
    listTools: async () => ({ tools: [] }), callTool: async () => ({ content: [] }),
    close: async () => { closed++; },
  }));
  expect(await startConnected(manager, config(), (text) => notices.push(text))).toEqual([]);
  expect(closed).toBe(1);
  expect(notices.join(" ")).not.toContain("secret transport detail");
  const disabled = config();
  disabled.mcpServers.Roblox!.enabled = false;
  await startConnected(manager, disabled, () => {});
  expect(closed).toBe(1);
});

test("real stdio transport initializes, calls, cancels and shuts down offline", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rwa-mcp-stdio-"));
  const path = join(dir, "server.ts");
  writeFileSync(path, `
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  let result;
  if (m.method === "initialize") result = { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } };
  else if (m.method === "tools/list") result = { tools: [${JSON.stringify(tool)}] };
  else if (m.method === "tools/call") {
    if (m.params.arguments.path === "hang") return;
    result = { content: [{ type: "text", text: m.params.arguments.path }] };
  } else result = {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
});
`);
  const settings = config().mcpServers.Roblox!;
  const connection = createConnection({ ...settings, command: process.execPath, args: [path], timeoutMs: 100 });
  try {
    await connection.connect(AbortSignal.timeout(3000));
    expect((await connection.listTools(undefined, AbortSignal.timeout(3000))).tools).toHaveLength(1);
    expect((await connection.callTool("script_read", { path: "game.Test" })).content).toEqual([{ type: "text", text: "game.Test" }]);
    await expect(connection.callTool("script_read", { path: "hang" })).rejects.toThrow();
    const controller = new AbortController();
    const pending = connection.callTool("script_read", { path: "hang" }, controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow();
  } finally {
    await connection.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("server discovery exposes advertised tools across pages without invoking them", async () => {
  let calls = 0;
  const manager = new McpManager(() => ({
    connect: async () => {},
    listTools: async (cursor) => cursor
      ? { tools: [{ ...tool, name: "multi_edit" }] }
      : { tools: [tool], nextCursor: "next" },
    callTool: async () => { calls++; return { content: [] }; },
    close: async () => {},
  }));
  const settings = config();
  settings.mcpServers.Roblox!.toolPolicy = "server";
  const notices: string[] = [];
  try {
    const tools = await startConnected(manager, settings, (text) => notices.push(text));
    expect(tools.map((entry) => entry.name)).toEqual([
      toolName("Roblox", "script_read"), toolName("Roblox", "multi_edit"),
    ]);
    expect(calls).toBe(0);
    expect(notices.join(" ")).toContain("2 tools advertised, 2 exposed (server discovery)");
  } finally { await manager.close(); }
});

test("explicit allowlists remain a ceiling over server discovery, including empty lists", async () => {
  let launches = 0;
  const manager = new McpManager(() => {
    launches++;
    return {
      connect: async () => {},
      listTools: async () => ({ tools: [tool, { ...tool, name: "multi_edit" }] }),
      callTool: async () => ({ content: [] }), close: async () => {},
    };
  });
  const settings = config();
  expect(settings.mcpServers.Roblox!.toolPolicy).toBe("allowlist");
  settings.mcpServers.Roblox!.toolPolicy = "server";
  settings.mcpServers.Roblox!.allowedTools = ["script_read"];
  try {
    expect(await startConnected(manager, settings, () => {})).toHaveLength(1);
    settings.mcpServers.Roblox!.allowedTools = [];
    expect(await startConnected(manager, settings, () => {})).toHaveLength(0);
    expect(launches).toBe(1);
  } finally { await manager.close(); }
});

test("disconnect invalidates handlers and unexpected close updates status", async () => {
  let onClose: (() => void) | undefined;
  let closed = 0;
  const manager = new McpManager(() => ({
    connect: async () => {}, listTools: async () => ({ tools: [tool] }),
    callTool: async () => ({ content: [] }),
    onClose: (handler) => { onClose = handler; },
    close: async () => { closed++; },
  }));
  await startConnected(manager, config(), () => {});
  const old = manager.tools()[0]!;
  await manager.disconnect("Roblox");
  expect(manager.tools()).toHaveLength(0);
  await expect(old.execute({ path: "x" }, createToolContext())).rejects.toThrow("stale");
  await manager.reconnect("Roblox", () => {});
  onClose!();
  expect(manager.status()[0]?.state).toBe("error");
  expect(manager.tools()).toHaveLength(0);
  expect(closed).toBe(1);
  await manager.close();
});

test("invalid reload preserves connections; removal and cancellation clear tools", async () => {
  const manager = new McpManager(() => ({
    connect: async () => {}, listTools: async () => ({ tools: [tool] }),
    callTool: async () => ({ content: [] }), close: async () => {},
  }));
  await startConnected(manager, config(), () => {});
  await expect(manager.reload({ mcpServers: { broken: {} } } as never, () => {})).rejects.toThrow();
  expect(manager.status()[0]?.state).toBe("connected");
  await manager.reconnect("Roblox", () => {}, AbortSignal.abort());
  expect(manager.status()[0]?.error).toBe("Canceled");
  expect(manager.tools()).toHaveLength(0);
  await manager.reload({ mcpServers: {} }, () => {});
  expect(manager.status()).toEqual([]);
});


test("Roblox stays idle on startup and reload while other servers auto-connect", async () => {
  const launches: string[] = [];
  const manager = new McpManager((settings) => {
    launches.push(settings.command);
    return {
      connect: async () => {}, listTools: async () => ({ tools: [tool] }),
      callTool: async () => ({ content: [] }), close: async () => {},
    };
  });
  const settings = configSchema.parse({ mcpServers: {
    Studio: { command: "preset-bridge", preset: "roblox", toolPolicy: "server" },
    Roblox_Studio: { command: "named-bridge", toolPolicy: "server" },
    Mac: { command: "/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP", toolPolicy: "server" },
    Windows: { command: "cmd", args: ["/c", "%LOCALAPPDATA%\\Roblox\\mcp.bat"], toolPolicy: "server" },
    Other: { command: "other", toolPolicy: "server" },
  } });
  const notices: string[] = [];
  try {
    expect(await manager.start(settings, (s) => notices.push(s))).toHaveLength(1);
    expect(launches).toEqual(["other"]);
    expect(manager.status().filter((s) => s.state === "disconnected")).toHaveLength(4);
    expect(notices.join("\n")).toContain("/mcp connect Studio");
    await manager.reload(settings, () => {});
    expect(launches).toEqual(["other", "other"]);
    await manager.reconnect("Studio", () => {});
    expect(manager.tools()).toHaveLength(2);
    await manager.reload(settings, () => {});
    expect(launches).toEqual(["other", "other", "preset-bridge", "preset-bridge", "other"]);
    await manager.disconnect("Studio");
    await manager.reload(settings, () => {});
    expect(launches.at(-1)).toBe("other");
    expect(launches.filter((s) => s === "preset-bridge")).toHaveLength(2);
    expect(manager.status().find((s) => s.name === "Studio")?.state).toBe("disconnected");
  } finally { await manager.close(); }
});
