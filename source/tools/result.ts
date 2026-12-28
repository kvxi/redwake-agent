import { MAX_IMAGE_BYTES, validatePng, type ImageMetadata } from "./image.ts";
import { ToolError } from "./context.ts";

export const IMAGE_CONTEXT_LIMITS = { bytes: 8 * 1024 * 1024, pixels: 8_000_000, count: 4 } as const;
export interface ImageContent { metadata: ImageMetadata; data: Buffer }
interface ResultContent { text: string; images: ImageContent[]; metadata: ImageMetadata[] }
const results = new WeakMap<object, ResultContent>();

/** Adapter-owned result: image bytes cannot enter JSON, progress, or canonical history. */
export class ToolExecutionResult {
  private constructor() {}

  static png(raw: Buffer): ToolExecutionResult { return ToolExecutionResult.create("", [raw]); }

  static create(text: string, images: readonly Buffer[]): ToolExecutionResult {
    if (text.length > 20_000 || images.length > IMAGE_CONTEXT_LIMITS.count
      || images.reduce((sum, raw) => sum + raw.length, 0) > IMAGE_CONTEXT_LIMITS.bytes
      || images.some((raw) => raw.length > MAX_IMAGE_BYTES)) throw new ToolError("Multimodal tool result exceeds its budget");
    const validated = images.map((raw) => ({ metadata: validatePng(raw), data: Buffer.from(raw) }));
    if (validated.reduce((sum, image) => sum + image.metadata.width * image.metadata.height, 0) > IMAGE_CONTEXT_LIMITS.pixels) throw new ToolError("Image pixel budget exceeded");
    const result = new ToolExecutionResult();
    results.set(result, { text, images: validated, metadata: validated.map((image) => image.metadata) });
    return result;
  }

  toJSON(): unknown {
    const result = results.get(this);
    return result ? {
      text: result.text,
      images: result.metadata,
      note: "Image pixels are not persisted. Historical replay contains metadata only; explicitly reread the file if needed.",
    } : null;
  }
}

/** Transfers ephemeral buffers exactly once; ordinary JSON cannot impersonate a wrapper. */
export function takeToolImages(output: unknown): ImageContent[] {
  if (!(output instanceof ToolExecutionResult)) return [];
  const result = results.get(output);
  if (!result) return [];
  const images = result.images;
  result.images = [];
  return images;
}

export function persistentToolResult(output: unknown): string {
  return JSON.stringify(output) ?? "null";
}
