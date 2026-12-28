import { Database } from "bun:sqlite";
import { closeSync, constants, lstatSync, openSync } from "node:fs";
import { join } from "node:path";
import { ensurePrivateDirectory, STATE_ROOT } from "../paths.ts";
import { DesktopError } from "./types.ts";

export interface DesktopLock {
  acquire(): () => void;
}

/** SQLite's OS-backed write lock is released on process death; no PID/staleness heuristic. */
export class SqliteDesktopLock implements DesktopLock {
  constructor(private readonly directory = STATE_ROOT) {}
  acquire(): () => void {
    ensurePrivateDirectory(this.directory);
    const path = join(this.directory, "desktop-lock.sqlite");
    const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    closeSync(fd);
    const stat = lstatSync(path);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) {
      throw new DesktopError("execution", "Desktop lock must be a private, user-owned regular file");
    }
    const db = new Database(path);
    try {
      db.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
    } catch (error) {
      db.close();
      if ((error as { code?: string }).code === "SQLITE_BUSY") throw new DesktopError("busy", "Another desktop operation is running");
      throw new DesktopError("execution", "Desktop execution lock is unavailable");
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      try { db.exec("ROLLBACK"); } finally { db.close(); }
    };
  }
}
