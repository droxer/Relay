import type { RelayTaskListItem } from "../types.js";
import { taskRef } from "./taskRef.ts";
import type { MentionCandidate } from "./mentions.ts";

export type TaskIndex = ReadonlyMap<string, RelayTaskListItem>;

export function projectTaskIndex(projectId: string, tasks: readonly RelayTaskListItem[]): TaskIndex {
  const index = new Map<string, RelayTaskListItem>();
  for (const task of tasks) {
    if (task.projectId === projectId && !task.isRoutine && !task.deletedAt && task.number != null) {
      index.set(taskRef(task), task);
    }
  }
  return index;
}

// A space closes a heading marker. Skip URL fragments and open code spans.
export function taskQuery(text: string, caret: number) {
  const prefix = text.slice(0, caret);
  const match = /(?<![\w/#])#([^#@\s]*)$/u.exec(prefix);
  if (!match || prefix.split("```").length % 2 === 0) return null;
  const line = prefix.slice(prefix.lastIndexOf("\n") + 1);
  if (line.split("`").length % 2 === 0) return null;
  return { start: match.index, query: match[1], task: true };
}

export function taskMatches(index: TaskIndex, query: string): MentionCandidate[] {
  const needle = query.toLowerCase();
  const rows: MentionCandidate[] = [];
  const exact = index.get(`#${needle}`);
  function add(task: RelayTaskListItem) {
    rows.push({ id: task.id, displayName: taskLabel(task), eligible: true, task });
  }
  if (exact) add(exact);
  for (const [ref, task] of index) {
    if (task !== exact && (ref.startsWith(`#${needle}`) || task.title.toLowerCase().includes(needle))) add(task);
    if (rows.length >= 30) break;
  }
  return rows;
}

function taskLabel(task: RelayTaskListItem) {
  return `${taskRef(task)} ${task.title.replace(/\s+/g, " ").trim()}`;
}

// Numbers are never reused within a project. Keep the original prose after a
// rename, linking just the number when the current title no longer matches.
export function taskRanges(text: string, index: TaskIndex) {
  const ranges = [];
  const pattern = /(?<![\w/#])#[1-9]\d*(?!\w)/gu;
  let match;
  while ((match = pattern.exec(text))) {
    const task = index.get(match[0]);
    if (!task) continue;
    const start = match.index;
    const label = taskLabel(task);
    if (text.startsWith(label, start)) pattern.lastIndex = start + label.length;
    ranges.push({ start, end: pattern.lastIndex, task });
  }
  return ranges;
}
