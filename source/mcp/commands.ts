import { loadMcpConfig, type McpConfig } from "./config.ts";
import type { McpManager } from "./manager.ts";

export const MCP_HELP = `/mcp [status]
/mcp tools <server>
/mcp connect <server>
/mcp reconnect <server>
/mcp disconnect <server>
/mcp reload
/mcp help
Roblox starts disconnected; use connect or reconnect to opt in for this session.
Reload reapplies private mcp.json; disconnected Roblox servers stay disconnected.
Advertised tools are not permission guarantees.`;

export async function runMcpCommand(
  input: string,
  manager: McpManager,
  emit: (text: string) => void,
  signal?: AbortSignal,
  load: () => McpConfig = loadMcpConfig,
): Promise<void> {
  const match = /^\/mcp(?:\s+(\S+))?(?:\s+(.+))?$/.exec(input.trim());
  if (!match) { emit(MCP_HELP); return; }
  const command = match[1] ?? "status";
  const name = match[2]?.trim();
  if (["tools", "connect", "reconnect", "disconnect"].includes(command)) {
    if (!name) { emit(MCP_HELP); return; }
    if (command === "tools") {
      const catalog = manager.catalog(name);
      emit(catalog.length ? catalog.map((tool) => `${tool.exposed ? "exposed" : "filtered"}  ${tool.name}`).join("\n") : "No discovered tools; connect the server first.");
    } else if (command === "connect" || command === "reconnect") await manager.reconnect(name, emit, signal);
    else { await manager.disconnect(name); emit(`Disconnected MCP ${name} for this session.`); }
    return;
  }
  if (name) { emit(MCP_HELP); return; }
  if (command === "reload") {
    const config = load();
    await manager.reload(config, emit, signal);
    emit(signal?.aborted ? "MCP reload canceled; check /mcp status for partial results." : "MCP configuration reloaded.");
  } else if (command === "status") {
    const statuses = manager.status();
    emit(statuses.length ? statuses.map((s) => `${s.name}: ${s.state} · ${s.policy} · ${s.advertised} advertised / ${s.exposed} exposed${s.error ? ` · ${s.error}` : ""}`).join("\n") : "No MCP servers configured.");
  } else emit(MCP_HELP);
}
