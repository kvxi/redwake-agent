import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { ToolError } from "./context.ts";

export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_IMAGE_PIXELS = 4_000_000;
export const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
export interface ImageMetadata {
  mimeType: "image/png";
  width: number;
  height: number;
  byteCount: number;
  sha256: string;
}
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Conservative PNG subset: 8-bit grayscale/RGB/gray-alpha/RGBA, non-interlaced. */
export function validatePng(raw: Buffer): ImageMetadata {
  const invalid = () => new ToolError("Malformed or unsupported PNG; use a non-interlaced 8-bit PNG");
  if (raw.length > MAX_IMAGE_BYTES) throw new ToolError("Image exceeds 4 MiB; narrow the capture scope");
  if (!raw.subarray(0, 8).equals(PNG_SIGNATURE)) throw invalid();
  let width = 0;
  let height = 0;
  let channels = 0;
  let ended = false;
  let dataEnded = false;
  const compressed: Buffer[] = [];
  let position = 8;
  while (position < raw.length) {
    if (ended || position + 12 > raw.length) throw invalid();
    const length = raw.readUInt32BE(position);
    const end = position + 12 + length;
    if (end > raw.length) throw invalid();
    const type = raw.toString("ascii", position + 4, position + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) throw invalid();
    const data = raw.subarray(position + 8, end - 4);
    if (crc32(raw.subarray(position + 4, end - 4)) !== raw.readUInt32BE(end - 4)) throw invalid();
    if (position === 8 && type !== "IHDR") throw invalid();
    if (type === "IHDR") {
      if (position !== 8 || length !== 13) throw invalid();
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      channels = ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, number>)[data[9]!] ?? 0;
      if (!width || !height || width * height > MAX_IMAGE_PIXELS) throw new ToolError("Image exceeds pixel budget; narrow the capture scope");
      if (data[8] !== 8 || !channels || data[10] !== 0 || data[11] !== 0 || data[12] !== 0) throw invalid();
    } else if (type === "IDAT") {
      if (dataEnded) throw invalid();
      compressed.push(data);
    } else {
      if (compressed.length) dataEnded = true;
      if (type === "IEND") {
        if (length !== 0) throw invalid();
        ended = true;
      } else if (type === "PLTE") {
        if (compressed.length || !length || length % 3 !== 0 || length > 768) throw invalid();
      } else if (type[0] === type[0]!.toUpperCase()) throw invalid();
    }
    position = end;
  }
  if (!ended || !compressed.length) throw invalid();
  const stride = width * channels + 1;
  const expected = stride * height;
  let decoded: Buffer;
  try { decoded = inflateSync(Buffer.concat(compressed), { maxOutputLength: expected }); } catch { throw invalid(); }
  if (decoded.length !== expected) throw invalid();
  for (let row = 0; row < height; row++) if (decoded[row * stride]! > 4) throw invalid();
  return { mimeType: "image/png", width, height, byteCount: raw.length, sha256: createHash("sha256").update(raw).digest("hex") };
}
