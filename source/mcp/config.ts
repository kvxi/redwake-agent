import { readFileSync, statSync, chmodSync } from "node:fs";
import { z } from "zod";
import { MCP_CONFIG_PATH } from "../paths.ts";

export const ROBLOX_READ_TOOLS = [
  "list_roblox_studios", "get_studio_state", "search_game_tree", "inspect_instance",
  "script_read", "script_search", "script_grep", "get_console_output",
];

const serverSchema = z.object({
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string()).optional(),
  enabled: z.boolean().default(true),
  preset: z.literal("roblox").optional(),
  // Server discovery is opt-in, not an inference from safety annotations.
  toolPolicy: z.enum(["allowlist", "server"]).default("allowlist"),
  // An explicit list remains a ceiling even when using server discovery.
  allowedTools: z.array(z.string().min(1)).optional(),
  timeoutMs: z.number().int().min(100).max(300_000).default(60_000),
}).strict();
export const configSchema = z.object({ mcpServers: z.record(serverSchema).default({}) }).strict();
export type McpConfig = z.infer<typeof configSchema>;
export type McpServerConfig = z.infer<typeof serverSchema>;

/** Only the private user config is loaded; workspace files cannot launch processes. */
export function loadMcpConfig(path = MCP_CONFIG_PATH): McpConfig {
  try {
    const stat = statSync(path);
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
      throw new Error("MCP configuration is owned by another user");
    }
    if ((stat.mode & 0o077) !== 0) chmodSync(path, 0o600);
    return configSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { mcpServers: {} };
    // Do not include configuration values (which may contain credentials) in errors.
    throw new Error("Cannot load private MCP configuration; check ownership and JSON schema");
  }
}

/** Recognize the preset and common Studio bridge configurations without a preset. */
export function requiresExplicitConnection(name: string, config: McpServerConfig): boolean {
  return config.preset === "roblox"
    || /roblox/i.test(name)
    || /(?:^|[/\\])StudioMCP(?:\.exe)?$/i.test(config.command)
    || [config.command, ...config.args].some((value) => /roblox[/\\]mcp\.bat/i.test(value));
}

export function allowedTools(config: McpServerConfig): readonly string[] {
  return config.allowedTools ?? (config.preset === "roblox" ? ROBLOX_READ_TOOLS : []);
}
