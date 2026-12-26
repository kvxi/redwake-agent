import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { ToolError } from "../tools/context.ts";
import type { RuntimeTool } from "../tools/registry.ts";
import { configSchema, allowedTools, requiresExplicitConnection, type McpConfig, type McpServerConfig } from "./config.ts";
import { adaptTool } from "./tools.ts";

export interface McpConnection {
  connect(signal: AbortSignal): Promise<void>;
  listTools(cursor: string | undefined, signal: AbortSignal): Promise<{ tools: Tool[]; nextCursor?: string }>;
  callTool(name: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<CallToolResult>;
  onClose?(handler: () => void): void;
  close(): Promise<void>;
}
export type ConnectionFactory = (config: McpServerConfig) => McpConnection;

export const createConnection: ConnectionFactory = (config) => {
  const transport = new StdioClientTransport({
    command: config.command, args: config.args,
    env: { ...getDefaultEnvironment(), ...config.env },
    // Never let server logs corrupt the TUI or disclose credentials.
    stderr: "ignore",
  });
  const client = new Client({ name: "redwake-agent", version: "1.0.0" });
  return {
    onClose: (handler) => { client.onclose = handler; },
    connect: (signal) => client.connect(transport, { signal, timeout: 10_000 }),
    listTools: (cursor, signal) => client.listTools(cursor ? { cursor } : {}, { signal, timeout: 10_000 }),
    callTool: async (name, input, signal) => await client.callTool(
      { name, arguments: input }, undefined, { signal, timeout: config.timeoutMs },
    ) as CallToolResult,
    close: async () => { try { await client.close(); } finally { await transport.close(); } },
  };
};

export interface ServerStatus {
  name: string;
  state: "disabled" | "disconnected" | "connecting" | "connected" | "error";
  policy: string;
  advertised: number;
  exposed: number;
  error?: string;
}
interface ServerRecord {
  config: McpServerConfig;
  status: ServerStatus;
  connection?: McpConnection;
  catalog: Array<{ name: string; exposed: boolean }>;
  tools: RuntimeTool[];
}

/** Owned by the REPL; lifecycle operations run between model turns. */
export class McpManager {
  private readonly servers = new Map<string, ServerRecord>();
  revision = 0;
  constructor(private readonly factory: ConnectionFactory = createConnection) {}

  status(): ServerStatus[] { return [...this.servers.values()].map((r) => ({ ...r.status })); }
  tools(): RuntimeTool[] { return [...this.servers.values()].flatMap((r) => r.tools); }
  private record(name: string): ServerRecord {
    const record = this.servers.get(name);
    if (!record) throw new ToolError(`Unknown MCP server: ${name}`);
    return record;
  }
  catalog(name: string): Array<{ name: string; exposed: boolean }> {
    return this.record(name).catalog.map((tool) => ({ ...tool }));
  }
  async disconnect(name: string): Promise<void> {
    const r = this.record(name);
    const connection = r.connection;
    r.connection = undefined;
    r.tools = [];
    r.catalog = [];
    r.status = { ...r.status, state: r.config.enabled ? "disconnected" : "disabled", advertised: 0, exposed: 0, error: undefined };
    this.revision++;
    await connection?.close().catch(() => {});
  }
  async reconnect(name: string, notice: (text: string) => void, outerSignal?: AbortSignal): Promise<void> {
    const r = this.record(name);
    await this.disconnect(name);
    const server = r.config;
    if (!server.enabled) { notice(`MCP ${name}: disabled in configuration.`); return; }
    const allow = new Set(allowedTools(server));
    const useServerTools = server.toolPolicy === "server" && server.allowedTools === undefined;
    if (!useServerTools && !allow.size) {
      notice(`MCP ${name}: no allowed tools configured; not started.`);
      return;
    }
    let active: McpConnection | undefined;
    try {
      outerSignal?.throwIfAborted();
      r.status.state = "connecting";
      notice(`MCP ${name}: launching trusted user-configured process. Tool restrictions are not a sandbox.`);
      active = this.factory(server);
      const connection = active;
      r.connection = connection;
      connection.onClose?.(() => {
        if (r.connection !== connection) return;
        r.connection = undefined;
        r.tools = [];
        r.catalog = [];
        r.status = { ...r.status, state: "error", advertised: 0, exposed: 0, error: "Connection closed" };
        this.revision++;
      });
      const timeout = AbortSignal.timeout(15_000);
      const signal = outerSignal ? AbortSignal.any([outerSignal, timeout]) : timeout;
      await connection.connect(signal);
      const discovered: RuntimeTool[] = [];
      const catalog: ServerRecord["catalog"] = [];
      const cursors = new Set<string>();
      const names = new Set<string>();
      let cursor: string | undefined;
      do {
        signal.throwIfAborted();
        const page = await connection.listTools(cursor, signal);
        for (const tool of page.tools) {
          if (names.has(tool.name)) throw new Error("Duplicate tool name");
          names.add(tool.name);
          const exposed = useServerTools || allow.has(tool.name);
          catalog.push({ name: tool.name, exposed });
          if (!exposed) continue;
          discovered.push(adaptTool(name, tool, async (input, callSignal) => {
            if (r.connection !== connection || r.status.state !== "connected") throw new ToolError(`MCP ${name}: stale connection; reconnect before calling tools.`);
            try {
              return await connection.callTool(tool.name, input, callSignal);
            } catch {
              throw new ToolError(`MCP ${name}: request failed or was interrupted. A mutation may already have completed; inspect before retrying. Use /mcp reconnect ${name}.`);
            }
          }));
        }
        cursor = page.nextCursor;
        if (cursor && cursors.has(cursor)) throw new Error("Repeated discovery cursor");
        if (cursor) cursors.add(cursor);
        if (names.size > 2000 || cursors.size > 100) throw new Error("Discovery limit exceeded");
      } while (cursor);
      signal.throwIfAborted();
      if (r.connection !== connection) throw new Error("Connection closed");
      r.tools = discovered;
      r.catalog = catalog;
      r.status = { ...r.status, state: "connected", advertised: names.size, exposed: discovered.length, error: undefined };
      this.revision++;
      notice(`MCP ${name}: connected, ${names.size} tools advertised, ${discovered.length} exposed (${r.status.policy}). Advertised tools are capabilities, not permission guarantees.`);
    } catch {
      r.connection = undefined;
      r.tools = [];
      r.catalog = [];
      await active?.close().catch(() => {});
      r.status = { ...r.status, state: "error", advertised: 0, exposed: 0, error: outerSignal?.aborted ? "Canceled" : "Connection or discovery failed" };
      this.revision++;
      notice(`MCP ${name}: unavailable. Check the executable, server settings, and tool schemas; ordinary coding tools remain available.`);
    }
  }
  async start(config: McpConfig, notice: (text: string) => void): Promise<RuntimeTool[]> {
    await this.reload(config, notice);
    return this.tools();
  }
  async reload(config: McpConfig, notice: (text: string) => void, signal?: AbortSignal): Promise<void> {
    const validated = configSchema.parse(config); // Validate before touching live connections.
    for (const name of this.servers.keys()) {
      if (!(name in validated.mcpServers)) { await this.disconnect(name); this.servers.delete(name); }
    }
    for (const [name, settings] of Object.entries(validated.mcpServers)) {
      // Reload refreshes active Roblox connections, but never opts into an idle one.
      const shouldConnect = !requiresExplicitConnection(name, settings)
        || this.servers.get(name)?.status.state === "connected";
      if (this.servers.has(name)) await this.disconnect(name);
      this.servers.set(name, {
        config: settings, tools: [], catalog: [],
        status: { name, state: settings.enabled ? "disconnected" : "disabled", policy: settings.toolPolicy === "server" && settings.allowedTools === undefined ? "server discovery" : "local allowlist", advertised: 0, exposed: 0 },
      });
      this.revision++;
      if (shouldConnect && !signal?.aborted) await this.reconnect(name, notice, signal);
      else if (settings.enabled && !shouldConnect) {
        notice(`MCP ${name}: disconnected. Use /mcp connect ${name} to connect for this session.`);
      }
    }
  }
  async close(): Promise<void> {
    await Promise.allSettled([...this.servers.keys()].map((name) => this.disconnect(name)));
  }
}
