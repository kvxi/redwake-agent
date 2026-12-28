import { expect, test } from "bun:test";
import type Anthropic from "@anthropic-ai/sdk";
import type OpenAI from "openai";
import { AnthropicAgent } from "../source/agent/anthropic.ts";
import { OpenAIAgent } from "../source/agent/openai.ts";
import { CodexAgent } from "../source/agent/codex.ts";
import type { CodexTransport } from "../source/codex/transport.ts";
import { ConversationState } from "../source/session/conversation-state.ts";
import { ToolRegistry } from "../source/tools/registry.ts";
import { ToolExecutionResult, takeToolImages } from "../source/tools/result.ts";
import { normalizeResult } from "../source/mcp/tools.ts";
import { toAnthropicHistory } from "../source/agent/history.ts";
import { png } from "./fixtures/png.ts";

const pixels = png().toString("base64");
function registry() {
  return new ToolRegistry([{ name: "synthetic_image", description: "Offline synthetic PNG", inputSchema: { type: "object" }, execute: () => ToolExecutionResult.png(png()) }]);
}
function message(content: unknown[]) {
  return { id: "message", type: "message", role: "assistant", model: "test", content, stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } };
}
function anthropicCall(index: number) { return { type: "tool_use", id: `image-${index}`, name: "synthetic_image", input: {} }; }
function openaiCall() { return { type: "function_call", call_id: "image-1", id: "call-1", name: "synthetic_image", arguments: "{}" }; }

for (const enabled of [false, true]) {
  test(`Anthropic image wire contract, explicit opt-in=${enabled}, metadata-only history`, async () => {
    const requests: Anthropic.MessageCreateParamsNonStreaming[] = [];
    const client = { messages: { create: async (params: Anthropic.MessageCreateParamsNonStreaming) => {
      requests.push(structuredClone(params));
      return message(requests.length === 1 ? [anthropicCall(1)] : []);
    } } } as unknown as Anthropic;
    const conversation = new ConversationState();
    const progress: unknown[] = [];
    const agent = new AnthropicAgent({ client, imageInput: enabled, registry: registry(), conversation, progress: (event) => progress.push(event) });
    await agent.runTurn("inspect synthetic image");
    const blocks = requests[1]!.messages.at(-1)!.content as Anthropic.ToolResultBlockParam[];
    if (enabled) {
      expect(blocks[0]!.content).toEqual([
        { type: "text", text: expect.any(String) },
        { type: "image", source: { type: "base64", media_type: "image/png", data: pixels } },
      ]);
    } else expect(blocks[0]!.content).toContain("No pixels were sent");
    expect(JSON.stringify(conversation.events)).not.toContain(pixels);
    expect(JSON.stringify(progress)).not.toContain(pixels);
    expect(JSON.stringify(toAnthropicHistory(conversation.snapshot()))).not.toContain(pixels);
    await agent.createMessage();
    expect(JSON.stringify(requests.at(-1))).not.toContain(pixels);
  });

  test(`OpenAI Responses image wire contract, explicit opt-in=${enabled}`, async () => {
    const requests: Array<{ input: unknown[] }> = [];
    const client = { responses: { create: async (params: { input: unknown[] }) => {
      requests.push(structuredClone(params));
      return { id: "response", output: requests.length === 1 ? [openaiCall()] : [], output_text: "" };
    } } } as unknown as OpenAI;
    const conversation = new ConversationState();
    const agent = new OpenAIAgent({ client, imageInput: enabled, registry: registry(), conversation });
    await agent.runTurn("inspect synthetic image");
    const item = requests[1]!.input.at(-1) as { type: string; call_id: string; output: unknown };
    expect(item.type).toBe("function_call_output");
    expect(item.call_id).toBe("image-1");
    if (enabled) expect(item.output).toEqual([
      { type: "input_text", text: expect.any(String) },
      { type: "input_image", image_url: `data:image/png;base64,${pixels}`, detail: "auto" },
    ]);
    else expect(item.output).toContain("No pixels were sent");
    expect(JSON.stringify(conversation.events)).not.toContain(pixels);
    await agent.createResponse();
    expect(JSON.stringify(requests.at(-1))).not.toContain(pixels);
  });
}

test("image count budget evicts oldest results without changing tool ordering", async () => {
  const requests: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const client = { messages: { create: async (params: Anthropic.MessageCreateParamsNonStreaming) => {
    requests.push(structuredClone(params));
    return message(requests.length <= 5 ? [anthropicCall(requests.length)] : []);
  } } } as unknown as Anthropic;
  const agent = new AnthropicAgent({ client, imageInput: true, registry: registry() });
  await agent.runTurn("five synthetic images");
  const last = JSON.stringify(requests[5]);
  expect(last.split(pixels).length - 1).toBe(4);
  expect(last).toContain("Image payload evicted");
  for (let index = 1; index <= 5; index++) expect(last).toContain(`image-${index}`);
});

test("provider failure releases image payloads without reexecuting the tool", async () => {
  let calls = 0;
  const requests: string[] = [];
  const client = { messages: { create: async (params: unknown) => {
    requests.push(JSON.stringify(params));
    if (++calls === 1) return message([anthropicCall(1)]);
    if (calls === 2) throw new Error("offline failure");
    return message([]);
  } } } as unknown as Anthropic;
  const agent = new AnthropicAgent({ client, imageInput: true, registry: registry() });
  await expect(agent.runTurn("synthetic image")).rejects.toThrow("offline failure");
  expect(requests[1]).toContain(pixels);
  await agent.createMessage();
  expect(requests[2]).not.toContain(pixels);
});

test("Codex remains metadata-only even with experimental image opt-in", async () => {
  const requests: string[] = [];
  const transport = { createResponse: async (request: unknown) => {
    requests.push(JSON.stringify(request));
    return { id: "response", status: "completed", output: requests.length === 1 ? [openaiCall()] : [], outputText: "", reasoningSummaries: [] };
  } } as unknown as CodexTransport;
  await new CodexAgent({ transport, imageInput: true, registry: registry() }).runTurn("synthetic image");
  expect(requests[1]).toContain("No pixels were sent");
  expect(requests.join("")).not.toContain(pixels);
});

test("MCP PNG uses the shared validation path and transfers payload only once", () => {
  const result = normalizeResult({ content: [{ type: "image", mimeType: "image/png", data: pixels }, { type: "text", text: "synthetic" }] });
  expect(result).toBeInstanceOf(ToolExecutionResult);
  expect(JSON.stringify(result)).not.toContain(pixels);
  expect(takeToolImages(result)).toHaveLength(1);
  expect(takeToolImages(result)).toHaveLength(0);
  expect(() => normalizeResult({ isError: true, content: [{ type: "image", mimeType: "image/png", data: pixels }] })).toThrow();
});

test("interruption clears active image payloads", async () => {
  const controller = new AbortController();
  const requests: string[] = [];
  const client = { messages: { create: async (params: unknown) => {
    requests.push(JSON.stringify(params));
    if (requests.length === 1) return message([anthropicCall(1)]);
    if (requests.length === 2) controller.abort();
    return message([]);
  } } } as unknown as Anthropic;
  const conversation = new ConversationState();
  const agent = new AnthropicAgent({ client, imageInput: true, registry: registry(), conversation });
  await expect(agent.runTurn("synthetic", controller.signal)).rejects.toThrow();
  expect(requests[1]).toContain(pixels);
  await agent.createMessage();
  expect(requests[2]).not.toContain(pixels);
  expect(conversation.events.at(-1)).toEqual({ type: "turn_interrupted" });
});
