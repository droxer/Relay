import type { RelaySession } from "../types.js";
import { mergeTokenUsage } from "./tokenUsage.ts";
import { withPermissionRequested, withPermissionResolved, withPermissionsExpired } from "./permissionRequests.ts";
import { applyWorkflowEvent, cancelOpenWorkflowRuns, isWorkflowEvent, workflowSnapshotDue } from "./workflowRuns.ts";
import { observedSessionEventCount, summaryEventCountOf } from "./sessionPollMerge.ts";
import { sanitizeNextSteps } from "./nextSteps.ts";
import { sameOrigin } from "./threads.ts";

type RelayEvent = RelaySession["events"][number];

export function applySessionEvent(session: RelaySession, event: RelayEvent): RelaySession {
  if (session.events.some((existing) => existing.id === event.id)) return session;
  return applySessionEventUnchecked(session, event);
}

/** Apply an event whose id was already checked by a batch-level Set. */
export function applySessionEventUnchecked(session: RelaySession, event: RelayEvent): RelaySession {
  return applySessionEventsUnchecked(session, [event]);
}

/** Apply a deduplicated SSE batch while copying the growing event list once. */
export function applySessionEventsUnchecked(session: RelaySession, events: RelayEvent[]): RelaySession {
  if (events.length === 0) return session;
  let next: RelaySession = {
    ...session,
    events: [...session.events, ...events],
  };
  const summaryCount = summaryEventCountOf(session) ?? 0;
  const observedCount = observedSessionEventCount(session);
  const replayCount = Math.min(events.length, Math.max(0, summaryCount - observedCount));
  if (replayCount > 0) {
    // Hydrate history through the summary's cursor, retaining its observed
    // activity. Later events in this same batch can then advance that state.
    for (let i = 0; i < replayCount; i++) next = applySessionEventProjection(next, events[i]);
    next = {
      ...next,
      updatedAt: session.updatedAt,
      status: session.status,
      phase: session.phase,
      workOutcome: session.workOutcome,
      finalOutcome: observedCount + replayCount === summaryCount ? next.finalOutcome : session.finalOutcome,
      execution: session.execution,
      currentAgent: session.currentAgent,
      pendingDecision: session.pendingDecision,
      permissionMode: session.permissionMode ?? next.permissionMode,
      permissionRequests: session.permissionRequests ?? next.permissionRequests,
      nextSteps: session.nextSteps,
      discussionPinned: session.discussionPinned ?? next.discussionPinned,
    };
  }
  for (let i = replayCount; i < events.length; i++) next = applySessionEventProjection(next, events[i]);
  return next;
}

function applySessionEventProjection(session: RelaySession, event: RelayEvent): RelaySession {
  if (event.type === "agent.tasks_referenced") return session;
  if (event.type === "session.discussion_pin_changed") {
    return { ...session, discussionPinned: event.pinned };
  }
  const next: RelaySession = {
    ...session,
    updatedAt: event.timestamp,
  };

  // A newly accepted run supersedes the last polled execution summary.
  // Keep deletion intent, which remains authoritative across every run event.
  if ((event.type === "agent.started" && next.execution?.startingRunId !== event.runId)
    || (event.type === "session.status" && event.status === "running")) {
    delete next.execution;
  }

  // agent.started can precede command delivery. Actual output or a permission
  // prompt proves this run has left the queue, even if a polled lifecycle
  // summary still says queued. Do not override stop/recovery state or let
  // replayed output from an older run advance a newly admitted request.
  const progressRunId = event.type === "agent.output" || event.type === "agent.output.batch"
    ? event.runId
    : event.type === "agent.permission_requested" ? event.request.runId : undefined;
  const queuedProgress = next.execution?.phase === "queued" && progressRunId
    && next.agentRuns.some(run => run.id === progressRunId && run.status === "running")
    && (!next.execution.queuedAt || Date.parse(event.timestamp) >= Date.parse(next.execution.queuedAt));
  const runtimeStarted = next.execution?.phase === "starting" && event.type === "agent.output.batch"
    && event.runtimeStarted && next.execution.startingRunId === event.runId;
  if (next.execution && (queuedProgress || runtimeStarted)) {
    next.execution = {
      ...next.execution,
      phase: "running",
      startingRunId: undefined,
      blockingReason: "execution_active",
      queuedAt: null,
    };
  }

  if (isWorkflowEvent(event)) return applyWorkflowEvent(next, event);

  switch (event.type) {
    case "discussion.pause":
      return event.roundId === next.activeRoundId ? { ...next, discussionPaused: event.paused } : next;
    case "session.queue": return { ...next, messageQueue: event.queue };
    case "collaboration.round.started": {
      const existingRounds = next.collaborationRounds ?? [];
      const collaborationRounds = existingRounds.some(
        (round) => round.roundId === event.manifest.roundId,
      )
        ? existingRounds
        : [...existingRounds, event.manifest];
      return {
        ...next,
        collaborationRounds,
        collaborationRevision: collaborationRounds.length,
        activeCollaborationId: event.manifest.collaborationId,
        activeRoundId: event.manifest.roundId,
        discussionPaused: undefined,
        discussionEnd: undefined,
      };
    }
    case "session.status":
      {
        const updated: RelaySession = {
          ...next,
          status: event.status,
          phase: event.phase,
        };
        if (event.pendingDecision) {
          updated.pendingDecision = event.pendingDecision;
        } else {
          delete updated.pendingDecision;
        }
        if (event.status !== "completed" && event.status !== "failed") {
          delete updated.finalOutcome;
          delete updated.workOutcome;
          clearInputRequest(updated);
        }
        return event.status === "cancelled" ? cancelOpenWorkflowRuns(updated) : updated;
      }
    case "agent.started": {
      delete next.workOutcome;
      clearInputRequest(next);
      if (next.agentRuns.some((run) => run.id === event.runId)) {
        return { ...next, status: "running", phase: event.agent, currentAgent: event.agent };
      }
      return {
        ...next,
        status: "running",
        phase: event.agent,
        currentAgent: event.agent,
        agentRuns: [
          ...next.agentRuns,
          {
            id: event.runId,
            ...(event.consultation ? { consultation: true } : {}),
            ...(event.questionId ? { questionId: event.questionId } : {}),
            ...(event.followUp ? { followUp: event.followUp } : {}),
            ...(event.assignmentId ? { assignmentId: event.assignmentId } : {}),
            ...(event.workItemId ? { workItemId: event.workItemId } : {}),
            ...(event.delegationAuthority ? { delegationAuthority: event.delegationAuthority } : {}),
            ...(event.dependsOnWorkItemIds ? { dependsOnWorkItemIds: event.dependsOnWorkItemIds } : {}),
            ...(event.workKind ? { workKind: event.workKind } : {}),
            agent: event.agent,
            ...(event.logicalAgentId ? { logicalAgentId: event.logicalAgentId } : {}),
            ...(event.placementId ? { placementId: event.placementId } : {}),
            ...(event.daemonNodeId ? { daemonNodeId: event.daemonNodeId } : {}),
            ...(event.agentVersion !== undefined ? { agentVersion: event.agentVersion } : {}),
            ...(event.workspaceIdentity ? { workspaceIdentity: event.workspaceIdentity } : {}),
            ...(event.role ? { role: event.role } : {}),
            ...(event.roleLevel ? { roleLevel: event.roleLevel } : {}),
            ...(event.brief ? { brief: event.brief } : {}),
            ...(event.coordinator ? { coordinator: true } : {}),
            ...(event.synthesizer ? { synthesizer: true } : {}),
            ...(event.teamSnapshot ? { teamSnapshot: event.teamSnapshot } : {}),
            ...(event.teamPhase ? { teamPhase: event.teamPhase } : {}),
            status: "running",
            startedAt: event.timestamp,
            artifactIds: [],
          },
        ],
      };
    }
    case "agent.completed": {
      const agentRuns = next.agentRuns.map((run) => run.id === event.runId
        ? {
            ...run,
            status: event.status,
            completedAt: event.timestamp,
            exitCode: event.exitCode,
            ...(event.workResult ? { workResult: event.workResult } : {}),
            ...(event.agentLog !== undefined ? { agentLog: event.agentLog } : {}),
            ...(event.nextSteps !== undefined ? { nextSteps: sanitizeNextSteps(event.nextSteps) } : {}),
            ...(event.tokenUsage ? { tokenUsage: event.tokenUsage } : {}),
            ...(event.outputTruncated ? { outputTruncated: true } : {}),
            ...(event.runtimeSessionId ? { runtimeSessionId: event.runtimeSessionId } : {}),
            ...(event.runtimeInputUnconfirmed ? { runtimeInputUnconfirmed: true as const } : {}),
          }
        : run);
      {
        const updated: RelaySession = {
          ...next,
          agentRuns,
          phase: event.status === "completed"
            ? "agent_completed"
            : event.status === "cancelled" ? "cancelled" : "agent_failed",
        };
        const tokenUsage = mergeTokenUsage(agentRuns.map((run) => run.tokenUsage));
        if (tokenUsage) {
          updated.tokenUsage = tokenUsage;
        } else {
          delete updated.tokenUsage;
        }
        delete updated.currentAgent;
        return withPermissionsExpired(updated, event.timestamp, event.runId);
      }
    }
    case "agent.stream.rewound": {
      const agentRuns = next.agentRuns.map((run) => run.id === event.runId
        ? {
            ...run,
            rewound: true,
            ...(event.reason ? { rewindReason: event.reason } : {}),
            ...(event.supersededByRunId ? { supersededByRunId: event.supersededByRunId } : {}),
            ...(run.status === "running" ? { status: "cancelled" as const, completedAt: event.timestamp } : {}),
          }
        : run);
      return withPermissionsExpired({ ...next, agentRuns }, event.timestamp, event.runId);
    }
    case "session.permission_mode":
      return {
        ...next,
        permissionMode: event.mode,
        ...(next.execution?.permissionMode ? { execution: { ...next.execution, permissionMode: event.mode } } : {}),
      };
    case "agent.permission_requested":
      return withPermissionRequested(next, event.request, event.timestamp);
    case "agent.permission_resolved":
      return withPermissionResolved(next, event.requestId, {
        decision: event.decision,
        resolvedAt: event.timestamp,
        ...(event.note ? { note: event.note } : {}),
        ...(event.answers ? { answers: event.answers } : {}),
        ...(event.actorUserId ? { decidedBy: event.actorUserId } : {}),
        ...(event.always && event.decision === "allow" ? { always: true } : {}),
        ...(event.grant ? { grant: true } : {}),
      });
    case "artifact.created": {
      const artifacts = next.artifacts.some((artifact) => artifact.id === event.artifact.id)
        ? next.artifacts
        : [...next.artifacts, event.artifact];
      const agentRuns = event.artifact.agentRunId
        ? next.agentRuns.map((run) => run.id === event.artifact.agentRunId && !run.artifactIds.includes(event.artifact.id)
            ? { ...run, artifactIds: [...run.artifactIds, event.artifact.id] }
            : run)
        : next.agentRuns;
      return { ...next, artifacts, agentRuns };
    }
    case "human.decision":
      {
        const updated: RelaySession = {
          ...next,
          decisions: next.decisions.some((decision) => decision.id === event.decision.id)
            ? next.decisions
            : [...next.decisions, event.decision],
          ...(event.decision.kind === "handoff" && event.decision.targetAgent ? { currentAgent: event.decision.targetAgent } : {}),
          ...(event.decision.kind === "cancel" ? { status: "cancelled" as const, phase: "cancelled" } : {}),
        };
        if (event.decision.kind === "cancel") {
          delete updated.pendingDecision;
          delete updated.workOutcome;
          clearInputRequest(updated);
          if (event.discussionEnd) updated.discussionEnd = event.discussionEnd;
          return withPermissionsExpired(updated, event.timestamp);
        }
        return updated;
      }
    case "session.completed":
      {
        const updated: RelaySession = { ...next, status: "completed", phase: "completed", finalOutcome: event.outcome, workOutcome: event.workOutcome ?? "unverified" };
        clearInputRequest(updated);
        if (event.discussionEnd) updated.discussionEnd = event.discussionEnd;
        if (event.inputQuestion) updated.inputQuestion = event.inputQuestion;
        if (event.inputOptions?.length) updated.inputOptions = [...event.inputOptions];
        if (event.inputOptionEffects?.length) updated.inputOptionEffects = [...event.inputOptionEffects];
        if (event.inputNotes?.length) updated.inputNotes = [...event.inputNotes];
        const nextSteps = sanitizeNextSteps(event.nextSteps);
        if (nextSteps.length) updated.nextSteps = nextSteps;
        delete updated.currentAgent;
        delete updated.pendingDecision;
        return withPermissionsExpired(updated, event.timestamp);
      }
    case "session.failed":
      {
        const updated: RelaySession = { ...next, status: "failed", phase: "failed", finalOutcome: event.outcome, workOutcome: "blocked" };
        clearInputRequest(updated);
        delete updated.currentAgent;
        delete updated.pendingDecision;
        return withPermissionsExpired(updated, event.timestamp);
      }
    case "session.archived":
      return { ...next, archived: true };
    case "session.deletion_requested":
      return { ...next, deletionRequestedAt: next.deletionRequestedAt ?? event.timestamp, deletionRequestedBy: next.deletionRequestedBy ?? event.requestedBy };
    case "session.deletion_rejected":
      delete next.deletionRequestedAt;
      delete next.deletionRequestedBy;
      if (next.execution?.deletionRequested) delete next.execution;
      return next;
    case "session.renamed":
      return { ...next, title: event.title };
    default:
      return next;
  }
}

/** Drop a session's question for its human and its suggested next steps:
 *  only a completion carries them. */
function clearInputRequest(session: RelaySession): void {
  delete session.inputQuestion;
  delete session.inputOptions;
  delete session.inputOptionEffects;
  delete session.inputNotes;
  delete session.nextSteps;
  delete session.discussionEnd;
}

/**
 * Structural sharing for the sessions query, without the deep walk.
 *
 * TanStack's default `replaceEqualDeep` compares every field of every
 * session — and every event of the open one — on each `setQueryData`, which
 * the SSE tail calls once per streamed frame. A session that did not change
 * keeps its object (so memoized rows and derivations hold), and one that did
 * is taken as is: the merge that produced it already reused what it could.
 * Meant for the query's `structuralSharing` option.
 */
export function shareSessions(
  previous: RelaySession[] | undefined,
  next: RelaySession[],
): RelaySession[] {
  if (!previous) return next;
  if (previous === next) return previous;
  const before = new Map(previous.map((session) => [session.id, session]));
  let unchanged = previous.length === next.length;
  const shared = next.map((session, index) => {
    const prior = before.get(session.id);
    const kept = prior && sameSessionShape(prior, session) ? prior : session;
    if (kept !== previous[index]) unchanged = false;
    return kept;
  });
  return unchanged ? previous : shared;
}

/** Whether two records of one session carry the same state: every write
 *  stamps `updatedAt` and either appends an event or changes status. */
function sameSessionShape(a: RelaySession, b: RelaySession): boolean {
  return a === b || (
    a.updatedAt === b.updatedAt
    && (a as RelaySession & { summaryEventCount?: number }).summaryEventCount
      === (b as RelaySession & { summaryEventCount?: number }).summaryEventCount
    && a.events.length === b.events.length
    && a.eventStart === b.eventStart
    && a.transcriptRevision === b.transcriptRevision
    && a.taskActivity?.awaitsHuman === b.taskActivity?.awaitsHuman
    && sameOrigin(a.taskActivity?.origin, b.taskActivity?.origin)
    && a.status === b.status
    && a.phase === b.phase
    && a.title === b.title
    && a.archived === b.archived
    && a.deletionRequestedAt === b.deletionRequestedAt
    && a.permissionMode === b.permissionMode
    && a.execution === b.execution
    && a.agentRuns.length === b.agentRuns.length
    && a.artifacts.length === b.artifacts.length
    && a.decisions.length === b.decisions.length
    && workflowSnapshotDue(a) === workflowSnapshotDue(b)
  );
}
