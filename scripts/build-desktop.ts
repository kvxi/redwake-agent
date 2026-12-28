import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

// Release and local builds share the same native binary identity and deployment target.
if (process.platform === "darwin") {
  const arch = process.argv[2] ?? process.arch;
  if (arch !== "arm64" && arch !== "x64") throw new Error("Unsupported macOS helper architecture");
  const output = resolve(process.argv[3] ?? "dist/rwa-desktop");
  await mkdir(dirname(output), { recursive: true });
  const triple = `${arch === "x64" ? "x86_64" : "arm64"}-apple-macosx14.0`;
  for (const command of [
    ["/usr/bin/swiftc", "-parse-as-library", "-O", "-target", triple, resolve(import.meta.dir, "../native/desktop.swift"), "-o", output],
    ["/usr/bin/codesign", "--force", "--sign", "-", "--identifier", "com.redwake.agent.desktop", output],
    ["/usr/bin/codesign", "--verify", output],
  ]) {
    const child = Bun.spawn(command, { stdin: "ignore", stdout: "inherit", stderr: "inherit" });
    if (await child.exited !== 0) throw new Error("Native helper build/signing failed");
  }
}
