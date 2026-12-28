import { expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, stat, writeFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MacOSDesktopBackend, type NativeRunner } from "../source/desktop/macos.ts";
import { ArtifactStore, type CaptureGeometry } from "../source/desktop/artifacts.ts";
import { png } from "./fixtures/png.ts";

const target = { schemaVersion: 1 as const, bundleId: "test.app", pid: 123, processStart: "1.000000", windowId: 7 };
const observation = { observationId: "observed", windows: [{ target }], truncated: false, unavailable: [] };
const geometry: CaptureGeometry = { mode: "window", sourceBounds: { x: -1, y: 10, width: 1, height: 1 }, width: 1, height: 1, coordinateSpace: "desktop-logical-top-left", scaleX: 1, scaleY: 1 };
const reply = (result: unknown) => ({ stdout: JSON.stringify({ schemaVersion: 1, result }), stderr: "", exit_code: 0 });

test("native runner receives fixed executable and structured stdin, not source", async () => {
  const runner: NativeRunner = async (executable, args, options) => {
    expect(executable).toBe("/fixed/rwa-desktop");
    expect(args).toEqual([]);
    const input = JSON.parse(options.input!);
    expect(input.request.app).toBe('app"; do shell script "evil');
    expect(input.command).toBe("observe");
    expect(options.timeoutMs).toBe(15_000);
    return reply(observation);
  };
  expect(await new MacOSDesktopBackend("/fixed/rwa-desktop", runner).observe({ app: 'app"; do shell script "evil', maxNodes: 10, maxDepth: 2 })).toEqual(observation);
});

test("native missing or malformed replies are uncertain and never replayed", async () => {
  for (const value of [{ stdout: "private invalid reply", stderr: "", exit_code: 0 }, { stdout: "", stderr: "", exit_code: -1, interrupted: "timeout" as const }]) {
    let calls = 0;
    const backend = new MacOSDesktopBackend("/fixed/rwa-desktop", async () => { calls++; return value; });
    expect(await backend.executeAction({ type: "activate", target, observationId: "old" })).toEqual({ status: "unknown", code: "execution" });
    expect(calls).toBe(1);
  }
});

test("native precondition failures differ from uncertain execution", async () => {
  const backend = new MacOSDesktopBackend("/fixed/rwa-desktop", async () => ({ stdout: '{"schemaVersion":1,"error":{"code":"target"}}', stderr: "", exit_code: 0 }));
  expect(await backend.executeAction({ type: "activate", target, observationId: "old" })).toEqual({ status: "failed", code: "target" });
});

test("capture uses private owned paths and returns validated geometry without bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "rwa-artifacts-"));
  try {
    const backend = new MacOSDesktopBackend("/fixed/rwa-desktop", async (_executable, _args, options) => {
      const input = JSON.parse(options.input!);
      expect(input.capturePath).toStartWith(root);
      expect((await stat(input.capturePath)).mode & 0o777).toBe(0o600);
      await writeFile(input.capturePath, png());
      return reply({ ...observation, capture: geometry });
    }, new ArtifactStore(root));
    const result = await backend.observe({ target, capture: "window", maxDepth: 2, maxNodes: 10 });
    expect(result.artifact).toMatchObject({ width: 1, height: 1, mimeType: "image/png", sourceBounds: geometry.sourceBounds });
    expect((await readFile(result.artifact!.path)).equals(png())).toBe(true);
    expect(JSON.stringify(result)).not.toContain(png().toString("base64"));
    expect((await stat(root)).mode & 0o777).toBe(0o700);
    expect((await readdir(root)).some((name) => name.endsWith(".pending"))).toBe(false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("capture denial preserves observation and cleans pending storage", async () => {
  const root = await mkdtemp(join(tmpdir(), "rwa-artifacts-"));
  try {
    const backend = new MacOSDesktopBackend("/fixed/rwa-desktop", async () => reply({ ...observation, captureError: true }), new ArtifactStore(root));
    const result = await backend.observe({ target, capture: "window", maxNodes: 10, maxDepth: 2 });
    expect(result.captureError).toBe(true);
    expect(result.artifact).toBeUndefined();
    expect((await readdir(root)).filter((name) => /\.(png|pending)$/.test(name))).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("artifact expiry deletes only owned captures; malformed data is never published", async () => {
  const root = await mkdtemp(join(tmpdir(), "rwa-artifacts-"));
  try {
    const store = new ArtifactStore(root, { maxAgeMs: 100, maxTotalBytes: 8 * 1024 * 1024 });
    await writeFile(join(root, "keep.txt"), "unrelated");
    const result = await store.capture(async (path) => { await writeFile(path, png()); return { value: true, geometry }; });
    await utimes(result.artifact!.path, new Date(0), new Date(0));
    await store.cleanup();
    expect(await Bun.file(result.artifact!.path).exists()).toBe(false);
    expect(await Bun.file(join(root, "keep.txt")).exists()).toBe(true);
    await expect(store.capture(async (path) => { await writeFile(path, "bad"); return { value: true, geometry }; })).rejects.toThrow();
    expect((await readdir(root)).filter((name) => /\.(png|pending)$/.test(name))).toEqual([]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
