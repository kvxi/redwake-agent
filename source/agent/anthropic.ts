import type { ImageContent } from "../tools/result.ts";
import Anthropic from "@anthropic-ai/sdk";
import type {
  Message,
  MessageParam,
  ToolResultBlockParam,
} from "@anthropic-ai/sdk/resources/messages";
import { MAX_TOKENS, MODEL } from "../config.ts";
import {
  AgentBase,
  type AgentBaseOptions,
  type NormalizedToolCall,
} from "./base.ts";
import { buildSystemPrompt, type BuiltSystemPrompt } from "./system-prompt.ts";
import { toAnthropicHistory } from "./history.ts";

export interface AnthropicAgentOptions extends AgentBaseOptions {
  client?: Anthropic;
  model?: string;
  apiKey?: string;
}

export function textFromMessage(message: Message): string {
  return message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

export class AnthropicAgent extends AgentBase<Message, ToolResultBlockParam> {
  private readonly client: Anthropic;
  private readonly model: string;
  private readonly anthropicTools = this.registry.toAnthropicTools();
  private readonly messages: MessageParam[];

  constructor(options: AnthropicAgentOptions = {}) {
    super(options);
    this.client = options.client ?? new Anthropic({ apiKey: options.apiKey });
    this.model = options.model ?? MODEL;
    // Roughly 150k tokens, leaving room for system, tools, and output.
    this.messages = toAnthropicHistory(this.conversation.snapshot(600_000));
  }

  private systemBlocks(prompt: BuiltSystemPrompt): Anthropic.TextBlockParam[] {
    if (prompt.repoMap) {
      return [
        { type: "text", text: prompt.prefix },
        { type: "text", text: prompt.repoMap, cache_control: { type: "ephemeral" } },
      ];
    }
    return [{ type: "text", text: prompt.prefix, cache_control: { type: "ephemeral" } }];
  }

  private messageParams(system?: string): Anthropic.MessageCreateParamsNonStreaming {
    return {
      model: this.model,
      max_tokens: MAX_TOKENS,
      messages: this.messages,
      system: system ?? (this.systemPrompt ? this.systemBlocks(this.systemPrompt) : buildSystemPrompt({ cwd: this.workspaceRoot })),
      tools: this.anthropicTools,
    };
  }

  createMessage(system?: string, signal?: AbortSignal): Promise<Message> {
    return this.client.messages.create(this.messageParams(system), { signal });
  }

  protected appendUser(userMessage: string): void {
    this.messages.push({ role: "user", content: userMessage });
  }

  protected request(signal?: AbortSignal): Promise<Message> {
    // Keep compatibility with lightweight clients that implement only create().
    if (typeof this.client.messages.stream !== "function") return this.createMessage(undefined, signal);
    const stream = this.client.messages.stream(this.messageParams(), { signal });
    stream.on("text", (delta) => this.emitTextDelta(delta));
    return stream.finalMessage();
  }

  protected remember(message: Message): void {
    this.messages.push({ role: "assistant", content: message.content });
  }

  protected responseText(message: Message): string {
    return textFromMessage(message);
  }

  protected *toolCalls(message: Message): Iterable<NormalizedToolCall> {
    for (const block of message.content) {
      if (block.type !== "tool_use") continue;
      yield {
        id: block.id,
        name: block.name,
        input: block.input,
      };
    }
  }

  protected encodeToolResult(
    call: NormalizedToolCall,
    content: string,
    isError: boolean,
    images: readonly ImageContent[] = [],
  ): ToolResultBlockParam {
    return {
      type: "tool_result",
      tool_use_id: call.id,
      content: images.length ? [
        { type: "text", text: content },
        ...images.map((image): Anthropic.ImageBlockParam => ({ type: "image", source: { type: "base64", media_type: "image/png", data: image.data.toString("base64") } })),
      ] : content,
      is_error: isError,
    };
  }

  protected acceptsImages(): boolean { return this.imageInput; }
  protected stripToolResultImages(result: ToolResultBlockParam, metadata: string): void { result.content = metadata; }

  protected appendToolResults(results: ToolResultBlockParam[]): void {
    this.messages.push({ role: "user", content: results });
  }

  async runTools(message: Message): Promise<ToolResultBlockParam[]> {
    return this.executeToolCalls(this.toolCalls(message));
  }
}
