import type { Tool as AnthropicTool } from "@anthropic-ai/sdk/resources/messages";
import type { FunctionTool as OpenAIFunctionTool } from "openai/resources/responses/responses";
import { zodToJsonSchema } from "zod-to-json-schema";
import { ToolError, type AnyTool, type ToolContext } from "./context.ts";
import { readTool } from "./read.ts";
import { writeTool } from "./write.ts";
import { editTool } from "./edit.ts";
import { bashTool } from "./bash.ts";
import { searchTool } from "./search.ts";
import { fetchTool } from "./fetch.ts";

/** The complete tool set, in the order presented to the model. */
export const tools: readonly AnyTool[] = [
  readTool,
  writeTool,
  editTool,
  bashTool,
  searchTool,
  fetchTool,
];

/** Provider-neutral tools; external schemas need not be converted to Zod. */
export interface RuntimeTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  execute(input: unknown, ctx: ToolContext, signal?: AbortSignal): Promise<unknown> | unknown;
}

export class ToolRegistry {
  readonly tools: readonly RuntimeTool[];
  private readonly byName: Map<string, RuntimeTool>;

  constructor(external: readonly RuntimeTool[] = []) {
    this.tools = [...tools.map((tool): RuntimeTool => {
      const inputSchema = zodToJsonSchema(tool.schema, { $refStrategy: "none" }) as Record<string, unknown>;
      delete inputSchema.$schema;
      return {
        name: tool.name, description: tool.description, inputSchema,
        execute: (input, ctx, signal) => {
          const handler = tool.handler as (input: unknown, ctx: ToolContext, signal?: AbortSignal) => unknown;
          return handler(tool.schema.parse(input), ctx, signal);
        },
      };
    }), ...external];
    this.byName = new Map();
    for (const tool of this.tools) {
      if (this.byName.has(tool.name)) throw new Error(`Duplicate tool: ${tool.name}`);
      this.byName.set(tool.name, tool);
    }
  }

  run(name: string, input: unknown, ctx: ToolContext, signal?: AbortSignal): unknown | Promise<unknown> {
    signal?.throwIfAborted();
    const tool = this.byName.get(name);
    if (!tool) throw new ToolError(`Unknown tool name: ${name}`);
    return tool.execute(input, ctx, signal);
  }

  toAnthropicTools(): AnthropicTool[] {
    return this.tools.map((tool) => ({
      name: tool.name, description: tool.description,
      input_schema: tool.inputSchema as AnthropicTool.InputSchema,
    }));
  }

  toOpenAITools(): OpenAIFunctionTool[] {
    return this.tools.map((tool) => ({
      type: "function", name: tool.name, description: tool.description,
      parameters: tool.inputSchema, strict: false,
    }));
  }
}

export const defaultRegistry = new ToolRegistry();
export function toAnthropicTools(): AnthropicTool[] { return defaultRegistry.toAnthropicTools(); }
export function toOpenAITools(): OpenAIFunctionTool[] { return defaultRegistry.toOpenAITools(); }
export function runTool(name: string, input: unknown, ctx: ToolContext, signal?: AbortSignal): unknown | Promise<unknown> {
  return defaultRegistry.run(name, input, ctx, signal);
}
