import { desktopChildEnvironment } from "../desktop/enablement.ts";
import { z } from "zod";
import { defineTool } from "./context.ts";
import { runCommand } from "./subprocess.ts";

const schema = z.object({
  command: z.string(),
});

export const bashTool = defineTool({
  name: "bash",
  description: "Run a shell command and return stdout, stderr, and exit code. Output is bounded to 20,000 bytes; deadline is five minutes. Interrupted commands have unknown outcomes: inspect state before retrying mutations.",
  schema,
  handler: ({ command }, ctx, signal) => runCommand(command, {
    cwd: ctx.workspaceRoot,
    signal,
    env: desktopChildEnvironment(ctx.desktopEnabled === true),
  }),
});
