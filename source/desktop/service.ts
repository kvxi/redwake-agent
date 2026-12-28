import { setTimeout as delay } from "node:timers/promises";
import type { DesktopBackend } from "./backend.ts";
import type { DesktopLock } from "./lock.ts";
import { actSchema, DesktopError, observeSchema, type ActionResult, type Observation } from "./types.ts";

export interface BatchResult {
  actions: Array<ActionResult | { status: "not_started" }>;
  stopIndex: number | null;
  observation?: Observation;
  observationError?: "unavailable";
  cleanupError?: true;
}

/** Backends must honor cancellation. Missing native replies always mean unknown, never retry. */
export class DesktopService {
  constructor(private readonly backend: DesktopBackend, private readonly lock: DesktopLock) {}

  doctor(signal?: AbortSignal) { return this.backend.doctor(signal); }

  async observe(input: unknown, signal?: AbortSignal): Promise<Observation> {
    const request = observeSchema.parse(input);
    signal?.throwIfAborted();
    return this.backend.observe(request, signal);
  }

  async act(input: unknown, signal?: AbortSignal): Promise<BatchResult> {
    const request = actSchema.parse(input);
    signal?.throwIfAborted();
    const doctor = await this.backend.doctor(signal);
    if (!doctor.backend) throw new DesktopError("capability", "Desktop actions are unavailable");
    for (const action of request.actions) {
      if (action.type !== "wait" && !doctor.capabilities.includes(action.type)) {
        throw new DesktopError("capability", `Unsupported action: ${action.type}`);
      }
    }
    signal?.throwIfAborted();
    const release = this.lock.acquire();
    const result: BatchResult = { actions: request.actions.map(() => ({ status: "not_started" })), stopIndex: null };
    try {
      for (const [index, action] of request.actions.entries()) {
        if (signal?.aborted) { result.stopIndex = index; break; }
        try {
          let outcome: ActionResult;
          if (action.type === "wait") {
            await delay(action.durationMs, undefined, { signal });
            outcome = { status: "succeeded" };
          } else {
            outcome = await this.backend.executeAction(action, signal);
          }
          result.actions[index] = outcome;
          if (outcome.status !== "succeeded") { result.stopIndex = index; break; }
        } catch {
          // Native calls may have changed the GUI before their reply was lost.
          result.actions[index] = { status: "unknown", code: "execution" };
          result.stopIndex = index;
          break;
        }
      }
      if (request.after) {
        try {
          signal?.throwIfAborted();
          result.observation = await this.backend.observe(request.after, signal);
        } catch { result.observationError = "unavailable"; }
      }
    } finally {
      try { await this.backend.releaseInputs(); } catch { result.cleanupError = true; }
      finally { release(); }
    }
    return result;
  }
}
