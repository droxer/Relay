import type { AgentRun, CollaborationRoundManifest, RelaySession } from "relay-core";

export type DirectDelegationStatus = "queued" | "working" | "returned" | "resuming" | "reported_done" | "needs_attention" | "cancelled";
export type DirectDelegationView = NonNullable<CollaborationRoundManifest["delegation"]> & {
  requesterRunId?: string;
  child?: AgentRun;
  status: DirectDelegationStatus;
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
  const receipts = (session.collaborationRounds ?? []).flatMap(({ delegation }) => delegation ? [delegation] : []);
  const requesterAssignments = new Set(receipts.map((receipt) => receipt.requesterAssignmentId));
  return receipts.map((receipt) => {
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
    return { ...receipt, requesterRunId: latestRun(receipt.requesterAssignmentId)?.id, child, status };
  });
}
