import type { TFunction } from "i18next";
import type { RelaySession } from "../types.js";

/**
 * A thread's handoff record — `HANDOFF.md` and the structured `HANDOFF.json`
 * beside it — as the backend reports it.
 *
 * Two sources, never merged: `snapshot` is what this thread's runs reported
 * (persisted artifact bytes), `live` is what the thread's Computer holds right
 * now. Neither is completion, and a checkpoint's claims are the agent's own
 * words, not acceptance.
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

export type HandoffRecordClaims = {
  assignmentId?: string;
  completed?: string[];
  pending?: string[];
  blockers?: string[];
  failedApproaches?: string[];
  verification?: string[];
  dirtyFiles?: string[];
  nextAction?: string;
  workspaceRevision?: string;
};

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
  claims?: HandoffRecordClaims | null;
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

/** The claims a record may show: only a validated, current checkpoint has any. */
export function recordClaims(record: HandoffRecord | undefined): HandoffRecordClaims | null {
  if (!record || record.checkpoint.status !== "recorded") return null;
  return record.checkpoint.claims ?? null;
}

export type RecordCounts = {
  completed: number;
  pending: number;
  blockers: number;
  failedApproaches: number;
  verification: number;
};

/** Counts from the validated claims; unknown sections count as zero, never as done. */
export function recordCounts(record: HandoffRecord | undefined): RecordCounts {
  const claims = recordClaims(record);
  const count = (items: string[] | undefined) => (Array.isArray(items) ? items.length : 0);
  return {
    completed: count(claims?.completed),
    pending: count(claims?.pending),
    blockers: count(claims?.blockers),
    failedApproaches: count(claims?.failedApproaches),
    verification: count(claims?.verification),
  };
}

/** What the person must be told before reading the record as current. */
export type RecordFreshness = "current" | "missing" | "stale" | "partial" | "unreadable";

export function recordFreshness(record: HandoffRecord | undefined): RecordFreshness {
  if (!record) return "missing";
  const { notes, checkpoint } = record;
  const notesRead = Boolean(notes.content);
  const checkpointRead = Boolean(checkpoint.content);
  if (!notesRead && !checkpointRead && notes.status === "missing" && checkpoint.status === "missing") {
    return "missing";
  }
  if (checkpoint.status === "stale") return "stale";
  if (notesRead && checkpoint.status === "recorded") return "current";
  // One of the two files is readable and the other is not: say so rather
  // than presenting half a record as the record.
  if (notesRead || checkpointRead) return "partial";
  return "unreadable";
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
  const checkpoint = record?.paths.checkpoint[0] ?? "HANDOFF.json";
  return `${t("handoff_record.request_intro")}\n- ${notes}\n- ${checkpoint}\n\n${t("handoff_record.request_prompt")}\n`;
}

/** One changed section between the record a request was based on and the new one. */
export type RecordChange = { key: string; before: number | string; after: number | string };

/**
 * What changed between two reads of the same record.
 *
 * Compares claims section by section; an empty list means nothing the card
 * shows has changed, never that the record was verified.
 */
export function recordChanges(before: HandoffRecord | undefined, after: HandoffRecord | undefined): RecordChange[] {
  if (!before || !after) return [];
  const sections = ["completed", "pending", "blockers", "failedApproaches", "verification"] as const;
  const changes: RecordChange[] = [];
  const beforeCounts = recordCounts(before);
  const afterCounts = recordCounts(after);
  for (const section of sections) {
    if (beforeCounts[section] !== afterCounts[section]) {
      changes.push({ key: section, before: beforeCounts[section], after: afterCounts[section] });
    }
  }
  const beforeNext = recordClaims(before)?.nextAction ?? "";
  const afterNext = recordClaims(after)?.nextAction ?? "";
  if (beforeNext !== afterNext) changes.push({ key: "nextAction", before: beforeNext, after: afterNext });
  return changes;
}

/** Whether the record a request was written against is still the one on file. */
export function recordIsSameRevision(before: HandoffRecord | undefined, after: HandoffRecord | undefined): boolean {
  if (!before || !after) return false;
  if (before.recordsId !== after.recordsId || before.latestRun?.id !== after.latestRun?.id) return false;
  return (before.notes.sha256 ?? null) === (after.notes.sha256 ?? null)
    && (before.checkpoint.sha256 ?? null) === (after.checkpoint.sha256 ?? null);
}
