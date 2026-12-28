import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "../source/tools/subprocess.ts";
import { createToolContext } from "../source/tools/context.ts";
import { ToolRegistry } from "../source/tools/registry.ts";

const cwd = process.cwd();

describe("cancellable subprocess execution", () => {
  test("preserves ordinary shell results", async () => {
    expect(await runCommand("printf hello; printf error >&2; exit 7", { cwd })).toEqual({
      stdout: "hello", stderr: "error", exit_code: 7,
    });
  });

  test("bounds aggregate output while draining pipes", async () => {
    const result = await runCommand("yes x | head -c 100000; yes y | head -c 100000 >&2", {
      cwd, maxOutputBytes: 100,
    });
    expect(result.stdout.length + result.stderr.length).toBe(100);
    expect(result.output_truncated).toBe(true);
    expect(result.exit_code).toBe(0);
  });

  test("pre-aborted calls do not launch", async () => {
    const signal = AbortSignal.abort();
    await expect(runCommand("exit 0", { cwd, signal })).rejects.toThrow();
    expect(() => new ToolRegistry().run("bash", { command: "exit 0" }, createToolContext(), signal)).toThrow();
  });

  test("registry forwards cancellation to built-in shell", async () => {
    const controller = new AbortController();
    const pending = new ToolRegistry().run("bash", { command: "sleep 30" }, createToolContext(), controller.signal);
    controller.abort();
    expect(await pending).toMatchObject({ interrupted: "cancelled", outcome: "unknown" });
  });

  test("deadlines do not masquerade as clean failures", async () => {
    const result = await runCommand("sleep 30", { cwd, timeoutMs: 30, graceMs: 30 });
    expect(result).toMatchObject({ interrupted: "timeout", outcome: "unknown" });
  });

  test("escalates for descendants even after their parent exits", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rwa-subprocess-"));
    try {
      const result = await runCommand("(trap '' TERM; sleep 1; printf leaked > leaked) & exit 0", {
        cwd: dir, timeoutMs: 50, graceMs: 50,
      });
      expect(result.interrupted).toBe("timeout");
      await Bun.sleep(1100);
      expect(await Bun.file(join(dir, "leaked")).exists()).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a completed side effect before interruption remains uncertain", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rwa-subprocess-"));
    try {
      const result = await runCommand("printf done > marker; sleep 30", {
        cwd: dir, timeoutMs: 100, graceMs: 30,
      });
      expect(await readFile(join(dir, "marker"), "utf8")).toBe("done");
      expect(result.outcome).toBe("unknown");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("launch failure rejects without waiting for the deadline", async () => {
    await expect(runCommand("exit 0", { cwd: "/nonexistent-rwa-test-directory" })).rejects.toThrow();
  });
});
