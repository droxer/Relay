import { createHash } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import type { DaemonNodeRunCommand } from "relay-core";
import { WorkspaceRunGate } from "./workspace-run-gate.js";

const maxSnapshotBytes = 512 * 1024 * 1024;
const maxSnapshotEntries = 30_000;
const controlDirectories = new Set([".relay", ".git", ".threads", "node_modules"]);
const snapshotGates = new Map<string, WorkspaceRunGate>();

async function copyWorkspace(source: string, destination: string, signal?: AbortSignal): Promise<void> {
  const root = await realpath(source);
  let bytes = 0;
  let entries = 0;
  async function visit(from: string, to: string): Promise<void> {
    if (await realpath(from) !== from) throw new Error("Workflow workspace changed while capturing its files.");
    for (const entry of await readdir(from, { withFileTypes: true })) {
      signal?.throwIfAborted();
      if (++entries > maxSnapshotEntries) throw new Error("Workflow workspace snapshot has too many files.");
      if (entry.isSymbolicLink() || controlDirectories.has(entry.name)) continue;
      const original = join(from, entry.name);
      const target = join(to, entry.name);
      const stat = await lstat(original);
      if (stat.isDirectory()) {
        await mkdir(target);
        await visit(original, target);
      } else if (stat.isFile()) {
        const path = await realpath(original);
        const relativePath = relative(root, path);
        if (path !== original || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
          throw new Error("Workflow workspace changed while capturing its files.");
        }
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const pinned = await file.stat();
          if (!pinned.isFile() || pinned.dev !== stat.dev || pinned.ino !== stat.ino) {
            throw new Error("Workflow workspace changed while capturing its files.");
          }
          bytes += pinned.size;
          if (bytes > maxSnapshotBytes) throw new Error("Workflow workspace snapshot exceeds 512 MiB.");
          const mode = pinned.mode & 0o777;
          if (pinned.size) {
            await pipeline(
              file.createReadStream({ autoClose: false, start: 0, end: pinned.size - 1 }),
              createWriteStream(target, { flags: "wx", mode }),
              { signal },
            );
          } else {
            await writeFile(target, "", { flag: "wx", mode });
          }
        } finally {
          await file.close();
        }
      }
    }
  }
  await visit(root, destination);
}

/** Capture a shared input once. Each BoxLite guest mounts only its own copy. */
export async function prepareWorkflowWorkspace(
  stateDir: string, source: string, isolation: NonNullable<DaemonNodeRunCommand["workflowIsolation"]>,
  signal?: AbortSignal,
): Promise<{ path: string; dispose: () => Promise<void> }> {
  const root = join(stateDir, "workflow-workspaces");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const key = createHash("sha256").update(JSON.stringify(isolation)).digest("hex");
  const snapshot = join(root, key);
  const gate = snapshotGates.get(root) ?? new WorkspaceRunGate();
  snapshotGates.set(root, gate);
  await gate.run(snapshot, signal, async () => {
    const existing = await lstat(snapshot).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (existing?.isDirectory()) return;
    if (existing) throw new Error("Invalid Workflow workspace snapshot.");
    const temporary = await mkdtemp(join(root, ".snapshot-"));
    try {
      await copyWorkspace(source, temporary, signal);
      await rename(temporary, snapshot);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });
  const path = await mkdtemp(join(root, ".attempt-"));
  const dispose = () => rm(path, { recursive: true, force: true });
  try {
    await copyWorkspace(snapshot, path, signal);
    await chmod(path, 0o755);
  } catch (error) {
    await dispose();
    throw error;
  }
  return { path, dispose };
}
