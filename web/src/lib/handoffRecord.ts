import type { TFunction } from "i18next";
import type { RelaySession } from "../types.js";

/**
 * A thread's handoff record — `HANDOFF.md` and any historical `HANDOFF.json`
 * beside it — as the backend reports it.
 *
 * Two sources, never merged: `snapshot` is what this thread's runs reported
 * (persisted artifact bytes), `live` is what the thread's Computer holds right
 * now. Historical JSON is displayed only as raw text.
 */
export type HandoffRecordFileStatus =
  | "recorded"
  | "missing"
  | "unavailable"
  | "invalid"
  | "stale"
  | "binary"
  | "denied"
  | "offline"
  | "unsupported"
  | "not-created";

export type HandoffRecordFile = {
  status: HandoffRecordFileStatus | string;
  path?: string | null;
  artifactId?: string | null;
  runId?: string | null;
  createdAt?: string | null;
  sha256?: string | null;
  bytes?: number;
  content?: string | null;
  truncated?: boolean;
};

export type HandoffRecordLive = {
  status: string;
  notes: HandoffRecordFile | null;
  checkpoint: HandoffRecordFile | null;
};

export type HandoffRecord = {
  sessionId: string;
  scope: "thread" | "automation";
  recordsId: string;
  paths: { notes: string[]; checkpoint: string[] };
  notes: HandoffRecordFile;
  checkpoint: HandoffRecordFile;
  latestRun?: { id?: string; assignmentId?: string; agentId?: string; status?: string; startedAt?: string } | null;
  live: HandoffRecordLive | null;
};

/** What the person must be told before reading the record as current. */
export type RecordFreshness = "current" | "missing" | "partial" | "unreadable";

export function recordFreshness(record: HandoffRecord | undefined): RecordFreshness {
  if (!record) return "missing";
  const { notes, checkpoint } = record;
  if (notes.content) return "current";
  if (checkpoint.content) return "partial";
  return notes.status === "missing" && checkpoint.status === "missing" ? "missing" : "unreadable";
}

/**
 * The agent that currently owns this thread's record: the newest run that
 * names a logical agent. Addressing anyone else would route the request to a
 * different agent than the one that wrote the record.
 */
export function recordOwnerAgentId(session: RelaySession | undefined): string | undefined {
  const runs = session?.agentRuns ?? [];
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    const agentId = runs[index]?.logicalAgentId;
    if (agentId) return agentId;
  }
  return undefined;
}

/** The editable request a person sends to have the record updated. */
export function recordUpdateRequest(record: HandoffRecord | undefined, t: TFunction): string {
  const notes = record?.paths.notes[0] ?? "HANDOFF.md";
  return `${t("handoff_record.request_intro")}\n- ${notes}\n\n${t("handoff_record.request_prompt")}\n`;
}

/** Whether the record a request was written against is still the one on file. */
export function recordIsSameRevision(before: HandoffRecord | undefined, after: HandoffRecord | undefined): boolean {
  if (!before || !after) return false;
  if (before.recordsId !== after.recordsId || before.latestRun?.id !== after.latestRun?.id) return false;
  return (before.notes.sha256 ?? null) === (after.notes.sha256 ?? null);
}
