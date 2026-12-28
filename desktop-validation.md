# Desktop verification status and opt-in checklist

## Evidence versus implementation

The native helper compiles with Swift for macOS 14+. Automated tests exercise
protocol parsing, fake native replies, private artifacts, cancellation, process
locks, synthetic PNG validation, and experimental provider wire encodings.
They do not establish native GUI correctness or model acceptance of images.
No live GUI or provider checks have been performed as part of this implementation.

The helper is ad-hoc signed with identifier `com.redwake.agent.desktop`.
Both arm64 and x86_64 build targets are configured. Distributions must install
`rwa-desktop` beside `rwa`; existing single-file installers must be updated outside
this repository if they discard other archive members. Ad-hoc signing is not
notarization or a guarantee that permissions survive a rebuild.

## Manual macOS checks (explicit opt-in)

Use only synthetic non-sensitive documents/windows created for this exercise.
Do not inspect, close, overwrite, or discard existing user documents. Stop if
matching is ambiguous. Record macOS version, architecture, helper signature,
permission attribution, display configuration, and observed limitations.

1. Build with `bun run build`. Check source and compiled `desktop --help`.
2. Explicitly run `./dist/rwa desktop doctor`. Verify that no prompts open and
   permission states agree with System Settings. Record the responsible binary
   or terminal identity; grant permissions manually only if desired.
3. Create two synthetic TextEdit windows, including duplicate titles where
   possible. Run `desktop observe --desktop --app com.apple.TextEdit`.
4. Supply one returned target in an observe JSON request. Verify bounded AX
   elements, secure-field omission, truncation, and process/window identities.
   Repeat in a separate invocation. Close/reopen only a test window and verify
   stale references do not silently select another window.
5. Run single-action batches for activate, moveWindow, resizeWindow, press, and
   focus on the synthetic window only. Verify the actual target and resulting
   state after each action. Unsupported AX capabilities must fail explicitly.
6. Request `capture:"window"` with the explicit target. Verify permissions denied,
   occluded windows, and minimized windows; capture must never widen scope.
   Check source bounds, PNG dimensions and pixel-to-logical transforms on Retina,
   mixed-scale displays, and negative display origins where available.
7. Test cancellation during waits, simultaneous mutation batches, focus/layout
   changes by another actor, and result-delivery interruption. Never blindly
   retry an uncertain action. Force-killing a process cannot guarantee cleanup.
8. Repeat on both source and packaged executions and every advertised OS version.

Keyboard/text injection, coordinate click, scrolling and drag now have experimental
implementations. Verify Unicode (including surrogate pairs), IMEs, independent
Control/Command modifiers, focus changes, occlusion, mixed-scale coordinates, and
cancellation during drag using only synthetic windows. Event posting returns
unknown because application delivery is not acknowledged. Confirm a subsequent
observation before any further action; do not replay. Graceful cancellation
attempts release at the last posted drag position. Forced death cannot guarantee
release. These native verification gates remain open.

## Provider checks (explicit opt-in, billable)

Use only a tiny synthetic PNG, no screenshot or private content. Start a fresh
session with `--experimental-vision` and explicitly ask to read that file.
Record provider, model identifier, date, accepted wire format, request limits,
and failure/retry behavior. Independently test Anthropic and ordinary OpenAI
Responses. Model acceptance is not inferred from SDK types or offline fixtures.

Codex is deliberately metadata-only. Do not advertise Codex vision until its
actual transport has independent evidence and contract fixtures. Test unsupported
models, resumed history, provider/model switching, interruption, and request
failure. Confirm that history/progress contain metadata but no image bytes.

## Open release gates

- Native GUI/permission/display matrix and packaged manual smoke evidence.
- Live provider/model image acceptance and documented capability source.
- Live advanced pointer and keyboard/text behavior plus interruption validation.
- Stronger window-identity correspondence where public AX mapping is ambiguous.
- Full end-to-end latency, image cost, retention, and install/update validation.

Do not mark all phases complete based on passing offline tests.
