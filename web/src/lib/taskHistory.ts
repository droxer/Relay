import type { RelayTaskEvent, TaskStatus } from "../types.js";

/**
 * One readable line of a task's run history.
 *
 * The event log is the authoritative record of what happened to a task, but it
 * carries bookkeeping (dispatch claims, edits) that says nothing about a run.
 * This projection keeps the entries a person can act on and leaves the wording
 * to the component — the lib stays pure so it can be tested without i18n.
 */
export type TaskHistoryEntry = {
  /** The event id — stable across refetches, so it keys the list. */
  id: string;
  timestamp: string;
  kind: TaskHistoryKind;
  /** Task the event belongs to: the record itself, or one of its occurrences. */
  taskId: string;
  /** True when this line came from a routine occurrence rather than the routine. */
  fromOccurrence: boolean;
  /** Thread this line points at, when the event names one. */
  sessionId?: string;
  /** Assignment target, when the line is an assignment: team or agent id plus
      the executor kind, so the component can print a name instead of a UUID. */
  teamId?: string;
  agentId?: string;
  agent?: string;
  /** Project an intake issue was moved into. */
  projectId?: string;
  status?: TaskStatus;
  /** The status a status move left — "running" after a question reads as a
      resume, not a start. Derived across the whole log, before the cap. */
  from?: TaskStatus;
  /** The person who made the move; absent when Relay made it. */
  actorUserId?: string;
  message?: string;
};

/** One local calendar day of history, newest day first. */
export type TaskHistoryDay = {
  /** `YYYY-MM-DD` in the reader's time zone — stable, so it keys the group. */
  key: string;
  /** Any entry's timestamp, for formatting the day's heading. */
  timestamp: string;
  entries: TaskHistoryEntry[];
};

export type TaskHistoryKind =
  | "created"
  | "assigned"
  | "unassigned"
  | "project_set"
  | "status"
  | "session_linked"
  | "session_unlinked"
  | "occurrence"
  | "dispatch_started"
  | "dispatch_queued"
  | "dispatch_rejected"
  | "activity";

/** Newest-first cap. A long-lived routine accumulates hundreds of events. */
const TASK_HISTORY_LIMIT = 25;

function entryFor(event: RelayTaskEvent, ownerTaskId: string): TaskHistoryEntry | undefined {
  const base = {
    id: event.id,
    timestamp: event.timestamp,
    taskId: event.taskId,
    fromOccurrence: event.taskId !== ownerTaskId,
  };
  switch (event.type) {
    case "task.created":
      return { ...base, kind: "created" };
    case "task.assigned":
      return {
        ...base,
        kind: "assigned",
        ...("teamId" in event ? { teamId: event.teamId } : {}),
        ...("agentId" in event && event.agentId ? { agentId: event.agentId } : {}),
        ...("agent" in event ? { agent: event.agent } : {}),
      };
    case "task.unassigned":
      return { ...base, kind: "unassigned" };
    case "task.project_set":
      return { ...base, kind: "project_set", projectId: event.projectId };
    case "task.status":
      return {
        ...base,
        kind: "status",
        status: event.status,
        ...(event.reason ? { message: event.reason } : {}),
        ...(event.actorUserId ? { actorUserId: event.actorUserId } : {}),
      };
    case "task.session_linked":
      return { ...base, kind: "session_linked", sessionId: event.sessionId };
    case "task.session_unlinked":
      return { ...base, kind: "session_unlinked", sessionId: event.sessionId };
    case "task.occurrence_created":
      return { ...base, kind: "occurrence", taskId: event.occurrenceId, fromOccurrence: false };
    case "task.dispatch_outcome":
      return {
        ...base,
        kind: `dispatch_${event.outcome.state}` as TaskHistoryKind,
        message: event.outcome.message ?? event.outcome.code,
      };
    case "task.activity": {
      /* The store writes a structured event AND an activity line for the same
         action (task_assignment_events, link_session in task_store.py), and
         the activity's message carries the raw id — "Assigned to team
         29d9e677-…". The structured sibling renders the same fact with a
         resolved name, so the id-bearing duplicate is dropped here. */
      const { message, agent } = event.activity;
      if ((agent && message === `Assigned to ${agent}.`)
          || DUPLICATE_ACTIVITY_PATTERNS.some((pattern) => pattern.test(message))) return undefined;
      return {
        ...base,
        kind: "activity",
        message: event.activity.message,
        ...(event.activity.sessionId ? { sessionId: event.activity.sessionId } : {}),
      };
    }
    default:
      // Edits and dispatch claim/release churn are not run history.
      return undefined;
  }
}

/** Messages task_store.py writes next to a structured event that this
    projection already renders — kept in sync with the exact formats pinned in
    backend/tests/unit/test_task_store.py. */
const DUPLICATE_ACTIVITY_PATTERNS = [
  /^Assigned to team .+\.$/,
  /^Assigned to logical agent .+\.$/,
  /^Agent assignment cleared\.$/,
  /^Linked session .+\.$/,
  /^Unlinked deleted session .+\.$/,
];

/**
 * Newest-first history for a task, optionally including its occurrences'
 * events (a routine never runs itself — its runs happen in occurrences).
 */
export function taskHistoryEntries(
  events: RelayTaskEvent[],
  ownerTaskId: string,
  limit = TASK_HISTORY_LIMIT,
  previousStatus?: TaskStatus,
): TaskHistoryEntry[] {
  const entries: TaskHistoryEntry[] = [];
  for (const event of events) {
    const entry = entryFor(event, ownerTaskId);
    if (entry) entries.push(entry);
  }
  // Activity pages arrive in stored event order, which the reducer uses
  // even when the event timestamps disagree.
  if (previousStatus === undefined) {
    entries.sort((left, right) => left.timestamp.localeCompare(right.timestamp) || left.id.localeCompare(right.id));
  }
  return withPreviousStatus(entries, ownerTaskId, previousStatus).reverse().slice(0, limit);
}

/** Stamps each status move with the status it left, walking every task's
    moves oldest first — before the cap, so the oldest shown move still knows
    where it came from. A routine's occurrences each keep their own track. */
function withPreviousStatus(entries: readonly TaskHistoryEntry[], ownerTaskId: string, previousStatus?: TaskStatus): TaskHistoryEntry[] {
  const current = new Map<string, TaskStatus>(previousStatus ? [[ownerTaskId, previousStatus]] : []);
  return entries.map((entry) => {
    if (entry.kind !== "status" || !entry.status) return entry;
    const from = current.get(entry.taskId) ?? "backlog";
    current.set(entry.taskId, entry.status);
    return { ...entry, from };
  });
}

function localDayKey(timestamp: string): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return timestamp.slice(0, 10);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

/**
 * Newest-first entries grouped under the local day they happened, so a line
 * carries only its clock time and the day is said once above it.
 */
export function historyDays(entries: readonly TaskHistoryEntry[]): TaskHistoryDay[] {
  const days: TaskHistoryDay[] = [];
  for (const entry of entries) {
    const key = localDayKey(entry.timestamp);
    const last = days.at(-1);
    if (last?.key === key) last.entries.push(entry);
    else days.push({ key, timestamp: entry.timestamp, entries: [entry] });
  }
  return days;
}

/**
 * Entries that carry the "open thread" link: the newest entry naming each
 * thread. A task runs in one thread, and every status, dispatch, and activity
 * line of that run names it — linking each one stacked the same link down the
 * whole timeline.
 */
export function threadLinkEntryIds(entries: readonly TaskHistoryEntry[], linkedSessionIds?: readonly string[]): ReadonlySet<string> {
  const linked = linkedSessionIds && new Set(linkedSessionIds);
  const seen = new Set<string>();
  const ids = new Set<string>();
  for (const entry of entries) {
    if (!entry.sessionId || (linked && !linked.has(entry.sessionId)) || seen.has(entry.sessionId)) continue;
    seen.add(entry.sessionId);
    ids.add(entry.id);
  }
  return ids;
}
