import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { prepareWorkflowWorkspace, WorkflowSnapshotCleanup } from "../src/workflow-snapshot.js";

test("parallel attempts share a capture and cannot change the source or each other's inputs", async t => {
  const directory = await mkdtemp(join(tmpdir(), "relay-workflow-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, "project");
  const daemonState = join(directory, "state");
  await mkdir(source);
  await mkdir(join(source, ".relay"));
  await writeFile(join(source, ".relay", "control"), "private control file");
  await writeFile(join(directory, "outside"), "outside the workspace");
  await symlink(join(directory, "outside"), join(source, "link"));
  await writeFile(join(source, "data"), "initial");
  const isolation = { workflowRunId: "one-task", snapshot: "investigation" } as const;
  const [first, second] = await Promise.all([
    prepareWorkflowWorkspace(daemonState, source, isolation),
    prepareWorkflowWorkspace(daemonState, source, isolation),
  ]);
  assert.notEqual(first.path, second.path);
  await writeFile(join(first.path, "data"), "first attempt");
  assert.equal(await readFile(join(second.path, "data"), "utf8"), "initial");
  assert.equal(await readFile(join(source, "data"), "utf8"), "initial");
  await assert.rejects(readFile(join(first.path, "link")), { code: "ENOENT" });
  await assert.rejects(readFile(join(first.path, ".relay", "control")), { code: "ENOENT" });
  await Promise.all([first.dispose(), second.dispose()]);

  await writeFile(join(source, "data"), "synthesis result");
  const retry = await prepareWorkflowWorkspace(daemonState, source, isolation);
  const review = await prepareWorkflowWorkspace(daemonState, source, {
    workflowRunId: isolation.workflowRunId, snapshot: "review", revision: "synthesis-1",
  });
  assert.equal(await readFile(join(retry.path, "data"), "utf8"), "initial");
  assert.equal(await readFile(join(review.path, "data"), "utf8"), "synthesis result");
  await Promise.all([retry.dispose(), review.dispose()]);
});

test("only confirmed, submitted parents release snapshots, even after restart", async t => {
  const directory = await mkdtemp(join(tmpdir(), "relay-workflow-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, "source");
  const state = join(directory, "state");
  await mkdir(source);
  await writeFile(join(source, "data"), "original");
  const first = "12345678-1234-1234-1234-123456789abc";
  const second = "12345678-1234-1234-1234-123456789def";
  const isolation = { workflowRunId: "one", snapshot: "investigation" } as const;
  const legacy = await prepareWorkflowWorkspace(state, source, isolation);
  await legacy.dispose();
  await writeFile(join(source, "data"), "updated");
  const attempt = await prepareWorkflowWorkspace(state, source, { ...isolation, parentRequestId: first });
  assert.equal(await readFile(join(attempt.path, "data"), "utf8"), "original");
  await attempt.dispose();
  const sibling = await prepareWorkflowWorkspace(state, source, {
    ...isolation, workflowRunId: "two", parentRequestId: second,
  });
  await sibling.dispose();
  const cleanup = new WorkflowSnapshotCleanup(state);
  await cleanup.refresh([], undefined);
  assert.deepEqual(cleanup.candidates().sort(), [first, second]);
  await cleanup.refresh([first], [first, second, "../source"]);
  assert.deepEqual(await readdir(join(state, "workflow-workspaces")), [second]);
  assert.equal(await readFile(join(source, "data"), "utf8"), "updated");
  await cleanup.refresh([second], [second]);
  assert.deepEqual(cleanup.candidates(), []);
  await assert.rejects(prepareWorkflowWorkspace(state, source, { ...isolation, parentRequestId: ".." }));
});
