import { spawn } from "node:child_process";
import { resolve as resolvePath } from "node:path";

export interface CommandOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  graceMs?: number;
  maxOutputBytes?: number;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  exit_code: number;
  interrupted?: "cancelled" | "timeout";
  outcome?: "unknown";
  output_truncated?: boolean;
}

/** POSIX process groups include ordinary descendants, not processes that deliberately detach. */
export async function runCommand(command: string, options: CommandOptions): Promise<CommandResult> {
  return runExecutable("/bin/sh", ["-c", command], options);
}

/** Spawn a fixed executable without shell interpolation; input travels over stdin. */
export async function runExecutable(executable: string, args: readonly string[], options: CommandOptions): Promise<CommandResult> {
  options.signal?.throwIfAborted();
  const timeoutMs = options.timeoutMs ?? 300_000;
  const graceMs = options.graceMs ?? 500;
  const limit = options.maxOutputBytes ?? 20_000;
  for (const value of [timeoutMs, graceMs, limit]) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error("Invalid subprocess limit");
  }
  return new Promise((resolve, reject) => {
    const grouped = process.platform !== "win32";
    const child = spawn(executable, [...args], {
      cwd: options.cwd, detached: grouped, stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...options.env, PWD: resolvePath(options.cwd) },
    });
    child.stdin.on("error", () => {}); // Early native rejection may close stdin.
    child.stdin.end(options.input);
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let bytes = 0;
    let truncated = false;
    let interrupted: CommandResult["interrupted"];
    let settled = false;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const collect = (chunks: Buffer[], data: Buffer) => {
      const keep = Math.min(data.length, limit - bytes);
      if (keep) chunks.push(Buffer.from(data.subarray(0, keep)));
      bytes += keep;
      if (keep < data.length) truncated = true;
    };
    child.stdout.on("data", (data: Buffer) => collect(stdout, data));
    child.stderr.on("data", (data: Buffer) => collect(stderr, data));
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (grouped && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        // Already exited or inaccessible. Never infer that a mutation was undone.
      }
    };
    const cleanup = () => {
      clearTimeout(deadline);
      clearTimeout(escalation);
      options.signal?.removeEventListener("abort", cancel);
    };
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        exit_code: code ?? -1,
        ...(truncated ? { output_truncated: true } : {}),
        ...(interrupted ? { interrupted, outcome: "unknown" as const } : {}),
      });
    };
    const stop = (reason: NonNullable<CommandResult["interrupted"]>) => {
      if (settled || interrupted) return;
      interrupted = reason;
      kill("SIGTERM");
      // Keep the grace timer even if the shell exits: descendants may ignore TERM.
      escalation = setTimeout(() => {
        kill("SIGKILL");
        finish(child.exitCode);
      }, graceMs);
    };
    const cancel = () => stop("cancelled");
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });
    child.on("close", (code) => {
      if (!interrupted) finish(code);
    });
    deadline = setTimeout(() => stop("timeout"), timeoutMs);
    options.signal?.addEventListener("abort", cancel, { once: true });
    if (options.signal?.aborted) cancel();
  });
}
