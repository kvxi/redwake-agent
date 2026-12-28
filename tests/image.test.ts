import { expect, test } from "bun:test";
import { png } from "./fixtures/png.ts";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG_SIGNATURE, validatePng } from "../source/tools/image.ts";
import { persistentToolResult, ToolExecutionResult } from "../source/tools/result.ts";
import { readTool } from "../source/tools/read.ts";
import { createToolContext } from "../source/tools/context.ts";

test("validates synthetic PNG dimensions and encoded integrity", () => {
  expect(validatePng(png())).toMatchObject({ width: 1, height: 1, mimeType: "image/png" });
  const corrupt = png();
  corrupt[corrupt.length - 1] = corrupt[corrupt.length - 1]! ^ 1;
  expect(() => validatePng(corrupt)).toThrow("Malformed");
  expect(() => validatePng(png().subarray(0, -12))).toThrow();
  expect(() => validatePng(png(1, 1, Buffer.from([5, 1, 2, 3, 4])))).toThrow();
  expect(() => validatePng(png(1, 1, Buffer.alloc(6)))).toThrow();
  expect(() => validatePng(png(100_000, 100_000))).toThrow("pixel budget");
});

test("explicit result wrappers serialize only metadata; ordinary JSON is unchanged", () => {
  const raw = png();
  const result = ToolExecutionResult.png(raw);
  expect(Object.keys(result)).toEqual([]);
  const serialized = persistentToolResult(result);
  expect(serialized).not.toContain(raw.toString("base64"));
  expect(serialized).toContain("not persisted");
  expect(JSON.stringify(result)).toBe(serialized);
  const ordinary = { content: [{ type: "image", data: "ordinary-json" }] };
  expect(persistentToolResult(ordinary)).toBe(JSON.stringify(ordinary));
});

test("image reads retain path tracking, reject line ranges and malformed images", async () => {
  const directory = await mkdtemp(join(tmpdir(), "rwa-images-"));
  try {
    await writeFile(join(directory, "synthetic.png"), png());
    const ctx = createToolContext({ workspaceRoot: directory });
    const result = await readTool.handler({ file_path: "synthetic.png" }, ctx);
    expect(result).toBeInstanceOf(ToolExecutionResult);
    expect(ctx.readPaths.has(join(directory, "synthetic.png"))).toBe(true);
    await expect(readTool.handler({ file_path: "synthetic.png", view_range: [1, 2] }, ctx)).rejects.toThrow("view_range");
    await writeFile(join(directory, "broken.png"), PNG_SIGNATURE);
    await expect(readTool.handler({ file_path: "broken.png" }, ctx)).rejects.toThrow();
    expect(ctx.readPaths.has(join(directory, "broken.png"))).toBe(false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
