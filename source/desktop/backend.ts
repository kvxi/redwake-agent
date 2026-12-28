import { DesktopError, type ActionResult, type DesktopAction, type DoctorResult, type Observation, type ObserveRequest } from "./types.ts";

export interface DesktopBackend {
  doctor(signal?: AbortSignal): Promise<DoctorResult>;
  observe(request: ObserveRequest, signal?: AbortSignal): Promise<Observation>;
  /** Resolve identity, selector, capabilities and action-specific preconditions immediately before use. */
  executeAction(action: DesktopAction, signal?: AbortSignal): Promise<ActionResult>;
  releaseInputs(): Promise<void>;
}

/** Fail closed until a verified native backend is installed. No AppleScript approximations. */
export class UnavailableDesktopBackend implements DesktopBackend {
  constructor(private readonly platform = process.platform) {}
  async doctor(): Promise<DoctorResult> {
    return {
      platform: this.platform, backend: null,
      permissions: { accessibility: "unknown", screenRecording: "unknown" },
      capabilities: [],
      limitations: [this.platform === "darwin" ? "Native macOS backend has not been verified or packaged. No permissions were requested." : "Desktop automation is unsupported on this platform."],
    };
  }
  async observe(): Promise<Observation> { throw new DesktopError("capability", "Desktop observation is unavailable"); }
  async executeAction(): Promise<ActionResult> { throw new DesktopError("capability", "Desktop actions are unavailable"); }
  async releaseInputs(): Promise<void> {}
}
