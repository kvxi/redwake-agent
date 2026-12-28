import { createReadStream } from "node:fs";
import { ZodError } from "zod";
import { desktopBackend } from "./macos.ts";
import { DESKTOP_MARKER } from "./enablement.ts";
import { SqliteDesktopLock } from "./lock.ts";
import { DesktopService } from "./service.ts";
import { DesktopError, EXIT_CODES } from "./types.ts";

export const DESKTOP_HELP = `Usage: rwa desktop <doctor|observe|act|help> [--desktop] [options]

  doctor                  Non-invasive capabilities and permissions report
  observe --app <bundle>  Inspect one application, when supported
  observe --json <JSON>   Explicit observation request
  act --json <JSON>       Ordered non-transactional action batch
  --stdin                 Read JSON from stdin (64 KiB maximum)
  --file <path>           Read JSON from a file (64 KiB maximum)

Use exactly one input source. Observe accepts app, target, capture:"window",
maxNodes (1–500), and maxDepth (1–20). Capture requires an explicit target.
Target references include schemaVersion:1, bundleId, pid, processStart, windowId.
Act accepts actions (1–20) and optional after observation. Supported schema types:
launch, activate, moveWindow, resizeWindow, press, focus, typeText, key, wait,
click, scroll, drag.
Actual availability is reported by doctor; schema acceptance is not capability.
Focus-sensitive actions require target and observationId. Semantic operations
require selector:{role,identifier? ,title?}; matching must be unique. No automatic
fallback to coordinates. Pointer input requires coordinateSpace:"window-logical",
expectedBounds:{x,y,width,height}, and point:{x,y} inside the window. Drag adds
to:{x,y} and durationMs (100–2000). Scroll adds integer deltaX/deltaY pixel units
(-1000–1000); positive values follow Quartz wheel direction. Targets must be
foreground, focused, unoccluded, and unchanged. Input delivery is unacknowledged:
keyboard/pointer actions return unknown after posting, stopping the batch.
Move coordinates are
logical desktop points; resize dimensions are logical points. Native transforms
must be verified before the backend advertises these actions.
Wait is bounded to 5 seconds each, 10 seconds total. Text is limited to 4096
characters. No secret-entry mode: shell arguments are recorded before execution.
Batches stop on the first failed or uncertain action; earlier effects remain.
Never blindly retry an unknown outcome. Final observation errors do not undo
successful actions. No implementation can guarantee cleanup after forced death.

Enable inside rwa with /desktop on; disable with /desktop off.
Alternatively use rwa --desktop [workspace], or pass --desktop here.
RWA_DESKTOP_ENABLED=1 is a convenience guard, NOT authentication or a sandbox.
Help and doctor do not require enablement. Resume requires explicit opt-in again.
A workspace literally named desktop can be opened with rwa ./desktop.
Operational stdout is versioned JSON; images are never printed.
Exit codes: 0 success, 2 validation, 3 permission/capability/disabled,
4 target/precondition, 5 busy, 6 execution/uncertainty.

macOS 14+ uses the packaged rwa-desktop helper. Doctor reports implemented
capabilities and current permissions without prompting. AX operations require
Accessibility permission. Window captures require Screen Recording permission.
This is experimental: native behavior still requires opt-in platform testing.
Text uses Unicode event pairs without clipboard access; the selector must match
the currently focused text element. Keys are named navigation/control keys, with
Command, Control, Option, Shift modifiers; duplicate modifiers are rejected.
Physically held modifiers or pointer buttons cause precondition errors. Input
cleanup is best-effort; forced process death can leave input held. PNG vision is
experimental and opt-in; provider acceptance must be verified independently.
`;

interface CommandIO {
  stdout(text: string): void;
  env: NodeJS.ProcessEnv;
  stdin: AsyncIterable<string | Buffer>;
}

async function boundedInput(input: AsyncIterable<string | Buffer>): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of input) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > 65_536) throw new DesktopError("validation", "Desktop input exceeds 64 KiB");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function runDesktopCommand(
  argv: readonly string[],
  service = new DesktopService(desktopBackend(), new SqliteDesktopLock()),
  io: CommandIO = { stdout: (text) => { process.stdout.write(text); }, env: process.env, stdin: process.stdin },
  cancellation?: AbortSignal,
): Promise<number> {
  if (argv.length === 0 || argv[0] === "help" || argv.includes("--help") || argv.includes("-h")) {
    io.stdout(DESKTOP_HELP);
    return 0;
  }
  const operationId = crypto.randomUUID();
  const output = (status: string, fields: Record<string, unknown>) => io.stdout(`${JSON.stringify({ schemaVersion: 1, operationId, status, ...fields })}\n`);
  try {
    const command = argv[0];
    if (!["doctor", "observe", "act"].includes(command!)) throw new DesktopError("validation", "Unknown desktop command");
    let enabled = io.env[DESKTOP_MARKER] === "1";
    let source: { type: string; value?: string } | undefined;
    for (let i = 1; i < argv.length; i++) {
      const flag = argv[i]!;
      if (flag === "--desktop") { enabled = true; continue; }
      if (!["--json", "--file", "--stdin", "--app"].includes(flag) || source || command === "doctor") throw new DesktopError("validation", "Invalid or duplicate desktop input option");
      let value: string | undefined;
      if (flag !== "--stdin") {
        value = argv[++i];
        if (value === undefined) throw new DesktopError("validation", "Missing option value");
      }
      source = { type: flag, value };
    }
    if (command !== "doctor" && !enabled) throw new DesktopError("disabled", "Enable desktop explicitly with --desktop");
    let input: unknown = {};
    if (source?.type === "--app") {
      if (command !== "observe") throw new DesktopError("validation", "--app is only valid for observe");
      input = { app: source.value };
    } else if (source) {
      const text = source.type === "--stdin" ? await boundedInput(io.stdin)
        : source.type === "--file" ? await boundedInput(createReadStream(source.value!)) : source.value!;
      if (Buffer.byteLength(text) > 65_536) throw new DesktopError("validation", "Desktop input exceeds 64 KiB");
      try { input = JSON.parse(text); } catch { throw new DesktopError("validation", "Invalid desktop JSON"); }
    }
    const signal = cancellation ? AbortSignal.any([cancellation, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000);
    if (command === "doctor") output("succeeded", { result: await service.doctor(signal) });
    else if (command === "observe") output("succeeded", { result: await service.observe(input, signal) });
    else {
      const result = await service.act(input, signal);
      const success = result.stopIndex === null && !result.cleanupError && !result.observationError;
      output(success ? "succeeded" : "incomplete", { result });
      return success ? 0 : EXIT_CODES.execution;
    }
    return 0;
  } catch (error) {
    // Never include raw parse/native exceptions: they may contain supplied text.
    const normalized = error instanceof DesktopError ? error
      : new DesktopError(error instanceof ZodError ? "validation" : "execution", error instanceof ZodError ? "Invalid desktop request schema" : "Desktop operation failed; no mutation should be retried without observation");
    output("failed", { error: { code: normalized.code, message: normalized.message } });
    return EXIT_CODES[normalized.code];
  }
}
