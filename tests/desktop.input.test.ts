import { expect, test } from "bun:test";
import { actionSchema } from "../source/desktop/types.ts";
import { MacOSDesktopBackend } from "../source/desktop/macos.ts";
import { DesktopService } from "../source/desktop/service.ts";

const target = { schemaVersion: 1 as const, pid: 123, bundleId: "test.app", processStart: "1", windowId: 4 };
const base = { target, observationId: "observed" };
const pointer = { ...base, coordinateSpace: "window-logical", expectedBounds: { x: -200, y: 10, width: 100, height: 100 }, point: { x: 10, y: 20 } };

test("input schemas require explicit coordinate space and geometry", () => {
  expect(actionSchema.parse({ type: "click", ...pointer }).type).toBe("click");
  expect(() => actionSchema.parse({ type: "click", ...base, point: { x: 1, y: 1 } })).toThrow();
  expect(() => actionSchema.parse({ type: "click", ...pointer, coordinateSpace: "pixels" })).toThrow();
  expect(() => actionSchema.parse({ type: "drag", ...pointer, to: { x: 20, y: 20 }, durationMs: 2001 })).toThrow();
  expect(() => actionSchema.parse({ type: "scroll", ...pointer, deltaX: 0, deltaY: 1001 })).toThrow();
  expect(() => actionSchema.parse({ type: "key", ...base, key: "Enter", modifiers: ["Control", "Control"] })).toThrow();
  expect(actionSchema.parse({ type: "key", ...base, key: "Enter", modifiers: ["Control", "Command"] })).toMatchObject({ modifiers: ["Control", "Command"] });
});

test("Unicode text is passed as stdin data without interpolation or result echo", async () => {
  const text = 'Synthetic: é日本語🌊 " ; $(not-a-command)';
  const backend = new MacOSDesktopBackend("/fixed/helper", async (_executable, args, options) => {
    expect(args).toEqual([]);
    expect(JSON.parse(options.input!).request.text).toBe(text);
    return { stdout: '{"schemaVersion":1,"result":{"status":"unknown","code":"execution"}}', stderr: "", exit_code: 0 };
  });
  const result = await backend.executeAction({ type: "typeText", ...base, selector: { role: "AXTextArea", identifier: "synthetic" }, text });
  expect(result.status).toBe("unknown");
  expect(JSON.stringify(result)).not.toContain(text);
});

test("unacknowledged pointer input stops a batch without replay", async () => {
  let actions = 0;
  let released = false;
  const backend = new MacOSDesktopBackend("/fixed/helper", async (_executable, _args, options) => {
    const input = JSON.parse(options.input!);
    const result = input.command === "doctor"
      ? { platform: "darwin", backend: "native-macos-v1", permissions: { accessibility: "granted", screenRecording: "unknown" }, capabilities: ["click"], limitations: [] }
      : (actions++, { status: "unknown", code: "execution" });
    return { stdout: JSON.stringify({ schemaVersion: 1, result }), stderr: "", exit_code: 0 };
  });
  const service = new DesktopService(backend, { acquire: () => () => { released = true; } });
  const result = await service.act({ actions: [{ type: "click", ...pointer }, { type: "click", ...pointer }] });
  expect(result.actions).toEqual([{ status: "unknown", code: "execution" }, { status: "not_started" }]);
  expect(actions).toBe(1);
  expect(released).toBe(true);
});
