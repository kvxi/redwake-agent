import { ToolExecutionResult, IMAGE_CONTEXT_LIMITS } from "../tools/result.ts";
import { MAX_IMAGE_BYTES, validatePng } from "../tools/image.ts";
import { createHash } from "node:crypto";
import Ajv from "ajv";
import Ajv2020 from "ajv/dist/2020.js";
import type { Tool, CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ToolError } from "../tools/context.ts";
import type { RuntimeTool } from "../tools/registry.ts";
import { MAX_OUTPUT_CHARS } from "../config.ts";

export function toolName(server: string, name: string): string {
  const digest = createHash("sha256").update(JSON.stringify([server, name])).digest("hex").slice(0, 12);
  const readable = `${server}_${name}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 47);
  return `mcp_${readable}_${digest}`;
}

export function normalizeResult(result: CallToolResult): unknown {
  const images: Buffer[] = [];
  let imageBytes = 0;
  let imagePixels = 0;
  const content = result.content.map((block) => {
    if (block.type === "text") return { type: "text", text: block.text };
    if (block.type === "image" && block.mimeType === "image/png" && !result.isError) {
      try {
        if (block.data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(block.data)) throw new Error();
        const bytes = Buffer.from(block.data, "base64");
        const metadata = validatePng(bytes);
        if (images.length >= IMAGE_CONTEXT_LIMITS.count || imageBytes + bytes.length > IMAGE_CONTEXT_LIMITS.bytes || imagePixels + metadata.width * metadata.height > IMAGE_CONTEXT_LIMITS.pixels) throw new Error();
        imageBytes += bytes.length;
        imagePixels += metadata.width * metadata.height;
        images.push(bytes);
        return { type: "text", text: "[Validated PNG image attached separately]" };
      } catch { return { type: "text", text: "[Invalid, unsupported, or over-budget MCP image omitted]" }; }
    }
    return { type: "text", text: `[Unsupported MCP content: ${block.type}; omitted]` };
  });
  const output = { content, ...(result.structuredContent ? { structuredContent: result.structuredContent } : {}) };
  const serialized = JSON.stringify(output);
  const bounded = serialized.length > MAX_OUTPUT_CHARS
    ? { text: serialized.slice(0, MAX_OUTPUT_CHARS), truncated: true }
    : output;
  if (result.isError) throw new ToolError(JSON.stringify(bounded));
  return images.length ? ToolExecutionResult.create(JSON.stringify(bounded).slice(0, MAX_OUTPUT_CHARS), images) : bounded;
}

export function adaptTool(server: string, tool: Tool, invoke: (input: Record<string, unknown>, signal?: AbortSignal) => Promise<CallToolResult>): RuntimeTool {
  const Validator = tool.inputSchema.$schema === "https://json-schema.org/draft/2020-12/schema" ? Ajv2020 : Ajv;
  const validate = new Validator({ strict: false, allErrors: false, validateFormats: false }).compile(tool.inputSchema);
  return {
    name: toolName(server, tool.name),
    description: `[MCP ${server}: ${tool.name}] ${tool.description ?? ""}`,
    inputSchema: tool.inputSchema,
    execute: async (input, _ctx, signal) => {
      if (!validate(input)) throw new ToolError("Invalid MCP tool arguments");
      signal?.throwIfAborted();
      return normalizeResult(await invoke(input as Record<string, unknown>, signal));
    },
  };
}
