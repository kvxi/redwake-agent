import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { runExecutable } from "../tools/subprocess.ts";
import { ArtifactStore } from "./artifacts.ts";
import { UnavailableDesktopBackend, type DesktopBackend } from "./backend.ts";
import { actionSchema, DesktopError, observeSchema, targetSchema, type ActionResult, type DesktopAction, type DoctorResult, type Observation, type ObserveRequest } from "./types.ts";

const text = z.string().max(512);
const number = z.number().finite();
const bounds = z.object({ x: number, y: number, width: number.nonnegative(), height: number.nonnegative() }).strict();
const permission = z.enum(["granted", "denied", "unknown"]);
const code = z.enum(["validation", "disabled", "capability", "permission", "target", "busy", "execution"]);
const doctorSchema = z.object({
  platform: z.literal("darwin"), backend: z.literal("native-macos-v1"),
  permissions: z.object({ accessibility: permission, screenRecording: permission }).strict(),
  capabilities: z.array(text).max(30), limitations: z.array(text).max(30),
}).strict();
const geometry = z.object({
  mode: z.literal("window"), sourceBounds: bounds, width: number.int().positive(), height: number.int().positive(),
  coordinateSpace: z.literal("desktop-logical-top-left"), scaleX: number.positive(), scaleY: number.positive(),
}).strict();
const observationSchema = z.object({
  observationId: text, windows: z.array(z.object({ target: targetSchema, title: text.optional(), bounds: bounds.optional(), onScreen: z.boolean().optional() }).strict()).max(200),
  displays: z.array(z.object({ id: number.int(), logicalBounds: bounds, pixelWidth: number.int().positive(), pixelHeight: number.int().positive(), coordinateSpace: z.literal("desktop-logical-top-left") }).strict()).max(32).optional(),
  foreground: z.object({ pid: number.int().positive(), bundleId: text }).strict().optional(),
  elements: z.array(z.object({ role: text.optional(), identifier: text.optional(), title: text.optional(), bounds: bounds.optional(), enabled: z.boolean().optional(), focused: z.boolean().optional(), actions: z.array(text).max(20).optional() }).strict()).max(500).optional(),
  capture: geometry.optional(), captureError: z.boolean().optional(), truncated: z.boolean(), unavailable: z.array(text).max(20),
}).strict();
const actionResultSchema = z.object({ status: z.enum(["succeeded", "failed", "unknown"]), code: code.optional() }).strict();
const envelope = z.object({ schemaVersion: z.literal(1), result: z.unknown().optional(), error: z.object({ code }).strict().optional() }).strict();
export type NativeRunner = typeof runExecutable;

/** Fixed stdin protocol; native diagnostics are never copied into model-visible errors. */
export class MacOSDesktopBackend implements DesktopBackend {
  constructor(private readonly helper: string, private readonly runner: NativeRunner = runExecutable, private readonly artifacts = new ArtifactStore()) {}

  private async request(command: string, request: unknown, signal?: AbortSignal, capturePath?: string): Promise<unknown> {
    signal?.throwIfAborted();
    const reply = await this.runner(this.helper, [], {
      cwd: dirname(this.helper), signal, timeoutMs: 15_000, maxOutputBytes: 1_048_576,
      input: JSON.stringify({ schemaVersion: 1, command, request, ...(capturePath ? { capturePath } : {}) }),
    });
    if (reply.interrupted || reply.output_truncated || reply.exit_code !== 0) throw new DesktopError("execution", "Native reply missing or interrupted; mutation outcome is unknown");
    let value: z.infer<typeof envelope>;
    try { value = envelope.parse(JSON.parse(reply.stdout)); }
    catch { throw new DesktopError("execution", "Invalid native reply; mutation outcome is unknown"); }
    if (value.error) throw new DesktopError(value.error.code, `Desktop ${value.error.code} error`);
    if (!("result" in value)) throw new DesktopError("execution", "Missing native result");
    return value.result;
  }

  async doctor(signal?: AbortSignal): Promise<DoctorResult> {
    try { return doctorSchema.parse(await this.request("doctor", {}, signal)); }
    catch {
      signal?.throwIfAborted();
      const fallback = await new UnavailableDesktopBackend("darwin").doctor();
      fallback.limitations = ["Native helper unavailable or incompatible. Build/install rwa-desktop beside rwa. macOS 14 or later is required. No permissions were requested."];
      return fallback;
    }
  }

  async observe(request: ObserveRequest, signal?: AbortSignal): Promise<Observation> {
    const parsed = observeSchema.parse(request);
    if (!parsed.capture) return observationSchema.parse(await this.request("observe", parsed, signal));
    const result = await this.artifacts.capture(async (capturePath) => {
      const observation = observationSchema.parse(await this.request("observe", parsed, signal, capturePath));
      return { value: observation, geometry: observation.capture };
    });
    return { ...result.value, ...(result.artifact ? { artifact: result.artifact } : {}) };
  }

  async executeAction(action: DesktopAction, signal?: AbortSignal): Promise<ActionResult> {
    const parsed = actionSchema.parse(action);
    try { return actionResultSchema.parse(await this.request("action", parsed, signal)); }
    catch (error) {
      // These native codes are only emitted before mutation; execution failures
      // and missing replies may follow a side effect and must remain uncertain.
      if (error instanceof DesktopError && ["target", "capability", "permission", "validation"].includes(error.code)) return { status: "failed", code: error.code };
      return { status: "unknown", code: "execution" };
    }
  }

  // Each native invocation owns and releases its input pairs. A later helper
  // cannot safely release another process/user's inputs; forced death is uncertain.
  async releaseInputs(): Promise<void> {}
}

export function desktopBackend(): DesktopBackend {
  if (process.platform !== "darwin") return new UnavailableDesktopBackend();
  const compiled = import.meta.dir.includes("$bunfs") || import.meta.dir.includes("~BUN");
  const helper = compiled ? join(dirname(process.execPath), "rwa-desktop") : join(import.meta.dir, "../../dist/rwa-desktop");
  return existsSync(helper) ? new MacOSDesktopBackend(helper) : new UnavailableDesktopBackend();
}
