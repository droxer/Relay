import { relayApiEndpoint } from "../lib/apiOrigin.ts";
import type {
  AgentRunInput,
  RelaySession,
  SessionSummariesResponse,
  ThreadMessageInput,
  ThreadRecoveryInput,
} from "../types.ts";
import { apiJson, fetchWithSession, RelayApiError, RelayApiShapeError, readApiResponse, revisionPath } from "./client.ts";
import type { PermissionAnswerInput } from "../lib/permissionRequests.ts";
import type { HandoffRecord } from "../lib/handoffRecord.ts";
import type { ThreadKindFilter } from "../lib/threadKindFilter.ts";
import type { AgentRole, AgentRoleLevel, ThreadPermissionMode, WorkflowAttemptBinding, WorkflowAttemptResult, WorkflowDecisionRecord } from "relay-core";
import { sessionGuard, sessionSummariesGuard } from "./responseShape.ts";

/** One page of the thread list, newest first. Without a page this is the
 *  backend's default-sized first page. */
export type SessionHeadCache = {
  path?: string; etag?: string; page?: SessionSummariesResponse; unchanged?: number;
};

export async function listSessionSummaries(
  signal?: AbortSignal,
  page?: { folders?: Record<string, number>; limit: number; cursor?: string; includeActivity?: boolean; preview?: boolean; projectId?: string; query?: string; kind?: ThreadKindFilter },
  headCache?: SessionHeadCache,
): Promise<SessionSummariesResponse> {
  const params = new URLSearchParams({ view: "summary" });
  if (page) params.set("limit", String(page.limit));
  if (page?.folders) params.set("folders", JSON.stringify(page.folders));
  if (page?.cursor) params.set("cursor", page.cursor);
  if (page?.includeActivity) params.set("include", "activity");
  if (page?.projectId) params.set("projectId", page.projectId);
  if (page?.query) params.set("q", page.query);
  if (page?.kind && page.kind !== "all") params.set("kind", page.kind);
  if (page?.preview) params.set("relayPreview", "1");
  const path = `/threads?${params}`;
  if (!headCache) return apiJson(path, { signal, guard: sessionSummariesGuard });
  const cached = headCache.path === path ? headCache.page : undefined;
  const validator = cached ? headCache.etag : undefined;
  const rows = page && !page.cursor && page.limit <= 20 ? "&relayRows=1" : "";
  const response = await fetchWithSession(relayApiEndpoint(revisionPath(path, validator) + rows), {
    signal,
    credentials: "include",
    cache: validator ? "no-store" : "default",
  });
  if (response.status === 304 && cached) {
    if (!signal?.aborted && headCache.page === cached) headCache.unchanged = (headCache.unchanged ?? 0) + 1;
    return cached;
  }
  const result = await readApiResponse(response, `GET ${path}`, value => {
    const body = value as { sessions?: unknown[]; baseRevision?: unknown };
    if (body?.baseRevision === undefined) return sessionSummariesGuard(value);
    const { baseRevision, sessions, ...metadata } = body;
    if (!rows || !validator || baseRevision !== validator || !Array.isArray(sessions) || sessions.length > 20) {
      throw new RelayApiShapeError(path, "baseRevision", "invalid Thread list revision", 200);
    }
    return sessionSummariesGuard({ ...metadata, sessions: sessions.map(row => {
      if (typeof row !== "number") return row;
      if (!Number.isSafeInteger(row) || !cached?.sessions[row]) {
        throw new RelayApiShapeError(path, "sessions", "missing validated Thread row", 200);
      }
      return cached.sessions[row];
    }) });
  });
  if (!signal?.aborted) {
    headCache.path = path;
    headCache.unchanged = 0;
    headCache.page = result;
    headCache.etag = response.headers.get("etag") ?? undefined;
  }
  return result;
}

const lookupPath = "/threads/summary-lookup";

export function lookupThreadSummaries(ids: string[], signal: AbortSignal) {
  return apiJson<SessionSummariesResponse>(lookupPath, {
    method: "POST", body: { ids }, signal, guard: sessionSummariesGuard,
  });
}

export async function matchingThreadGoals(ids: string[], query: string, signal: AbortSignal) {
  const matches: string[] = [];
  for (let start = 0; start < ids.length; start += 50) {
    const batch = ids.slice(start, start + 50);
    const result = await apiJson<{ ids: string[] }>(lookupPath, {
      method: "POST", body: { ids: batch, query }, signal,
    });
    if (!Array.isArray(result?.ids) || !result.ids.every(id => batch.includes(id))) {
      throw new RelayApiShapeError(lookupPath, "ids", "invalid Thread matches", 200);
    }
    matches.push(...result.ids);
  }
  return matches;
}

/** One thread's last server-validated snapshot, owned by its Account's QueryClient. */
export type SessionSnapshotCache = { snapshot?: RelaySession; etag?: string; eventsRevision?: string; tailRevision?: string; artifactsRevision?: string; historyRevision?: string };

type SlidingWindow = { eventReuse?: string; eventOffset?: number; eventCount?: number };

function withTail(path: string, token?: string) {
  return token && /^[0-9]{1,10}:[0-9]{1,10}:[0-9a-f]{64}$/.test(token)
    ? path + "&relayTail=" + encodeURIComponent(token) : path;
}

function restoreOverlap(result: RelaySession & SlidingWindow, previous?: RelaySession, token?: string, offset = result.eventOffset) {
  if (result.eventReuse === undefined) return;
  const [start, count] = (token ?? "").split(":").map(Number);
  const from = start - (previous?.eventStart ?? 0);
  const index = start - (result.eventStart ?? -1);
  if (!previous || result.id !== previous.id || result.eventReuse !== token || result.eventStart === undefined
    || !Number.isSafeInteger(index) || !Number.isSafeInteger(count) || count < 1
    || from < 0 || from + count !== previous.events.length || !Array.isArray(result.events)
    || index < 0 || index > result.events.length || result.eventStart + result.events.length + count !== result.eventCount
    || (offset !== undefined && offset !== result.eventStart)) {
    throw new RelayApiShapeError("Thread", "events", "missing validated event overlap", 200);
  }
  result.events = [...result.events.slice(0, index), ...previous.events.slice(from), ...result.events.slice(index)];
  delete result.eventReuse;
}

type HistoryDelta = { historyRevision?: string; historyOffset?: [number, number] };

function restoreHistory(result: RelaySession & HistoryDelta, previous: RelaySession | undefined, revision?: string) {
  if (!result.historyOffset) return;
  const [runs, rounds] = result.historyOffset;
  if (!previous || result.id !== previous.id || !Number.isSafeInteger(runs) || !Number.isSafeInteger(rounds)
    || runs < 0 || rounds < 0 || !revision?.startsWith(runs + ":" + rounds + ":")
    || runs > previous.agentRuns.length || rounds > previous.collaborationRounds.length) {
    throw new RelayApiShapeError("Thread", "history", "missing validated history prefix", 200);
  }
  // Logs are derived from the current event window, never the previous one.
  const prefix = previous.agentRuns.slice(0, runs).map(({ agentLog: _, ...run }) => run);
  result.agentRuns = [...prefix, ...result.agentRuns];
  result.collaborationRounds = [...previous.collaborationRounds.slice(0, rounds), ...result.collaborationRounds];
  delete result.historyOffset;
}

function withHistory(path: string, revision?: string) {
  return revision && /^[0-9]{1,10}:[0-9]{1,10}:[0-9a-f]{64}$/.test(revision)
    ? path + "&relayHistory=" + encodeURIComponent(revision) : path;
}

export type TaskTransfer = {
  role?: AgentRole;
  roleLevel?: AgentRoleLevel;
  runId?: string | null;
  taskId: string;
  roundId: string;
  kind: "delegate" | "consult" | "handoff" | "recovery";
  from: string;
  to: string;
  stage: "queued" | "completed" | "assigned" | "returned" | "reassigned" | "reported_done" | "needs_attention" | "cancelled" | "failed";
  questionId?: string;
  answerStatus?: "open" | "answered" | "missing_answer" | "failed" | "cancelled";
  answer?: string;
  description: string;
  note: string;
  evidence: string[];
  result: "done" | "blocked" | "continue" | null;
};

export type ThreadWorkflow = Pick<RelaySession, "id" | "status" | "workflowRuns" | "activeWorkflowRunId">
  & { ownerUserId?: string | null; taskTransfers?: TaskTransfer[] };

export function getThreadWorkflow(sessionId: string, signal?: AbortSignal): Promise<ThreadWorkflow> {
  return apiJson(`/threads/${encodeURIComponent(sessionId)}?view=workflow`, { signal });
}

export function getTaskWorkflowHistory(taskId: string, signal?: AbortSignal): Promise<{ threads: ThreadWorkflow[] }> {
  return apiJson(`/tasks/${encodeURIComponent(taskId)}/workflow-history`, { signal });
}

function restoreArtifactIds(snapshot: RelaySession) {
  const grouped = new Map<string, string[]>();
  for (const item of snapshot.artifacts) {
    if (!item.agentRunId) continue;
    const ids = grouped.get(item.agentRunId) ?? [];
    ids.push(item.id);
    grouped.set(item.agentRunId, ids);
  }
  snapshot.agentRuns = snapshot.agentRuns.map(run =>
    run.artifactIds ? run : { ...run, artifactIds: grouped.get(run.id) ?? [] });
}

export async function getSession(sessionId: string, signal?: AbortSignal, cache?: SessionSnapshotCache): Promise<RelaySession> {
  const path = `/threads/${encodeURIComponent(sessionId)}`;
  if (!cache) return apiJson(path, { signal, guard: sessionGuard });

  const previous = cache.snapshot?.id === sessionId ? cache.snapshot : undefined;
  const endpoint = `${path}?view=transcript&window=compact`;
  const knownEvents = previous && cache.eventsRevision
    ? `${previous.eventStart ?? 0}:${previous.events.length}:${cache.eventsRevision}`
    : undefined;
  const revision = withHistory(revisionPath(endpoint, previous ? cache.etag : undefined, knownEvents), previous && cache.historyRevision);
  const request = previous?.artifacts?.length && cache.artifactsRevision
    ? revision + "&relayArtifacts=" + encodeURIComponent(previous.artifacts.length + ":" + cache.artifactsRevision)
    : revision;
  const response = await fetchWithSession(relayApiEndpoint(withTail(request, previous && cache.tailRevision)), {
    signal,
    credentials: "include",
    cache: "no-store",
  });
  if (response.status === 304 && previous) return previous;

  const { historyRevision, tailRevision, eventOffset, eventsRevision, artifactsRevision, artifactOffset, artifactTotal, deriveArtifactIds, ...snapshot } = await readApiResponse(
    response, `GET ${endpoint}`, sessionGuard,
  ) as RelaySession & HistoryDelta & SlidingWindow & {
    tailRevision?: string;
    eventsRevision?: string;
    artifactsRevision?: string; artifactOffset?: number; artifactTotal?: number; deriveArtifactIds?: boolean;
  };
  restoreOverlap(snapshot, previous, cache.tailRevision, eventOffset);
  restoreHistory(snapshot, previous, cache.historyRevision);
  if (artifactsRevision !== undefined || artifactOffset !== undefined || artifactTotal !== undefined) {
    if (!Array.isArray(snapshot.artifacts) || typeof artifactsRevision !== "string" || !/^[0-9a-f]{64}$/.test(artifactsRevision)
      || typeof artifactOffset !== "number"
      || (artifactOffset !== 0 && (!cache.artifactsRevision || artifactOffset !== previous?.artifacts?.length))
      || artifactOffset + snapshot.artifacts.length !== artifactTotal) {
      throw new RelayApiShapeError(`GET ${endpoint}`, "artifacts", "the artifact suffix does not match the cached prefix", response.status);
    }
    if (artifactOffset && previous) {
      snapshot.artifacts = snapshot.artifacts.length ? [...previous.artifacts, ...snapshot.artifacts] : previous.artifacts;
    }
  }
  if (deriveArtifactIds) restoreArtifactIds(snapshot);
  if (eventsRevision !== undefined || eventOffset !== undefined) {
    const start = snapshot.eventStart;
    const previousEnd = previous ? (previous.eventStart ?? 0) + previous.events.length : undefined;
    if (typeof eventsRevision !== "string" || !/^[0-9a-f]{64}$/.test(eventsRevision)
      || typeof start !== "number" || !Number.isSafeInteger(start) || start < 0
      || typeof eventOffset !== "number"
      || (eventOffset !== start && (start !== (previous?.eventStart ?? 0) || eventOffset !== previousEnd))
      || eventOffset + snapshot.events.length !== snapshot.eventCount) {
      throw new RelayApiShapeError(`GET ${endpoint}`, "events", "the event suffix does not match the cached prefix", response.status);
    }
    if (eventOffset > start && previous) {
      snapshot.events = snapshot.events.length ? [...previous.events, ...snapshot.events] : previous.events;
    }
    snapshot.transcriptRevision = eventsRevision;
    const logs = new Map<string, string>();
    for (const event of snapshot.events) {
      if (event.type === "agent.completed" && event.agentLog !== undefined) logs.set(event.runId, event.agentLog);
    }
    snapshot.agentRuns = snapshot.agentRuns.map(run => {
      const agentLog = logs.get(run.id);
      return run.agentLog === undefined && agentLog !== undefined ? { ...run, agentLog } : run;
    });
  }
  if (!signal?.aborted) {
    cache.snapshot = snapshot;
    cache.etag = response.headers.get("etag") ?? undefined;
    cache.historyRevision = historyRevision;
    cache.tailRevision = tailRevision;
    cache.eventsRevision = eventsRevision;
    cache.artifactsRevision = artifactsRevision;
  }
  return snapshot;
}

export type TranscriptPage = { eventStart: number; eventCount: number; events: RelaySession["events"] };

export async function readOlderTranscript(sessionId: string, before: number, signal?: AbortSignal): Promise<TranscriptPage> {
  const path = `/threads/${encodeURIComponent(sessionId)}?view=transcript&before=${before}`;
  const page = await apiJson<TranscriptPage>(path, { signal });
  if (!page || !Number.isSafeInteger(page.eventStart) || page.eventStart < 0 || page.eventStart >= before
    || page.eventCount !== before || !Array.isArray(page.events) || page.eventStart + page.events.length !== before) {
    throw new RelayApiShapeError(`GET ${path}`, "events", "the older page is not contiguous", 200);
  }
  return page;
}

export async function readArtifactText(
  sessionId: string,
  artifactId: string,
  signal?: AbortSignal,
): Promise<string> {
  const response = await fetchWithSession(
    relayApiEndpoint(`/threads/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}`),
    { credentials: "include", signal },
  );
  const text = await response.text();
  if (!response.ok) {
    throw new RelayApiError(text.trim() || response.statusText, response.status);
  }
  return text;
}

/** An artifact's bytes, for previews the raw URL cannot back directly. The
 *  raw route answers `attachment` with `frame-ancestors 'none'` (it is a
 *  download, and must never render on this origin), so a PDF preview frames
 *  these bytes as a `data:` URL instead. */
export async function readArtifactBlob(
  sessionId: string,
  artifactId: string,
  signal?: AbortSignal,
): Promise<Blob> {
  const response = await fetchWithSession(
    relayApiEndpoint(`/threads/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}`),
    { credentials: "include", signal },
  );
  if (!response.ok) {
    const text = await response.text();
    throw new RelayApiError(text.trim() || response.statusText, response.status);
  }
  return response.blob();
}

export function runLogicalAgents(input: AgentRunInput): Promise<RelaySession> {
  return apiJson<RelaySession>("/agent-runs", {
    method: "POST",
    retryMessageDelivery: Boolean(input.idempotencyKey && input.userMessageId && !input.sessionId && !input.decision),
    body: {
      ...(input.goalMode ? { goalMode: input.goalMode } : {}),
      taskGoal: input.taskGoal,
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.connectionGrants !== undefined ? { connectionGrants: input.connectionGrants } : {}),
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      ...(input.attachmentIds?.length ? { attachmentIds: input.attachmentIds } : {}),
      ...(input.daemonNodeId ? { daemonNodeId: input.daemonNodeId } : {}),
      ...(input.teamId ? { teamId: input.teamId } : {}),
      // The canonical Workflow selection; `style` is its legacy alias and
      // goes only when no Workflow is named, so the two never contradict.
      ...(input.teamId && input.workflowId && !input.assignments?.length ? { workflowId: input.workflowId } : {}),
      ...(input.teamId && input.style && !input.workflowId && !input.assignments?.length ? { style: input.style } : {}),
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.assignments ? { assignments: input.assignments } : {}),
      sessionId: input.sessionId,
      ...(input.userMessageId ? { userMessageId: input.userMessageId } : {}),
      ...(input.decision ? { decision: input.decision } : {}),
    },
  });
}

export function setDiscussionPaused(threadId: string, roundId: string, paused: boolean) {
  return apiJson<{ paused: boolean }>(
    `/threads/${encodeURIComponent(threadId)}/deliberations/${encodeURIComponent(roundId)}/pause`,
    { method: "PUT", body: { paused } },
  );
}

async function compactWrite(
  sessionId: string, action: string, cache: SessionSnapshotCache | undefined, options: { method: "POST" | "PUT" | "PATCH"; guard?: typeof sessionGuard; body: unknown; token?: string; retryMessageDelivery?: boolean },
): Promise<RelaySession> {
  const previous = cache?.snapshot?.id === sessionId ? cache.snapshot : undefined;
  const revision = previous?.artifacts?.length ? cache?.artifactsRevision : undefined;
  const endpoint = `/threads/${encodeURIComponent(sessionId)}` + (action ? "/" + action : "");
  const base = withHistory(endpoint + "?view=compact", previous && cache?.historyRevision);
  const path = previous?.events.length && cache?.eventsRevision
    ? base + "&relayEvents=" + encodeURIComponent(`${previous.eventStart ?? 0}:${previous.events.length}:${cache.eventsRevision}`)
    : base;
  const result = await apiJson<RelaySession & { eventOffset?: number; eventCount?: number; unchangedArtifacts?: string; deriveArtifactIds?: boolean }>(
    withTail(revision ? path + "&relayArtifacts=" + encodeURIComponent(revision) : path, previous && cache?.tailRevision), options,
  );
  if (result) restoreOverlap(result, previous, cache?.tailRevision);
  if (result?.eventOffset !== undefined) {
    if (!previous || !cache?.eventsRevision || previous.id !== result.id || !Array.isArray(result.events)
      || result.eventStart !== (previous.eventStart ?? 0)
      || result.eventOffset !== result.eventStart + previous.events.length
      || result.eventOffset + result.events.length !== result.eventCount) {
      throw new RelayApiShapeError(path, "events", "missing validated event prefix", 200);
    }
    result.events = [...previous.events, ...result.events];
    delete result.eventOffset;
  }
  if (result) restoreHistory(result, previous, cache?.historyRevision);
  if (result?.unchangedArtifacts === undefined) return result;
  if (!previous || !revision || result.unchangedArtifacts !== revision || result.id !== sessionId) {
    throw new RelayApiShapeError(path, "artifacts", "missing validated artifact collection", 200);
  }
  const { unchangedArtifacts: _, deriveArtifactIds, ...snapshot } = result;
  snapshot.artifacts = previous.artifacts;
  if (deriveArtifactIds) restoreArtifactIds(snapshot);
  return snapshot;
}

export function submitThreadMessage(
  sessionId: string,
  input: ThreadMessageInput,
  cache?: SessionSnapshotCache,
): Promise<RelaySession> {
  return compactWrite(sessionId, "messages", cache, {
    method: "POST",
    retryMessageDelivery: Boolean(input.idempotencyKey || input.userMessageId),
    body: {
      ...(input.goalMode ? { goalMode: input.goalMode } : {}),
      text: input.text,
      ...(input.delegateAgentId ? { delegateAgentId: input.delegateAgentId } : {}),
      ...(input.attachmentIds?.length ? { attachmentIds: input.attachmentIds } : {}),
      intent: input.intent,
      ...(input.deliberation ? { deliberation: input.deliberation } : {}),
      ...(input.workflowId && input.intent === "accomplish" && !input.addressAgentIds?.length ? { workflowId: input.workflowId } : {}),
      ...(input.style && !input.workflowId && input.intent === "accomplish" && !input.addressAgentIds?.length ? { style: input.style } : {}),
      ...(input.addressAgentIds?.length
        ? { addressAgentIds: input.addressAgentIds }
        : input.addressTeamId
        ? { addressTeamId: input.addressTeamId }
        : {}),
      ...(input.userMessageId ? { userMessageId: input.userMessageId } : {}),
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      ...(input.reviewRevision ? { reviewRevision: input.reviewRevision } : {}),
      ...(input.questionId && input.intent === "accomplish"
        ? { questionId: input.questionId, ...(input.approve ? { approve: true } : {}) }
        : {}),
    },
  });
}

export function requestThreadRecovery(
  sessionId: string,
  input: ThreadRecoveryInput,
): Promise<RelaySession> {
  return apiJson<RelaySession>(`/threads/${encodeURIComponent(sessionId)}/recoveries?view=compact`, {
    method: "POST",
    body: {
      kind: input.kind,
      targetAgentId: input.targetAgentId,
      ...(input.note ? { note: input.note } : {}),
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      ...(input.resume ? { resume: true } : {}),
    },
  });
}

export function cancelRun(sessionId: string, token?: string, reason?: string, preserveQueue = false, expectedRunRequestId?: string,
  cache?: SessionSnapshotCache): Promise<RelaySession> {
  return compactWrite(sessionId, "cancellations", cache, {
    method: "POST",
    token,
    body: {
      reason: reason ?? "Cancelled from Relay Web UI.",
      ...(preserveQueue ? { preserveQueue: true } : {}),
      ...(expectedRunRequestId ? { expectedRunRequestId } : {}),
    },
  });
}

export function recordDecision(
  sessionId: string,
  // Rerun and handoff dispatch an agent, so they go through /agent-runs; this
  // route records decisions that need no new turn.
  kind: "approve" | "reject" | "mark_done",
  note?: string,
  token?: string,
  cache?: SessionSnapshotCache,
): Promise<RelaySession> {
  return compactWrite(sessionId, "decisions", cache, {
    method: "POST",
    token,
    body: { kind, note },
  });
}

/** An owner decision on a workflow run's current attempt. 409 when the
 *  binding is stale — the caller refetches the thread and asks again. */
export function decideWorkflow(
  sessionId: string,
  kind: WorkflowDecisionRecord["kind"],
  binding: WorkflowAttemptBinding,
  answer?: string,
  budget?: WorkflowAttemptResult["requiredBudget"],
): Promise<RelaySession> {
  return apiJson<RelaySession>(`/threads/${encodeURIComponent(sessionId)}/workflow-decisions`, {
    method: "POST",
    body: { kind, ...binding, ...(kind === "resume" ? { ...budget, answer } : kind === "answer" || kind === "guide" ? { answer } : kind === "rework" ? { redoStepId: answer } : {}) },
  });
}

/** Answer a live run's runtime permission prompt; 409 once it has closed. */
export function answerPermissionRequest(
  sessionId: string,
  requestId: string,
  { decision, note, answers, always }: PermissionAnswerInput,
  cache?: SessionSnapshotCache,
): Promise<RelaySession> {
  return compactWrite(
    sessionId, `permission-requests/${encodeURIComponent(requestId)}`, cache,
    {
      method: "POST",
      body: { decision, ...(note ? { note } : {}), ...(answers ? { answers } : {}), ...(always ? { always: true } : {}) },
    },
  );
}

export function setThreadPermissionMode(sessionId: string, mode: ThreadPermissionMode, cache?: SessionSnapshotCache): Promise<RelaySession> {
  return compactWrite(sessionId, "permission-mode", cache, {
    method: "PUT",
    body: { mode },
    guard: sessionGuard,
  });
}

export function archiveSession(sessionId: string, token?: string, cache?: SessionSnapshotCache): Promise<RelaySession> {
  return compactWrite(sessionId, "", cache, {
    method: "PATCH",
    token,
    body: { archived: true },
  });
}

export function retryExecutionRecovery(sessionId: string, token?: string): Promise<NonNullable<RelaySession["execution"]>> {
  return apiJson<NonNullable<RelaySession["execution"]>>(`/threads/${encodeURIComponent(sessionId)}/execution/recovery`, { method: "POST", token });
}

/** Assert the agent is gone so Relay releases an execution whose computer will
 *  never report exit. Refused (409) unless recovery is already required. */
export function reconcileExecution(sessionId: string, token?: string): Promise<NonNullable<RelaySession["execution"]>> {
  return apiJson<NonNullable<RelaySession["execution"]>>(`/threads/${encodeURIComponent(sessionId)}/execution/reconcile`, { method: "POST", token });
}

export function deleteSession(sessionId: string, token?: string): Promise<RelaySession["execution"] | undefined> {
  return apiJson<RelaySession["execution"] | undefined>(`/threads/${encodeURIComponent(sessionId)}?stop=true`, {
    method: "DELETE",
    token,
  });
}

export function renameSession(sessionId: string, title: string, token?: string, cache?: SessionSnapshotCache): Promise<RelaySession> {
  return compactWrite(sessionId, "", cache, {
    method: "PATCH",
    token,
    body: { title },
  });
}

export function setDiscussionPin(sessionId: string, pinned: boolean): Promise<void> {
  return apiJson<void>(`/threads/${encodeURIComponent(sessionId)}/discussion-pin`, {
    method: "PUT",
    body: { pinned },
  });
}

// Mirror the server's image signatures. Picker MIME types can be stale after
// conversion, and retrying an unchanged invalid file cannot fix its bytes.
function threadImageType(body: ArrayBuffer): string {
  const bytes = new Uint8Array(body);
  const matches = (offset: number, signature: number[]) => signature.every((byte, i) => bytes[offset + i] === byte);
  if (bytes.length >= 33 && matches(0, [137, 80, 78, 71, 13, 10, 26, 10]) && matches(12, [73, 72, 68, 82])) return "image/png";
  if (bytes.length >= 4 && matches(0, [255, 216, 255]) && matches(bytes.length - 2, [255, 217])) return "image/jpeg";
  if (bytes.length >= 20 && matches(0, [82, 73, 70, 70]) && matches(8, [87, 69, 66, 80])
    && new DataView(body).getUint32(4, true) + 8 === bytes.length) return "image/webp";
  throw new RelayApiError("Upload a PNG, JPEG, or WebP image matching its content type.", 400);
}

export async function uploadThreadImage(file: File, signal?: AbortSignal): Promise<import("relay-core").ThreadImageAttachment> {
  // WebKit can send an empty body for picker-backed Files (bug 319985).
  // Send buffered bytes directly, bypassing File/Blob resolution in the
  // network process (including for pages controlled by a service worker).
  signal?.throwIfAborted();
  const limit = 10 * 1024 * 1024;
  if (file.size > limit) throw new RelayApiError("Images must be at most 10 MB.", 413);
  const body = await file.arrayBuffer();
  if (body.byteLength > limit) throw new RelayApiError("Images must be at most 10 MB.", 413);
  signal?.throwIfAborted();
  const response = await fetchWithSession(relayApiEndpoint("/thread-attachments"), {
    method: "POST", credentials: "include", signal,
    headers: { "Content-Type": threadImageType(body) }, body,
  });
  return readApiResponse(response, "POST /thread-attachments");
}

/** What this thread's runs recorded about its handoff record. */
export async function getThreadHandoffRecord(sessionId: string, signal?: AbortSignal): Promise<HandoffRecord> {
  const record = await apiJson<HandoffRecord>(`/threads/${encodeURIComponent(sessionId)}/handoff-record`, { signal });
  if (record?.sessionId !== sessionId || !record.notes || !record.checkpoint || !record.paths) {
    throw new Error("Invalid thread handoff record");
  }
  return record;
}

/** The same record read from the thread's Computer right now. */
export function getThreadHandoffRecordLive(sessionId: string, signal?: AbortSignal): Promise<HandoffRecord> {
  return apiJson<HandoffRecord>(`/threads/${encodeURIComponent(sessionId)}/handoff-record?source=live`, { signal });
}
