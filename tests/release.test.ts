import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
const publishStep = workflow.split("      - name: Publish GitHub Release\n")[1];
const script = publishStep?.split("        run: |\n")[1]?.replace(/^          /gm, "");

for (const tag of ["v1.1.0-beta.1", "v1.1.0-rc.1", "v1.1.0"]) {
  for (const existing of [false, true]) {
    test(`release workflow: ${tag}, existing=${existing}`, async () => {
      expect(script).toBeDefined();
      // Execute the actual publishing shell with an offline gh stub. No assets,
      // credentials, network access, or repository mutations are needed.
      const child = Bun.spawn(["bash", "-c", `
        gh() {
          if [[ "$2" == "view" ]]; then return "$RELEASE_VIEW_STATUS"; fi
          printf '%s\\n' "$*"
        }
        ${script}
      `], {
        env: { PATH: process.env.PATH, GITHUB_REF_NAME: tag, RELEASE_VIEW_STATUS: existing ? "0" : "1" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(stderr).toBe("");
      expect(exitCode).toBe(0);
      expect(stdout).toContain(`release ${existing ? "upload" : "create"} ${tag}`);
      if (tag.includes("-")) {
        expect(stdout).toContain("--prerelease --latest=false");
        if (existing) expect(stdout).toContain(`release edit ${tag} --prerelease --latest=false`);
      } else {
        expect(stdout).not.toContain("--prerelease");
        expect(stdout).not.toContain("--latest=false");
        expect(stdout).not.toContain("release edit");
      }
      if (!existing) expect(stdout).toContain("--generate-notes --verify-tag");
    });
  }
}
