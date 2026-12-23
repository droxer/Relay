import { useMemo } from "react";
import { relayApiEndpoint } from "../lib/apiOrigin";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { parseAgentStream } from "../lib/agent-stream/parse";
import type { AgentName, RelaySession } from "../types";

export function DeliberationResult({ session }: { session?: RelaySession }) {
  const { t } = useTranslation();
  const discussions = useMemo(() => {
    const starts = new Map<string, number>();
    for (const run of session?.agentRuns ?? []) {
      if (run.assignmentId) starts.set(run.assignmentId, (starts.get(run.assignmentId) ?? 0) + 1);
    }
    return (session?.collaborationRounds ?? []).filter(plan => plan.deliberation).map((plan, index) => ({
      id: plan.roundId,
      number: index + 1,
      count: starts.get(plan.assignments?.[0]?.assignmentId) ?? 0,
    })).filter(item => item.count && !(item.id === session?.activeRoundId && session?.status === "running"));
  }, [session?.agentRuns, session?.collaborationRounds, session?.activeRoundId, session?.status]);
  if (!session) return null;
  const last = session.collaborationRounds?.at(-1);
  const summary = last?.deliberation && session.finalOutcome;
  if (!summary && !discussions.length) return null;
  const threadId = session.id;
  function downloads(item: typeof discussions[number]) {
    const url = relayApiEndpoint(`/threads/${encodeURIComponent(threadId)}/deliberations/${encodeURIComponent(item.id)}/export`);
    return <div key={item.id} className="flex flex-wrap items-center gap-3 text-sm">
      <span>{t("deliberation.export", { number: item.number })}</span>
      {Array.from({ length: item.count }, (_, index) =>
        <a key={index} className="underline underline-offset-4" href={`${url}?ballot=${index + 1}`} download>
          {t("deliberation.round", { number: index + 1 })}
        </a>)}
      {item.count > 1 && <a className="underline underline-offset-4" href={url} download>{t("deliberation.all")}</a>}
    </div>;
  }
  const latest = discussions.at(-1);
  return <section className="p-4 border rounded-lg" aria-label={t("deliberation.result")}>
    <h3>{t("deliberation.result")}</h3>
    {summary && <>
      <p className="whitespace-pre-wrap break-words">{summary}</p>
      <p>{t("deliberation.evidence")}</p>
      {session.workOutcome === "blocked" ? <p role="status">{t("deliberation.blocked")}</p> : null}
    </>}
    {latest && <div className="mt-3 space-y-2">
      {downloads(latest)}
      {discussions.length > 1 && <details>
        <summary className="cursor-pointer text-sm">{t("deliberation.earlier")}</summary>
        {discussions.slice(0, -1).reverse().map(downloads)}
      </details>}
    </div>}
  </section>;
}

export function discussionReply(agent: AgentName, stdout: string, t: TFunction) {
  const last = [...parseAgentStream(agent, stdout)].reverse().find(segment => segment.kind === "text");
  let reply;
  try {
    reply = JSON.parse(last?.text ?? stdout);
  } catch {
    return null;
  }
  const fields = reply?.status ? ["disagreement", "recommendation", "rationale"] : ["position", "support"];
  const values = fields.map(key => reply?.[key === "support" ? "evidence" : key]);
  if (!values.every(value => typeof value === "string" && value.trim())) return null;
  return <dl className="space-y-2">
    {fields.map((key, index) => <div key={key}>
      <dt className="font-medium">{t(`deliberation.${key}`)}</dt>
      <dd className="whitespace-pre-wrap break-words">{values[index]}</dd>
    </div>)}
  </dl>;
}
