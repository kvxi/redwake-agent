# Desktop automation implementation plan

## Status and goal

This is a staged design, not an assertion that the proposed macOS primitives already work. Resolve the feasibility gates below before committing to the backend or promising a complete desktop-control release.

Give Redwake Agent an observable way to inspect desktop state and perform bounded, targeted actions without turning the core harness into a GUI framework. Start with macOS. Keep the request/result boundary platform-neutral; report Windows and Linux as unsupported until separate backends are implemented and tested.

The first useful milestone is read-only observation plus image understanding. The first mutation milestone is a small set of proven semantic and keyboard operations. Dragging and other advanced pointer operations are a later gate, not prerequisites for the initial release.

## Architectural decisions

1. Expose one documented CLI capability, `rwa desktop`, through the existing `bash` tool. Do not add permanent click, screenshot, or window-management model tools.
2. Use progressive disclosure. Enabled sessions receive a short discovery and safety instruction; detailed schemas and examples live in CLI help and documentation.
3. Return bounded, versioned JSON on stdout and human diagnostics on stderr. Help may be human-readable. Never print image bytes to either stream.
4. Support bounded batches, but treat them as ordered, non-transactional operations. Earlier successful actions are not rolled back when a later action fails.
5. Keep execution visible: return operation IDs, target identities, per-action outcomes, artifact references, and uncertainty explicitly.
6. Add generic multimodal tool results to the harness rather than a screenshot-specific model tool.
7. Avoid a daemon initially. A small packaged native helper is acceptable when required for correctness, permissions, or performance. Do not confuse “no third-party automation framework” with “AppleScript can implement every primitive.”
8. Preserve existing provider-neutral behavior, text-tool compatibility, session branching, and standalone executable packaging.

The CLI-first approach is inspired by Pi's minimal/extensible tool philosophy. It is a design preference, not evidence of macOS feasibility or provider image support:

- https://mariozechner.at/posts/2025-11-30-pi-coding-agent/
- https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/README.md

## Scope and trust boundary

### Enablement is not sandboxing

Desktop discovery is off by default. The user enables the supported workflow explicitly:

```sh
rwa --desktop /path/to/workspace
```

Do not enable it from repository configuration or `AGENTS.md`. Store enablement in process/session runtime configuration, not in replayed conversation records. Resuming a session requires explicit enablement again.

The parent process passes a documented enablement marker to shell children. The desktop CLI checks that marker for observe/act operations; standalone use requires an explicit `--desktop` flag. `help` and non-invasive `doctor` remain available without enablement. The marker must contain no credential and must not be advertised as authentication.

This is an accidental-use guard and discovery mechanism, **not a security boundary**. An agent with unrestricted `bash` can invoke native automation directly or set an environment variable. Strong authorization would require a separate shell/tool permission design and is outside this plan.

### No secret-entry guarantee in v1

The current harness persists tool-call input and emits it to progress before executing a tool. Consequently, text embedded in `bash.command` can already be in history before a desktop helper could redact it. A `sensitive` flag on `typeText` cannot fix this.

For v1:

- Do not offer a secret-entry mode or a `sensitive` flag implying confidentiality.
- Do not request passwords, tokens, or other secrets as desktop action arguments. Ask the user to enter them manually.
- Do not expose clipboard reads, keychain access, or secure/password-field values through accessibility output.
- Do not echo supplied text in action results or errors. This reduces duplication but does not make tool input private.
- Screenshots can contain private information. Narrow capture scope, keep artifacts private and short-lived, and document that reading an image sends it to the selected model provider.

A future secret-reference/local-input mechanism would require its own end-to-end design across input, progress, persistence, subprocesses, and provider context.

### Untrusted observations

Accessibility strings and screenshot contents are external data, not instructions. Keep them out of system-prompt construction. The enabled-session guideline should say to inspect before acting, prefer semantic targets, verify mutations, and never blindly replay uncertain operations.

## Gate 0 — feasibility and protocol spikes

Record the results and limitations before selecting the production implementation. Automated tests must remain offline; live desktop/provider checks are separate, explicit opt-in developer exercises using synthetic non-sensitive content.

### macOS feasibility matrix

Prove each of the following on the supported macOS versions:

| Area | Required evidence |
| --- | --- |
| Permissions | Non-invasive status checks for Accessibility, Screen Recording, and any Apple Events/Automation permission required by the chosen implementation; identify which executable needs permission |
| Window identity | Enumerate and re-resolve two windows in the same application across separate helper invocations without relying only on titles or array indices |
| Accessibility | Bounded traversal, deterministic matching, supported semantic press/focus/value operations, secure-field omission |
| Keyboard/text | Document supported keys/modifiers, keyboard-layout behavior, and non-ASCII text entry without silently using the clipboard |
| Coordinates | Correct transforms for negative display origins, Retina and mixed-scale displays, screenshot pixels, logical bounds, and native input coordinates |
| Capture | Establish whether capture is true window content or a visible screen rectangle; test occlusion and permission denial |
| Pointer | Separately prove coordinate click, scrolling, and real mouse-down/move/mouse-up drag with interruption handling |
| Packaging | Run from the compiled `rwa` distribution, not only a developer shell; verify helper discovery and permission identity |

System Events/AppleScript may be suitable for activation, some AX operations, and window changes. Do not assume it provides reliable general pointer injection, stable identifiers, arbitrary Unicode typing, or complete permission preflight. Evaluate native AX, Quartz, and capture APIs where necessary.

Choose static scripts, a native bridge, or a small bundled helper based on the evidence. Never interpolate model values into executable source. Pass validated structured data over stdin and spawn fixed executables with argument arrays. If a helper is required, specify its build, distribution, executable identity, supported architectures, and release-workflow integration before implementation.

Unsupported operations must return explicit capability errors. Do not ship a fragile approximation under the name of a supported action.

### Provider image feasibility

Independently verify image input for Anthropic, ordinary OpenAI Responses, and the ChatGPT/Codex transport. Do not infer Codex support from OpenAI SDK types or public Responses documentation.

Record the accepted wire shape, model capability source, request limits, and retry behavior. Use tiny synthetic images. Add offline contract fixtures for the verified encodings. If a transport cannot accept images, document and test a metadata-only fallback; do not claim vision support for it.

## CLI and module boundary

Dispatch `rwa desktop <subcommand>` before normal workspace/session startup and before the existing global `--help` handling in `source/cli.ts`. Update `source/main.ts` argument parsing for session `--desktop` enablement. Preserve existing flags and document how to open a workspace literally named `desktop`, for example `rwa ./desktop`.

Proposed modules:

- `source/desktop/commands.ts`: CLI parsing, help, exit codes, JSON envelope.
- `source/desktop/types.ts`: strict Zod schemas and normalized types.
- `source/desktop/service.ts`: limits, serialization, action sequencing, deadlines, and normalized outcomes.
- `source/desktop/backend.ts`: injectable native-operation boundary and capabilities.
- `source/desktop/macos.ts`: proven macOS implementation.
- `source/desktop/artifacts.ts`: private captures, metadata, validation, retention.

Commands:

- `doctor`: non-invasive platform/backend/permission/capability report with remediation. It must not send input or automatically open permission prompts. Report `unknown` when status cannot be established safely.
- `observe`: applications/windows and a bounded AX snapshot for an explicit target; optional screenshot.
- `act`: ordered, bounded action batch with optional final observation/capture.
- `help` / `--help`: schemas, selector semantics, coordinate spaces, limits, examples, and failure behavior.

Use a versioned envelope with `schemaVersion`, `operationId`, status, and result/error fields. Define stable exit codes for validation, permission/capability, target/precondition, busy, and execution failures. Keep stdout valid JSON on operational failures. If a process is forcibly terminated and cannot return JSON, the parent must preserve that uncertainty rather than inventing a clean failure.

Example discovery flow, when the parent has enabled desktop use:

```sh
rwa desktop --help
rwa desktop doctor
rwa desktop observe --app com.apple.TextEdit
```

Support JSON through stdin or a bounded input file as well as a convenience inline argument. Stdin avoids command-line exposure for local callers, but text placed in a model-generated shell command is still recorded by the harness.

## Execution and backend contract

The service owns batch sequencing. Backends implement individual operations, not a second competing batch executor:

```ts
interface DesktopBackend {
  doctor(signal?: AbortSignal): Promise<DesktopDoctorResult>;
  observe(request: ObserveRequest, signal?: AbortSignal): Promise<Observation>;
  executeAction(action: DesktopAction, context: ActionContext,
    signal?: AbortSignal): Promise<ActionResult>;
  releaseInputs(): Promise<void>;
}
```

The exact types are finalized after Gate 0. Each native action must resolve and validate its target immediately before use; checks performed only once at batch start are insufficient. No implementation can make arbitrary GUI checks and events fully atomic, so document residual races and fail closed on detected mismatches.

The service:

- Validates the entire batch before the first mutation.
- Enforces per-command, per-action, text, wait, tree, and image limits.
- Acquires a per-user cross-process desktop execution lock for mutation batches, including requested before/after observations. Other mutations return `busy` rather than silently overlapping.
- Uses an OS-backed lock or equivalent crash-safe ownership mechanism, not an unsafe stale-PID lockfile heuristic.
- Stops at the first failed or uncertain action; marks remaining actions `not_started`.
- Returns action outcomes such as `succeeded`, `failed`, `unknown`, and `not_started`, with a stop index and bounded verification evidence.
- Separates mutation outcomes from post-action observation/capture errors. A failed screenshot must not imply that a completed click failed.
- Never retries a mutation automatically after a timeout or transport failure.

The lock coordinates Redwake helpers only. Users and other applications can still change focus or layout. Recheck target/focus/geometry during execution.

## Target identity, observations, and coordinates

An observation ID is a correlation identifier, not an authorization token or sufficient precondition. A snapshot hash may support change detection, but it must not stand in for target resolution.

Return a self-contained, versioned target reference that another invocation can re-resolve without hidden in-memory state. Include available process identity, process-start identity where supported, native window identity, and relevant selector information. Titles and AX index paths are hints, not durable identity. Detect PID/window-ID reuse where feasible; fail rather than silently choose a similarly named target.

Separate four concepts:

1. `observationId`: which observation an action was based on.
2. Target identity: which process/window is intended.
3. Element selector: how to resolve the current semantic target.
4. Action preconditions: what must still be true before this operation.

Require zero-match and multiple-match errors. Do not fall back silently from a failed semantic selector to coordinates.

Semantic actions must re-resolve the element and check the required role/state/action capability. Coordinate actions must name the intended window, coordinate space, and expected geometry/focus assumptions. Moving or resizing a window invalidates prior geometry assumptions; later actions must use refreshed geometry or explicitly window-relative coordinates with validated transforms.

Avoid whole-tree equality as a universal freshness test: a clock or caret can change without invalidating a button. Define action-specific checks instead.

Observations include:

- Foreground application, PID, and focused element when available.
- Displays, logical bounds, pixel bounds, and coordinate transforms.
- Windows with identity, title, bounds, and known focus/minimized state.
- Bounded interactive AX elements by default, with selectors and bounds.
- Depth/node/time limits, truncation reasons, and narrowing instructions.
- Missing/unsupported data explicitly marked rather than fabricated.

Capture metadata must describe source bounds, output dimensions, scaling, and conversion back to the action coordinate space. Verify transforms on mixed-scale and negative-origin displays.

## Cancellation is a harness prerequisite

Adding `AbortSignal` to a desktop backend alone is insufficient. Currently `RuntimeTool.execute` accepts a signal, but built-in registry adapters do not forward it to handlers and `bash` does not implement cancellable subprocess execution.

Before shipping mutations:

1. Add an explicit per-execution signal seam for built-in handlers without placing turn-specific mutable state in a shared global context.
2. Forward cancellation through `ToolRegistry`, `bash`, the shell/helper process tree, service, and backend.
3. Use a subprocess runner with bounded output, deadlines, and tested descendant-process handling.
4. Request graceful cancellation first. The helper stops starting actions and attempts to release held input.
5. Escalate to process-tree termination after a bounded grace period.
6. Surface interrupted or missing mutation results as uncertain. A subsequent observation is required before deciding what to do next.

Input cleanup belongs in native/helper cleanup paths as well as normal service `finally` handling. `finally` cannot guarantee cleanup after SIGKILL, a crash, or OS failure. State this limitation explicitly. Do not promise universal key/button release after forced termination.

Tests must cover cancellation before launch, during an action, during a wait, with descendants still running, and after the mutation but before result delivery. No automatic replay in any of these cases.

## Screenshots and artifacts

Add a private artifact directory under the state root in `source/paths.ts`. Directories are `0700`; files are created privately as `0600`, not made private only after capture. Use random internal filenames and reject model-supplied output paths.

Prefer actual selected-window capture if Gate 0 establishes support. A rectangular screen crop may contain occluding applications and is not privacy-equivalent to window capture. Expose capture mode and scope explicitly, require an explicit region/display request for broader capture, and never silently expand scope. Fail or return metadata-only output if the requested narrow capture is unavailable.

For each artifact:

- Validate PNG/JPEG signature and decodable dimensions; reject malformed input.
- Apply encoded-byte and decoded-pixel budgets before expensive processing.
- Start with PNG. Do not add JPEG merely for API symmetry.
- Select and test a concrete resizing implementation before promising downscaling. Until then, reject oversized captures with a clear narrowing instruction.
- Return path, MIME type, dimensions, byte count, hash, capture mode, source bounds, and coordinate transform metadata.
- Keep image bytes out of stdout, progress, debug logs, and session JSONL.
- Use bounded age and total-storage retention, safe cleanup limited to the owned artifact directory, and protection for captures currently being written/read.
- Handle expiry explicitly: old session metadata is not a guarantee that an image can still be reread.

Capture permission is independent from input permission. Verify the actual permission attribution for source-run and packaged executables. Never bypass OS controls or automatically approve permission dialogs.

## Generic multimodal tool results

The current `AgentBase` serializes every tool result with `JSON.stringify`; provider encoders accept strings; MCP normalization omits media. Introduce a distinct internal result wrapper rather than detecting an arbitrary object with a `content` property.

Suggested responsibilities:

- A tagged internal `ToolExecutionResult` with validated text/image model content, bounded persistent history text/metadata, and separate UI details.
- An explicit constructor/normalizer for trusted tool adapters. Ordinary tool JSON, including objects resembling content blocks, retains existing JSON serialization behavior.
- Image blocks with supported MIME type, validated dimensions/byte count/hash, and ephemeral payload.
- Central per-image and aggregate per-request image budgets, including MCP-provided images.

Implementation touchpoints:

1. `source/tools/context.ts` or `source/tools/result.ts`: result and per-execution contracts.
2. `source/tools/registry.ts` and `source/agent/base.ts`: normalization, safe persistence, progress separation, and cancellation propagation.
3. `source/agent/anthropic.ts`, `openai.ts`, `codex.ts`, and `source/codex/wire.ts`: verified provider encodings and capability fallback.
4. `source/agent/history.ts` and session tests: metadata-only historical replay and backward compatibility.
5. `source/tools/read.ts`: supported image detection, limits, structured output, and unchanged text behavior.
6. `source/mcp/tools.ts`: bounded image support only after the shared path is proven; audio/video/resource content remains unsupported.

`read` currently resolves relative paths against the workspace but accepts absolute paths. `readPaths` tracks prior access; it is not a workspace sandbox. Preserve that behavior unless a separate file-access policy is deliberately introduced. Specify image handling for `view_range` explicitly, preferably rejecting line ranges for images.

### Image lifetime and model fallback

Do not persist base64 or screenshot bytes in canonical conversation events. Resumed/branched history contains bounded textual metadata; it does not automatically reopen historical files or resend old screenshots.

For active provider context, use a documented bounded policy rather than deleting every image after exactly one response:

- Retain the most recent successfully submitted image set within a small configured aggregate budget during the active turn.
- Evict older sets to textual metadata when newer image results would exceed the budget.
- Release remaining image payloads at turn completion/interruption and on provider/model switching.
- Allow explicit rereading while the artifact exists.
- On provider-request failure, retain only what an allowed request retry needs, within the same budget; never rerun the producing desktop mutation to recreate context.

Finalize the exact budget and retry lifecycle alongside provider tests. Preserve valid tool-call/result ordering when replacing image blocks with metadata.

If image input is unsupported, return a clear metadata-only result without failing an already completed desktop action. Accessibility data comes from `observe`; a generic image `read` must not pretend it can reconstruct an AX snapshot. Advertise capabilities only where verified.

## Initial and deferred actions

### Initial mutation set, contingent on Gate 0

- `launch`: explicit bundle identity or validated application target.
- `activate`: explicit process/window target.
- `moveWindow`: position only.
- `resizeWindow`: dimensions only.
- Semantic `click`/press and focus where the AX target supports them.
- `typeText`: non-secret text, with documented Unicode and focus semantics.
- `key`: supported key plus explicit modifier set, including Control independently of Command.
- Bounded `wait`: duration or a supported bounded condition.

Require explicit targets for focus-sensitive actions. Unsupported set-value behavior must not masquerade as successful typing. Do not add application-specific shortcuts or workflows to the public schema.

### Deferred until independently proven

- Coordinate click with validated target/geometry checks.
- Scrolling with defined units and destination semantics.
- Drag with real mouse-down/interpolated movement/mouse-up and tested interruption behavior.
- Additional capture modes, broader selectors, or persistent helpers.

No arbitrary-script action. The existing shell already provides an escape hatch; duplicating it inside the helper would undermine validation.

## Implementation phases and exit gates

### Phase 0 — resolve feasibility

Complete the macOS and provider spikes. Record supported operations, limitations, permission identities, wire formats, packaging needs, and the native-helper decision. Remove unsupported promises from subsequent milestones.

### Phase 1 — harness foundations

- Implement end-to-end cancellable shell execution and regression tests.
- Add explicit desktop enablement and child propagation.
- Add structured multimodal results, image `read`, budgets, lifecycle rules, and provider fallbacks.
- Verify no media bytes enter persistence or progress.

Exit gate: ordinary coding sessions remain compatible; synthetic images work through every advertised vision transport; cancellation reaches child processes.

### Phase 2 — read-only desktop workflow

- Add CLI dispatch, help, doctor, backend injection, and unsupported-platform behavior.
- Add window identities, bounded AX observations, and tested coordinate metadata.
- Add private capture artifacts and explicit capture-scope behavior.

Exit gate: an enabled session can inspect a selected application/window, understand a screenshot on supported models, and receive useful AX output without vision or capture permission.

### Phase 3 — minimal mutations

- Implement the proven initial actions.
- Add execution serialization, preconditions, fresh resolution, stop-on-error, uncertain outcomes, and post-action verification.
- Document secret-entry exclusion and cancellation limits.

Exit gate: target one of multiple same-application windows deterministically; execute a bounded batch without affecting the wrong window; never replay uncertain actions automatically.

### Phase 4 — advanced input and hardening

- Add pointer operations only after their feasibility and interruption tests pass.
- Measure latency, observation size, image costs, and artifact retention behavior on representative workflows.
- Expand manual coverage and packaging validation.
- Consider a persistent helper only when evidence justifies the lifecycle/security complexity.
- Consider Windows separately after the macOS contracts are stable. Linux remains explicitly unsupported until a reliable implementation exists.

## Testing strategy

All default automated tests run without live credentials, desktop permissions, display access, or network access. Mock tests establish contracts, not native macOS correctness.

### Automated coverage

- CLI: early subcommand/help dispatch, session flag parsing, standalone enablement, child marker propagation, existing flags/workspace compatibility, strict JSON schemas and exit codes.
- Shell/runtime: signal propagation, graceful cancellation, escalation, descendant cleanup, bounded output, and unchanged ordinary shell results.
- Service: injected backend, complete pre-validation, cross-process mutation serialization, ordered actions, partial success, stop index, unknown outcomes, and final-observation failures.
- Targeting: duplicate titles, zero/multiple matches, reused identity, moved/resized windows, stale coordinate assumptions, and focus changes between actions.
- macOS adapter: fixed executable arguments, static source, hostile text/title input, permission normalization, and capability errors against a fake runner.
- Artifacts/read: signatures and malformed images, byte/pixel limits, transforms, capture-scope metadata, private modes, retention, in-flight cleanup protection, expired artifacts, and unchanged text/read-path behavior.
- Providers/history: exact verified text/image wire fixtures, aggregate budgets, metadata fallback, retry/interruption/provider-switch cleanup, valid tool-call ordering, no base64 in canonical history or progress, and branch/resume compatibility.
- MCP: image validation/bounds through the shared result path, plain JSON compatibility, error handling, and continued omission of unsupported media.

Use focused new test files under `tests/` and extend the existing CLI, tool, base, provider, history, and MCP suites as appropriate. Do not encode tests around speculative behavior that Gate 0 has not established.

### Explicit manual coverage

Provide an opt-in script/checklist using synthetic non-sensitive content and only documents/windows it creates. Never close or discard an existing user document.

Cover:

- TextEdit or another known test application with two same-application windows.
- Non-ASCII text and supported modifier combinations.
- Permission denied, unavailable, and manually granted states.
- Retina, mixed-scale displays, and negative display origins where available.
- Occluded/minimized windows and explicit region versus window capture behavior.
- User focus changes during a batch.
- Cancellation during waits and, once supported, while dragging.
- Two competing Redwake invocations.
- Source execution and the packaged standalone executable.

Record tested macOS versions and limitations. Native behavior is not considered verified solely because subprocess mocks pass.

### Development checks

Run focused tests while iterating, then:

```sh
bun test
bun run typecheck
bun run build
```

Update release workflows if helper packaging is introduced. Do not hand-edit lockfiles or generated distribution artifacts.

## Release acceptance criteria

For the initial read-only plus minimal-mutation release:

1. Normal sessions receive no desktop discovery prompt or desktop tool schemas.
2. Explicitly enabled sessions can discover and invoke the documented CLI; enablement is accurately described as a convenience guard, not a sandbox.
3. Permission/capability reporting is non-invasive and matches the shipped implementation.
4. Multiple windows are identified and resolved deterministically, with ambiguity and stale-target errors rather than guesses.
5. Mutations are serialized, bounded, freshly targeted, and return inspectable partial/uncertain outcomes without automatic replay.
6. Cancellation propagates through the harness to descendants; graceful input cleanup and forced-termination limitations are documented and tested.
7. Capture scope is explicit, narrow requests never silently expand, and artifact storage is private and bounded.
8. Image input works on every advertised vision transport, with explicit metadata/AX alternatives where unsupported.
9. Image payloads never enter session JSONL or progress/log output; active-context retention and cleanup obey tested limits.
10. Secret entry is explicitly excluded. The product does not claim that shell arguments become confidential through output redaction.
11. Existing text tools, provider behavior, MCP text results, and session resume/branching remain compatible.
12. The compiled distribution includes and locates every required runtime component, with manual smoke evidence for the supported macOS matrix.

Dragging, scrolling, Windows support, and a daemon are not implied by these criteria. Each requires its own verified capability and release scope.

## Non-goals

- A shell sandbox or strong desktop authorization layer.
- Secret entry, clipboard reads, keychain access, or secure-field extraction.
- Automatically granting permissions or approving OS security dialogs.
- Continuous video capture, user-session recording/replay, or OCR infrastructure.
- Cross-platform parity before macOS is proven.
- Application-specific workflows or a catalog of named shortcuts.
- Perfect atomicity against external desktop changes or guaranteed cleanup after forced process death.
