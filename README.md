# redwake-agent

**Redwake Agent** is a minimalist coding agent based on my sensibilities. I use this and will update it anytime I think a feature is necesssary in my workflow.

Redwake Agent is almost ready for public distribution.

INSTALL: curl -fsSL https://redwakeproject.com/install.sh | sh
Then, add to path by copying and pasting when prompted. Run with "rwa" in any project directory you want

```sh
rwa                         # use the current directory as the workspace
rwa /path/to/project        # use another workspace
rwa --resume /path/session.jsonl
rwa --no-tui                # line-oriented output
rwa --debug                 # plain output with startup details
rwa --help
rwa --version
```

In the TUI navigate up and down with arrow keys, including while a
response is streaming. Press **End** to return to and follow the newest output.
While writing a prompt, press **Shift+Enter** to insert a newline and **Enter**
to send. The built-in macOS Terminal does not transmit the Shift modifier for
Enter; there, use **Ctrl+J** (or **Option+Enter** with “Use Option as Meta key”
enabled) to insert a newline.

On first run, the agent asks you to choose a provider and then authenticates it.
Anthropic and OpenAI API keys are pasted into a masked prompt and stored in the
private global database. ChatGPT subscriptions use browser OAuth on a local
desktop. In containers and headless sessions the agent automatically uses the
device flow; it can also be requested explicitly with `--device`.

Models and credentials can also be managed later with:

```text
/model anthropic            # authenticate if needed, then choose an API model
/model openai               # authenticate if needed, then choose an API model
/model openai-codex         # choose a model available to the ChatGPT account
/api anthropic              # API-provider-only alias for /model anthropic
/api openai                 # API-provider-only alias for /model openai
/login anthropic
/login openai
/login openai-codex
/login openai-codex --device
/status <provider>
/logout <provider> [account-id]
```

Environment configuration remains supported and takes precedence over stored keys:

- `ANTHROPIC_API_KEY` for `PROVIDER=anthropic`
- `OPENAI_API_KEY` for `PROVIDER=openai`
- `PROVIDER=openai-codex` for ChatGPT subscription OAuth (no API key)
- `BRAVE_SEARCH_API_KEY` when using the search tool

## Private global state

State is located at:

- `$XDG_CONFIG_HOME/redwake/agent/` when `XDG_CONFIG_HOME` is a non-empty absolute path
- `~/.config/redwake/agent/` otherwise (including a relative `XDG_CONFIG_HOME`)

`redwake/` is the shared namespace for Redwake apps and `agent/` belongs to this app.
The app stores `auth.sqlite` (credentials, quota/model cache, and model selection),
`sessions/`, and `installation-id` there. Directories are user-only (`0700`) and
private files are `0600`. On first normal startup, data from the legacy
`~/redwake/agent/` location is migrated conservatively without overwriting new data.

## Contributor setup

Bun is a development and build requirement:

```sh
bun install
bun run start -- /path/to/project
bun test
bun run typecheck
bun run build
./dist/rwa --help
./dist/rwa --version
```

`bun run build` compiles a host-native standalone executable to `dist/rwa`. Tagged
releases (`v*`) build macOS arm64/x64 and Linux x64/arm64/x64-baseline archives,
each containing only `rwa`, plus `SHA256SUMS`.

## Roblox Studio and local MCP servers

Redwake supports opt-in **stdio MCP tools** across Anthropic, OpenAI, and ChatGPT
Codex. It uses Roblox Studio's built-in server, not the archived standalone plugin.

### Setup

1. Update Roblox Studio. In **Assistant → … → Manage MCP Servers**, turn on
   **Enable Studio as MCP server**.
2. Open a disposable/test place for your first connection.
3. Create `~/.config/redwake/agent/mcp.json` (or
   `$XDG_CONFIG_HOME/redwake/agent/mcp.json` when XDG_CONFIG_HOME is absolute):

   ```json
   {
     "mcpServers": {
       "Roblox_Studio": {
         "command": "/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP",
         "preset": "roblox"
       }
     }
   }
   ```

   On Windows, replace `command` and add `args`:

   ```json
   {
     "command": "cmd.exe",
     "args": ["/c", "%LOCALAPPDATA%\\Roblox\\mcp.bat"],
     "preset": "roblox"
   }
   ```

4. Keep the directory private (`chmod 700 ~/.config/redwake/agent`) and the file
   private (`chmod 600 ~/.config/redwake/agent/mcp.json`). Redwake also tightens
   file permissions when loading it. Do not commit this file or credentials.
5. Restart Redwake, then run `/mcp connect Roblox_Studio`. Roblox stays
   disconnected until explicitly selected each session. Look for
   `MCP Roblox_Studio: connected` and the available tool count. In Studio's MCP settings, check the green connection indicator.
6. Ask: “List connected Roblox Studio instances. Ask me which one to use if there
   is more than one, then inspect its game tree without changing anything.”

No Roblox API key is needed for the local Studio connection. Redwake still needs
its usual model-provider authentication. Roblox's quick-connect list does not
need to include Redwake: the manual configuration above launches the bridge.

### Read-only defaults and editing opt-in

The `roblox` preset allows only `list_roblox_studios`, `get_studio_state`,
`search_game_tree`, `inspect_instance`, `script_read`, `script_search`,
`script_grep`, and `get_console_output`. Only tools actually advertised by your
Studio version are exposed. Tool names are namespaced with a stable suffix.

To enable editing/playtesting, explicitly add an `allowedTools` array to the
server entry. This **replaces**, rather than extends, the preset list:

```json
"allowedTools": [
  "list_roblox_studios", "get_studio_state", "search_game_tree",
  "inspect_instance", "script_read", "script_search", "script_grep",
  "get_console_output", "multi_edit", "execute_luau", "start_stop_play"
]
```

Run `/mcp reload` after configuration changes, then `/mcp connect Roblox_Studio`
if disconnected. Adding tools is ongoing permission
for the agent to call them, not a per-call confirmation dialog. `execute_luau`
can make arbitrary game changes. Save a backup first; inspect edits in Studio.
Do not retry a timed-out mutation without checking whether it completed.

### Configuration and limitations

- Only the private user config is loaded. Repository MCP configs are not executed.
  Configuring a command authorizes a local process to run with your OS permissions.
- Other stdio servers work with `command`, optional `args`/`env`, and an explicit
  `allowedTools` list. Without a preset or allowlist, a server is not started.
- `enabled: false` disables a server. `timeoutMs` controls tool request timeouts
  (default 60000, maximum 300000). Startup/discovery has a 15-second total budget
  per server. Environment inheritance is restricted to the SDK's default safe
  variables plus explicit `env` values, not all provider credentials.
- Startup status is shown in the terminal. Missing servers do not disable built-in
  tools. Use `/mcp reconnect <server>` or `/mcp reload` to refresh connections.
  HTTP transports are not implemented.
- Text and structured results are supported and bounded. Image/audio/video/resource
  blocks are replaced with unsupported-content notices, not sent as base64 to the
  model. Screenshot understanding is not implemented.
- Tools use their advertised JSON Schemas for provider definitions and local input
  validation. Unsupported schemas fail server setup rather than executing unvalidated
  calls. Built-in tools continue using Zod.
- Server stderr is suppressed to protect the terminal and avoid credential leakage.
  MCP tool text, like other tool output, can be sent to your model provider and
  stored in session history. Do not request secrets from a connected server.
- Roblox clients may access **any place you can open**, not just your current place.
  Only connect trusted servers/clients. The allowlist is not a sandbox; Redwake's
  existing shell tools still have normal local permissions.

Reference: [Roblox Studio MCP documentation](https://create.roblox.com/docs/studio/mcp).

### Using the server's advertised tools

To opt into all tools advertised by a trusted server at connection time, add
`"toolPolicy": "server"` to its entry:

```json
{
  "mcpServers": {
    "Roblox_Studio": {
      "command": "/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP",
      "preset": "roblox",
      "toolPolicy": "server"
    }
  }
}
```

Run `/mcp reload` to apply this policy, then `/mcp connect Roblox_Studio` if
disconnected. It uses paginated MCP `tools/list` discovery
and reports advertised versus exposed tool counts. This includes mutation tools
and newly advertised tools on future connections: use it only for trusted servers.
An explicit `allowedTools` array still takes precedence (including an empty array).
Without `toolPolicy`, the existing allowlist/read-only preset behavior is unchanged.

MCP tool discovery is **not a permissions API**. It does not read Studio Assistant
settings, grant access, or guarantee authorization; Studio may still reject a call.
Changes to Studio settings are reflected only if the server changes its advertised
catalog or enforcement. Use `/mcp reconnect Roblox_Studio` to refresh discovery. Unsupported media results
remain unsupported even when their tools are exposed. No tools are invoked merely
because they were discovered.


### MCP commands

- `/mcp` or `/mcp status`: connection states, policies, and tool counts.
- `/mcp tools <server>`: exposed and filtered tools in the discovered catalog.
- `/mcp connect <server>`: opt into a connection for this session using the loaded configuration.
- `/mcp reconnect <server>`: reconnect using the loaded configuration.
- `/mcp disconnect <server>`: session-only disconnect; does not edit configuration.
- `/mcp reload`: validate private `mcp.json`, reapply configuration, and reconnect
  active Roblox connections and other enabled servers. Disconnected Roblox servers
  stay disconnected until explicitly connected.
- `/mcp help`: usage. Server names containing spaces are supported without quotes.

Commands run locally between turns, never as model prompts. Tool schemas and prompt
text refresh together without rebuilding repository context or losing conversation.
Ctrl-C cancels connection setup; check status for partial reload results. An invalid
configuration leaves connections unchanged. Roblox servers (identified by the preset,
server name, or standard Studio bridge command) never auto-connect on startup.
Other servers retain automatic startup connections. Reload refreshes active catalogs
but does not opt into disconnected Roblox servers. No failed tool call is replayed.
