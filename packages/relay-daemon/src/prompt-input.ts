import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandExecution, runAsAgent, shellCommand, type DaemonNodeSandboxMode } from "relay-core";
import type { WorkspaceExecution } from "./index.js";

/** Prompts are private to the execution and never stored in the work tree. */
export function stagePromptInput(
  text: string, mode: DaemonNodeSandboxMode, execution: WorkspaceExecution, cwd: string, signal?: AbortSignal,
): { path: string; prepare?: () => Promise<void>; cleanup(): void | Promise<void> } {
  signal?.throwIfAborted();
  if (mode === "none") {
    const directory = mkdtempSync(join(tmpdir(), "relay-prompt-"));
    const path = join(directory, "prompt.txt");
    const cleanup = () => rmSync(directory, { recursive: true, force: true });
    try {
      writeFileSync(path, text, { flag: "wx", mode: 0o600 });
      return { path, cleanup };
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  const writePrompt = execution.writePromptInput;
  if (!writePrompt) throw new Error("The guest does not support private prompt input.");
  const path = `/tmp/relay-prompt-${randomUUID()}.txt`;
  return {
    path,
    prepare: () => writePrompt(path, text, signal),
    async cleanup() {
      const removal = commandExecution(runAsAgent(shellCommand(["rm", "-f", "--", path]), cwd));
      const result = await execution.execStream(removal.command, removal.args, {
        signal: AbortSignal.timeout(5_000), sink: () => undefined,
      });
      if (result.exit_code !== 0) throw new Error(result.error_message || result.stderr || "Could not remove guest prompt.");
    },
  };
}
