import { constants } from "node:fs";
import { lstat, open, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { ARTIFACTS_ROOT, ensurePrivateDirectory } from "../paths.ts";
import { MAX_IMAGE_BYTES, validatePng, type ImageMetadata } from "../tools/image.ts";
import { DesktopError } from "./types.ts";
import { SqliteDesktopLock } from "./lock.ts";

export interface CaptureGeometry {
  mode: "window";
  sourceBounds: { x: number; y: number; width: number; height: number };
  width: number;
  height: number;
  coordinateSpace: "desktop-logical-top-left";
  scaleX: number;
  scaleY: number;
}
export interface CaptureArtifact extends ImageMetadata, CaptureGeometry { path: string }
const ownedName = /^[0-9a-f-]{36}\.(png|pending)$/;

/** Only this class creates capture paths; model-supplied output paths are never accepted. */
export class ArtifactStore {
  constructor(
    private readonly root = ARTIFACTS_ROOT,
    private readonly limits = { maxAgeMs: 60 * 60_000, maxTotalBytes: 64 * 1024 * 1024 },
    private readonly now = Date.now,
  ) {}

  private async prepare(): Promise<void> {
    ensurePrivateDirectory(this.root);
    const info = await lstat(this.root);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new DesktopError("execution", "Invalid artifact directory");
  }

  private async prune(reserve = 0): Promise<void> {
    const files: Array<{ path: string; size: number; modified: number }> = [];
    for (const name of await readdir(this.root)) {
      if (!ownedName.test(name)) continue;
      const path = join(this.root, name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink()) continue;
      if (name.endsWith(".pending") || this.now() - info.mtimeMs > this.limits.maxAgeMs) await unlink(path);
      else files.push({ path, size: info.size, modified: info.mtimeMs });
    }
    let bytes = files.reduce((sum, file) => sum + file.size, reserve);
    for (const file of files.sort((a, b) => a.modified - b.modified || a.path.localeCompare(b.path))) {
      if (bytes <= this.limits.maxTotalBytes) break;
      await unlink(file.path);
      bytes -= file.size;
    }
    if (bytes > this.limits.maxTotalBytes) throw new DesktopError("capability", "Artifact storage budget is too small for this capture");
  }

  async capture<T>(
    produce: (privatePath: string) => Promise<{ value: T; geometry?: CaptureGeometry }>,
  ): Promise<{ value: T; artifact?: CaptureArtifact }> {
    await this.prepare();
    const release = new SqliteDesktopLock(this.root).acquire();
    const id = crypto.randomUUID();
    const temporary = join(this.root, `${id}.pending`);
    try {
      // Serialized across capture writers; pending files here are from dead owners.
      await this.prune(MAX_IMAGE_BYTES);
      const file = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
      await file.close();
      const { value, geometry } = await produce(temporary);
      if (!geometry) return { value };
      const input = await open(temporary, constants.O_RDONLY | constants.O_NOFOLLOW);
      let metadata: ImageMetadata;
      try {
        const stat = await input.stat();
        if (!stat.isFile() || stat.size > MAX_IMAGE_BYTES || (stat.mode & 0o777) !== 0o600) throw new DesktopError("execution", "Invalid capture artifact");
        metadata = validatePng(await input.readFile());
      } finally { await input.close(); }
      if (metadata.width !== geometry.width || metadata.height !== geometry.height
        || Math.abs(geometry.scaleX * geometry.sourceBounds.width - metadata.width) > 0.001
        || Math.abs(geometry.scaleY * geometry.sourceBounds.height - metadata.height) > 0.001) {
        throw new DesktopError("execution", "Capture geometry does not match image dimensions");
      }
      const path = join(this.root, `${id}.png`);
      await rename(temporary, path);
      return { value, artifact: { ...metadata, ...geometry, path } };
    } finally {
      try { await unlink(temporary); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      finally { release(); }
    }
  }

  async cleanup(): Promise<void> {
    await this.prepare();
    const release = new SqliteDesktopLock(this.root).acquire();
    try { await this.prune(); } finally { release(); }
  }
}
