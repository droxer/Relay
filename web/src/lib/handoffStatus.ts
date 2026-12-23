import type { RelaySession } from "../types.js";
import { isTerminalSessionStatus } from "./sessionEventStream.ts";
import { isAwaitingHuman } from "./workflow.ts";

export type HandoffStatus =
  | "accepted"
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

type RelayEvent = RelaySession["events"][number];
type Round = NonNullable<RelaySession["collaborationRounds"]>[number];
type Run = RelaySession["agentRuns"][number];

const FINISHED_RUN: ReadonlySet<Run["status"]> = new Set(["completed", "failed", "cancelled"]);

/**
 * Delivery evidence belongs to an assignment attempt, never to an executor kind.
 *
 * The round stays the thread's active one after it ends, so the panel follows
 * the thread too: once the thread is settled — finished, or parked on its
 * human — nothing is in progress any more. A handoff that failed or was
 * cancelled keeps its reason; one that completed, or never started, leaves
 * the thread's own outcome to speak.
 */
export function deriveHandoffStatus(session: RelaySession | undefined) {
  const round = session?.collaborationRounds?.find(
    (item) => item.roundId === session.activeRoundId,
  );
  const context = round?.handoffContext;
  if (!session || !round || !context) return null;
  const run = session.agentRuns
    .filter((item) => item.assignmentId === context.assignmentId)
    .at(-1);
  const settled = isTerminalSessionStatus(session.status) || isAwaitingHuman(session);
  let status: HandoffStatus;
  if (run && FINISHED_RUN.has(run.status)) {
    status = run.status as HandoffStatus;
  } else if (session.status === "failed" || session.status === "cancelled") {
    status = session.status;
  } else if (settled) {
    return null;
  } else {
    status = deliveryStatus(session.events, round, context.assignmentId, run);
  }
  if (status === "completed" && settled) return null;
  const cancellation = status === "cancelled"
    ? session.decisions.filter((decision) => decision.kind === "cancel").at(-1)?.note
    : undefined;
  const sourceId = context.sourceAgentId
    ?? (context.sourceRunId ? session.agentRuns.find((item) => item.id === context.sourceRunId)?.logicalAgentId : undefined);
  return {
    status,
    ...(sourceId ? { sourceId } : {}),
    targetId: context.targetAgentId,
    target: context.targetDisplayName || context.targetAgentId || context.targetExecutor,
    note: context.note,
    reason: status === "failed" || status === "cancelled"
      ? cancellation || session.finalOutcome
      : undefined,
  };
}

export type HandoffPlacement =
  | { position: "before"; index: number }
  | { position: "after"; index: number }
  | { position: "trailing"; index: -1 }
  | { position: "hidden"; index: -1 };

type PlacementMessage = { kind: string; id: string; runId?: string; continued?: boolean };

export function isRoundInEvents(
  events: readonly RelayEvent[] | undefined,
  roundId: string | undefined,
): boolean {
  if (!events?.length || !roundId) return false;
  return events.some(
    (event) => event.type === "collaboration.round.started" && event.manifest.roundId === roundId,
  );
}

function handoffDecisionEventId(
  events: readonly RelayEvent[] | undefined,
  roundId: string,
): string | undefined {
  if (!events?.length) return undefined;
  const expectedDecisionId = `dec_${roundId}`;
  let matchedByOrder: string | undefined;
  for (const event of events) {
    if (event.type === "human.decision" && event.decision.kind === "handoff") {
      if (event.decision.id === expectedDecisionId) return event.id;
      matchedByOrder = event.id;
    } else if (event.type === "collaboration.round.started") {
      if (event.manifest.roundId === roundId) return matchedByOrder;
      matchedByOrder = undefined;
    }
  }
  return undefined;
}

/**
 * Latest user message event recorded before `roundId` started.
 * Used to keep transfer cards anchored to the turn that triggered them
 * when no agent turn exists yet (or a user initiated the transfer directly).
 */
export function userMessageBeforeRound(
  events: readonly RelayEvent[] | undefined,
  roundId: string | undefined,
  sessionId?: string,
): string | undefined {
  if (!events?.length || !roundId) return undefined;
  let lastUserMessageId: string | undefined = sessionId ? `${sessionId}:goal` : undefined;
  for (const event of events) {
    if (event.type === "user.message") lastUserMessageId = event.id;
    else if (event.type === "collaboration.round.started" && event.manifest.roundId === roundId) {
      return lastUserMessageId;
    }
  }
  return undefined;
}

/**
 * Contextual transcript slot for the active handoff card.
 * Prefers the target agent turn (right before it), then the handoff decision
 * message (right after it), then the source turn (right after it), then the
 * user message that triggered the round. Omits the card if its round belongs
 * to unloaded earlier history (`eventStart > 0`), and falls back to trailing
 * only when none of those anchors exist in the loaded transcript.
 */
export function placeHandoffStatus(
  session: RelaySession | undefined,
  displayMessages: readonly PlacementMessage[],
  runsById: ReadonlyMap<string, Pick<Run, "assignmentId">>,
): HandoffPlacement {
  const round = session?.collaborationRounds?.find(
    (item) => item.roundId === session.activeRoundId,
  );
  const context = round?.handoffContext;
  if (!session || !round || !context) return { position: "trailing", index: -1 };

  const targetIndex = displayMessages.findIndex(
    (msg) => msg.kind === "agent" && msg.runId !== undefined && runsById.get(msg.runId)?.assignmentId === context.assignmentId,
  );
  if (targetIndex >= 0) return { position: "before", index: targetIndex };

  const decisionEventId = handoffDecisionEventId(session.events, round.roundId);
  if (decisionEventId) {
    const decisionIndex = displayMessages.findIndex(
      (msg) => msg.kind === "system" && msg.id === decisionEventId,
    );
    if (decisionIndex >= 0) return { position: "after", index: decisionIndex };
  }

  if (context.sourceRunId) {
    let sourceIndex = -1;
    for (let i = displayMessages.length - 1; i >= 0; i -= 1) {
      const msg = displayMessages[i]!;
      if (msg.kind === "agent" && msg.runId === context.sourceRunId) {
        if (!msg.continued) return { position: "after", index: i };
        if (sourceIndex < 0) sourceIndex = i;
      }
    }
    if (sourceIndex >= 0) return { position: "after", index: sourceIndex };
  }

  const userMsgId = userMessageBeforeRound(session.events, round.roundId, session.id);
  if (userMsgId) {
    const userIndex = displayMessages.findIndex((msg) => msg.kind === "user" && msg.id === userMsgId);
    if (userIndex >= 0) return { position: "after", index: userIndex };
  }

  if ((session.eventStart ?? 0) > 0 && !isRoundInEvents(session.events, round.roundId)) {
    return { position: "hidden", index: -1 };
  }

  return { position: "trailing", index: -1 };
}

/**
 * Latest delivery state of the handoff's attempt. Running is sticky — a late
 * `queued` frame cannot undo execution evidence. Scans back from the newest
 * event and stops at the round's own start, since nothing before it can
 * belong to this round.
 */
function deliveryStatus(
  events: readonly RelayEvent[],
  round: Round,
  assignmentId: string,
  run: Run | undefined,
): HandoffStatus {
  let latest: HandoffStatus | undefined;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.type === "collaboration.round.started" && event.manifest.roundId === round.roundId) break;
    if (
      event.type === "collaboration.delivery"
      && event.roundId === round.roundId
      && event.assignmentId === assignmentId
      && (!run || event.runId === run.id)
    ) {
      if (event.status === "running") return "running";
      latest ??= event.status;
    }
    // Older daemons do not acknowledge execution. Their output is evidence;
    // agent.started alone only proves backend staging.
    if (
      run
      && (event.type === "agent.output" || event.type === "agent.output.batch" || event.type === "agent.collaboration")
      && event.runId === run.id
    ) {
      return "running";
    }
  }
  return latest ?? "accepted";
}
