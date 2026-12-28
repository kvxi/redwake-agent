import { expect, test } from "bun:test";
import { parseArguments } from "../source/main.ts";
import { createToolContext } from "../source/tools/context.ts";
import { bashTool } from "../source/tools/bash.ts";
import { DESKTOP_MARKER } from "../source/desktop/enablement.ts";

test("desktop enablement is explicit runtime state, including resume", () => {
  expect(parseArguments(["--desktop", "./desktop"]).desktop).toBe(true);
  expect(parseArguments(["--resume", "old.jsonl"]).desktop).toBeUndefined();
  expect(createToolContext().desktopEnabled).toBe(false);
});

test("shell children get the marker only in explicitly enabled sessions", async () => {
  const original = process.env[DESKTOP_MARKER];
  process.env[DESKTOP_MARKER] = "1";
  try {
    for (const desktopEnabled of [false, true]) {
      const result = await bashTool.handler({ command: `printf '%s' "\${${DESKTOP_MARKER}:-off}"` }, createToolContext({ desktopEnabled }));
      expect(result).toMatchObject({ stdout: desktopEnabled ? "1" : "off", exit_code: 0 });
    }
  } finally {
    if (original === undefined) delete process.env[DESKTOP_MARKER];
    else process.env[DESKTOP_MARKER] = original;
  }
});

test("runtime toggling updates child propagation without restarting", async () => {
  const ctx = createToolContext();
  for (const enabled of [true, false]) {
    ctx.desktopEnabled = enabled;
    expect(await bashTool.handler({ command: `printf '%s' "\${${DESKTOP_MARKER}:-off}"` }, ctx)).toMatchObject({ stdout: enabled ? "1" : "off" });
  }
});
