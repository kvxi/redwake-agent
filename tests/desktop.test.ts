import { expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runDesktopCommand } from "../source/desktop/commands.ts";
import { DesktopService } from "../source/desktop/service.ts";
import { UnavailableDesktopBackend, type DesktopBackend } from "../source/desktop/backend.ts";
import { SqliteDesktopLock } from "../source/desktop/lock.ts";
import { DesktopError, type ActionResult, type DesktopAction, type DoctorResult, type Observation } from "../source/desktop/types.ts";

const target = { schemaVersion: 1, bundleId: "test.app", pid: 1, processStart: "start", windowId: 1 };
const action = { type: "activate", target, observationId: "observed" };
class FakeBackend implements DesktopBackend {
  calls: DesktopAction[] = [];
  cleaned = 0;
  failObservation = false;
  results: ActionResult[] = [];
  async doctor(): Promise<DoctorResult> {
    return { platform: "test", backend: "fake", permissions: { accessibility: "unknown", screenRecording: "unknown" }, capabilities: ["activate"], limitations: [] };
  }
  async observe(): Promise<Observation> {
    if (this.failObservation) throw new Error("private input must not escape");
    return { observationId: "new", windows: [], truncated: false, unavailable: [] };
  }
  async executeAction(action: DesktopAction): Promise<ActionResult> {
    this.calls.push(action);
    const result = this.results.shift();
    if (!result) throw new Error("native reply lost");
    return result;
  }
  async releaseInputs() { this.cleaned++; }
}
function setup() {
  const backend = new FakeBackend();
  let held = false;
  const service = new DesktopService(backend, { acquire() {
    if (held) throw new DesktopError("busy", "busy");
    held = true;
    return () => { held = false; };
  } });
  return { backend, service, held: () => held };
}
async function invoke(argv: string[], service?: DesktopService, input = "") {
  let text = "";
  const code = await runDesktopCommand(argv, service ?? new DesktopService(new UnavailableDesktopBackend(), { acquire() { throw new Error("Unexpected lock"); } }), {
    stdout: (chunk) => { text += chunk; }, env: {},
    stdin: (async function* () { yield Buffer.from(input); })(),
  });
  return { code, text };
}

test("desktop help and doctor are state-free, non-invasive and honest", async () => {
  expect((await invoke(["--help"])).text).toContain("NOT authentication");
  const result = await invoke(["doctor"]);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.text)).toMatchObject({ schemaVersion: 1, status: "succeeded", result: { backend: null, capabilities: [] } });
  expect((await new UnavailableDesktopBackend("linux").doctor()).limitations[0]).toContain("unsupported");
});

test("CLI fails closed without enablement, unknown schemas do not echo text", async () => {
  expect((await invoke(["observe"])).code).toBe(3);
  expect((await invoke(["observe", "--desktop"])).code).toBe(3);
  const result = await invoke(["act", "--desktop", "--json", '{"secret":"not-for-logs"}']);
  expect(result.code).toBe(2);
  expect(result.text).not.toContain("not-for-logs");
  expect((await invoke(["act", "--desktop", "--stdin"], undefined, "x".repeat(65_537))).code).toBe(2);
  expect((await invoke(["observe", "--desktop", "--stdin", "--json", "{}"]).then((r) => r.code))).toBe(2);
});

test("validates the entire batch and capabilities before acquiring or mutating", async () => {
  const { backend, service, held } = setup();
  await expect(service.act({ actions: [action, { type: "arbitraryScript" }] })).rejects.toThrow();
  await expect(service.act({ actions: [action, { type: "launch", bundleId: "other" }] })).rejects.toThrow("Unsupported action");
  expect(backend.calls).toHaveLength(0);
  expect(held()).toBe(false);
});

test("stops on unknown results and never retries; cleanup releases lock", async () => {
  const { backend, service, held } = setup();
  backend.results.push({ status: "succeeded" });
  const result = await service.act({ actions: [action, action, action] });
  expect(result).toMatchObject({ stopIndex: 1, actions: [{ status: "succeeded" }, { status: "unknown" }, { status: "not_started" }] });
  expect(backend.calls).toHaveLength(2);
  expect(backend.cleaned).toBe(1);
  expect(held()).toBe(false);
});

test("post-observation errors do not turn completed mutations into failed actions", async () => {
  const { backend, service } = setup();
  backend.results.push({ status: "succeeded" });
  backend.failObservation = true;
  const result = await service.act({ actions: [action], after: {} });
  expect(result).toMatchObject({ actions: [{ status: "succeeded" }], stopIndex: null, observationError: "unavailable" });
});

test("cancellation during a wait leaves subsequent actions unstarted", async () => {
  const { service, backend, held } = setup();
  const result = await service.act({ actions: [{ type: "wait", durationMs: 500 }, action] }, AbortSignal.timeout(20));
  expect(result.actions).toEqual([{ status: "unknown", code: "execution" }, { status: "not_started" }]);
  expect(backend.calls).toHaveLength(0);
  expect(held()).toBe(false);
});

test("SQLite lock is private, exclusive and reacquirable", async () => {
  const root = await mkdtemp(join(tmpdir(), "rwa-lock-"));
  try {
    const lock = new SqliteDesktopLock(root);
    const release = lock.acquire();
    try {
      expect(() => new SqliteDesktopLock(root).acquire()).toThrow("Another desktop operation");
      expect((await stat(join(root, "desktop-lock.sqlite"))).mode & 0o777).toBe(0o600);
    } finally { release(); }
    lock.acquire()();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("desktop help dispatches before global help in the actual executable", async () => {
  const child = Bun.spawn([process.execPath, resolve("source/cli.ts"), "desktop", "--help"], { stdout: "pipe", stderr: "pipe" });
  expect(await new Response(child.stdout).text()).toStartWith("Usage: rwa desktop");
  expect(await child.exited).toBe(0);
});

test("cross-process SQLite lock is released after its owner is killed", async () => {
  const root = await mkdtemp(join(tmpdir(), "rwa-lock-process-"));
  const modulePath = resolve("source/desktop/lock.ts");
  const child = Bun.spawn([process.execPath, "--eval", `
    import { SqliteDesktopLock } from ${JSON.stringify(modulePath)};
    new SqliteDesktopLock(${JSON.stringify(root)}).acquire();
    console.log("locked");
    setInterval(() => {}, 1000);
  `], { stdout: "pipe", stderr: "pipe" });
  try {
    const reader = child.stdout.getReader();
    try {
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain("locked");
    } finally { reader.releaseLock(); }
    expect(() => new SqliteDesktopLock(root).acquire()).toThrow("Another desktop operation");
    child.kill("SIGKILL");
    await child.exited;
    new SqliteDesktopLock(root).acquire()();
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    await rm(root, { recursive: true, force: true });
  }
});
