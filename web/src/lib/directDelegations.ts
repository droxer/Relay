import type { AgentRun, CollaborationRoundManifest } from "relay-core";
import type { RelaySession } from "../types.js";
import { isRoundInEvents, userMessageBeforeRound } from "./handoffStatus.ts";

export type DirectDelegationStatus = "queued" | "working" | "returned" | "resuming" | "reported_done" | "needs_attention" | "cancelled";
export type DirectDelegationView = NonNullable<CollaborationRoundManifest["delegation"]> & {
  roundId?: string;
  requesterRunId?: string;
  resumeRunId?: string;
  child?: AgentRun;
  status: DirectDelegationStatus;
};

type PlacementMessage = { kind: string; id: string; runId?: string; continued?: boolean };

export type PlacedDelegations = {
  beforeByMessageId: Map<string, DirectDelegationView[]>;
  afterByMessageId: Map<string, DirectDelegationView[]>;
  trailing: DirectDelegationView[];
};

const DELEGATION_REQUEST_PREFIX = /^(?:Please use Direct Delegation to ask|请使用直接委派功能将以下工作交给|請使用直接委派功能將以下工作交給)\s+(@[^\s[\]]+(?:\s+[^\s[\]]+)*?)\s+\[[^\]\n]+\][^\n]*\n([\s\S]+)$/;

/** Present a composer-generated delegation instruction in conversational `@target <task>` form. */
export function formatDelegationRequestDisplay(text: string): string {
  const match = text.match(DELEGATION_REQUEST_PREFIX);
  if (!match) return text;
  const [, target, objective] = match;
  return `${target} ${objective.trimStart()}`;
}

export function directDelegations(session?: RelaySession | null): DirectDelegationView[] {
  if (!session) return [];
  const latestRun = (id: string) => session.agentRuns.filter((run) => run.assignmentId === id).at(-1);
  const executing = (run: AgentRun) => Boolean(run.agentLog) || session.events.some((event) =>
    (event.type === "collaboration.delivery" && event.assignmentId === run.assignmentId && event.status === "running")
    || (event.type === "agent.output" && event.runId === run.id && Boolean(event.text)));
  const receipts = (session.collaborationRounds ?? []).flatMap(({ roundId, delegation }) =>
    delegation ? [{ roundId, delegation }] : []);
  const requesterAssignments = new Set(receipts.map(({ delegation }) => delegation.requesterAssignmentId));
  return receipts.map(({ roundId, delegation: receipt }) => {
    const child = latestRun(receipt.childAssignmentId);
    const resume = latestRun(receipt.resumeAssignmentId);
    let status: DirectDelegationStatus = "queued";
    if (resume && resume.status !== "running") {
      status = "needs_attention";
      if (resume.status === "completed") {
        if (requesterAssignments.has(receipt.resumeAssignmentId)) status = "resuming";
        else if (resume.workResult?.status === "done" && resume.workResult.evidence.length > 0) status = "reported_done";
      }
    } else if (session.status === "cancelled") status = "cancelled";
    else if (resume && executing(resume)) status = "resuming";
    else if (child && child.status !== "running") status = "returned";
    else if (child && executing(child)) status = "working";
    else if (session.status === "failed") status = "needs_attention";
    return {
      ...receipt,
      ...(roundId ? { roundId } : {}),
      requesterRunId: latestRun(receipt.requesterAssignmentId)?.id,
      ...(resume ? { resumeRunId: resume.id } : {}),
      child,
      status,
    };
  });
}

function appendToMap(map: Map<string, DirectDelegationView[]>, id: string, item: DirectDelegationView) {
  const existing = map.get(id);
  if (existing) existing.push(item);
  else map.set(id, [item]);
}

/**
 * Anchor every delegation card to its contextual position in the transcript:
 * 1. After the requester agent's final block (agent-initiated delegation).
 * 2. Before the delegate child's first block (e.g. user-initiated delegation,
 *    where there is no initial requester turn).
 * 3. Before the resumed requester's first block.
 * 4. After the user message that triggered the round.
 * Falls back to trailing only when none of those anchors exist in the transcript.
 */
export function placeDelegations(
  delegations: readonly DirectDelegationView[],
  displayMessages: readonly PlacementMessage[],
  session?: RelaySession | null,
): PlacedDelegations {
  const beforeByMessageId = new Map<string, DirectDelegationView[]>();
  const afterByMessageId = new Map<string, DirectDelegationView[]>();
  const trailing: DirectDelegationView[] = [];
  if (!delegations.length) return { beforeByMessageId, afterByMessageId, trailing };

  const requesterAnchorByRunId = new Map<string, string>();
  const firstMessageByRunId = new Map<string, string>();
  const userMessageIds = new Set<string>();
  for (const msg of displayMessages) {
    if (msg.kind === "user") {
      userMessageIds.add(msg.id);
    } else if (msg.kind === "agent" && msg.runId !== undefined) {
      if (!firstMessageByRunId.has(msg.runId)) firstMessageByRunId.set(msg.runId, msg.id);
      if (!msg.continued) requesterAnchorByRunId.set(msg.runId, msg.id);
    }
  }

  for (const delegation of delegations) {
    const requesterMsgId = delegation.requesterRunId ? requesterAnchorByRunId.get(delegation.requesterRunId) : undefined;
    if (requesterMsgId) {
      appendToMap(afterByMessageId, requesterMsgId, delegation);
      continue;
    }
    const childMsgId = delegation.child?.id ? firstMessageByRunId.get(delegation.child.id) : undefined;
    if (childMsgId) {
      appendToMap(beforeByMessageId, childMsgId, delegation);
      continue;
    }
    const resumeMsgId = delegation.resumeRunId ? firstMessageByRunId.get(delegation.resumeRunId) : undefined;
    if (resumeMsgId) {
      appendToMap(beforeByMessageId, resumeMsgId, delegation);
      continue;
    }
    const userMsgId = userMessageBeforeRound(session?.events, delegation.roundId, session?.id);
    if (userMsgId && userMessageIds.has(userMsgId)) {
      appendToMap(afterByMessageId, userMsgId, delegation);
      continue;
    }
    if ((session?.eventStart ?? 0) > 0 && delegation.roundId && !isRoundInEvents(session?.events, delegation.roundId)) {
      continue;
    }
    trailing.push(delegation);
  }

  return { beforeByMessageId, afterByMessageId, trailing };
}
