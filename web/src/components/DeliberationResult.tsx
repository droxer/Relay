import { conversationFor, discussionBot, discussionStage } from "../lib/discussion";
import { BotDiscussionProgress } from "./BotDiscussionProgress";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { setDiscussionPaused } from "../api-client/sessions";
import { parseAgentStream } from "../lib/agent-stream/parse";
import { relayApiEndpoint } from "../lib/apiOrigin";
import type { AgentName, RelaySession } from "../types";
import { ActionImport, DisclosureChevron, ICON } from "./icons";
import { IdentityMark } from "./IdentityMark";
import { ProfileImage } from "./ProfileImage";
import { StateMark, type StateTone } from "./StateMark";

type AdjudicationStatus = "consensus" | "decided" | "unresolved";

type ParsedOutcome = {
  roundNumber: string | null;
  status: AdjudicationStatus | null;
  label: string;
  adviceOnly: boolean;
  disagreement: string;
  recommendation: string;
  rationale: string;
};

const OUTCOME_STATUS_BY_LABEL: Record<string, AdjudicationStatus> = {
  "意见一致": "consensus",
  "分歧已裁决": "decided",
  "达到讨论上限，请负责人判断": "unresolved",
};

function statusPresentation(status: AdjudicationStatus | null, blocked: boolean): {
  tone: StateTone;
  badgeVariant: "success" | "neutral" | "warning";
} {
  if (status === "unresolved" || blocked) return { tone: "warn", badgeVariant: "warning" };
  if (status === "consensus") return { tone: "good", badgeVariant: "success" };
  return { tone: "neutral", badgeVariant: "neutral" };
}

function parseOutcomeSummary(summary: string): ParsedOutcome | null {
  const match = summary.match(
    /^(?:第\s*(\d+)\s*轮\s*·\s*)?([^\n（(]+?)(?:[（(](仅建议)[）)])?\n分歧与少数意见：([\s\S]*?)\n建议：([\s\S]*?)\n依据：([\s\S]*)$/,
  );
  if (!match) return null;
  const [, roundNumber, rawLabel, adviceTag, disagreement, recommendation, rationale] = match;
  const label = rawLabel.trim();
  return {
    roundNumber: roundNumber ?? null,
    status: OUTCOME_STATUS_BY_LABEL[label] ?? null,
    label,
    adviceOnly: Boolean(adviceTag),
    disagreement: disagreement.trim(),
    recommendation: recommendation.trim(),
    rationale: rationale.trim(),
  };
}

type DiscussionRound = NonNullable<RelaySession["collaborationRounds"]>[number];

type ParticipantEntry = {
  agentId: string;
  name: string;
  imageUrl?: string;
  isArbiter: boolean;
};

function resolveParticipants(
  plan: DiscussionRound | undefined,
  logicalAgentNames: Record<string, string> | undefined,
  logicalAgentImages: Record<string, string> | undefined,
  t: TFunction,
): ParticipantEntry[] {
  if (!plan?.deliberation) return [];
  const arbiterId = plan.deliberation.arbiterAgentId;
  if (!arbiterId) return [];
  const ids: string[] = [];
  const seen = new Set<string>();
  const push = (agentId: string | undefined) => {
    if (!agentId || seen.has(agentId)) return;
    seen.add(agentId);
    ids.push(agentId);
  };
  for (const assignment of plan.assignments ?? []) {
    if (!assignment.synthesizer) push(assignment.agentId);
  }
  for (const agentId of Object.keys(plan.participantNames ?? {})) {
    push(agentId);
  }
  if (ids.length > 0 || plan.participantNames?.[arbiterId] || logicalAgentNames?.[arbiterId]) {
    push(arbiterId);
  }
  return ids.map((agentId) => ({
    agentId,
    name: plan.participantNames?.[agentId] || logicalAgentNames?.[agentId] || t("backlog.agent"),
    imageUrl: logicalAgentImages?.[agentId],
    isArbiter: agentId === arbiterId,
  })).filter((entry) => Boolean(plan.participantNames?.[entry.agentId] || logicalAgentNames?.[entry.agentId] || (plan.assignments?.length ?? 0) > 0));
}

export function DiscussionProgress({ session, readOnly, queueCause, onStop }: {
  onStop?: () => void;
  session: RelaySession;
  readOnly?: boolean;
  queueCause?: import("../lib/queuedRun").QueueCause;
}) {
  const { t } = useTranslation();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const plan = session.collaborationRounds?.at(-1);
  if (!plan || plan.roundId !== session.activeRoundId || plan.deliberation?.mode !== "open") return null;
  const runs = new Map(session.agentRuns.filter(run => !run.rewound).map(run => [run.assignmentId, run.status]));
  const chat = plan.deliberation.conversational;
  const index = chat ? Math.max(0, plan.assignments.findIndex(item => runs.get(item.assignmentId) === "running"))
    : plan.assignments.findIndex(item => runs.get(item.assignmentId) !== "completed");
  const current = plan.assignments[index];
  if (!current) return null;
  const paused = session.discussionPaused;
  const active = plan.assignments.filter(item => runs.get(item.assignmentId) === "running");
  const speaker = (active.length || chat ? active : [current]).map(item => plan.participantNames?.[item.agentId]).filter(Boolean).join(", ");
  const stage = discussionStage(current);
  const chatStatus = paused
    ? speaker ? t("deliberation.finishing", { speaker }) : t("deliberation.paused")
    : queueCause ? t(queueCause === "offline" ? "deliberation.offline" : "deliberation.waiting")
    : speaker ? t("deliberation.replying", { speaker }) : t("deliberation.chatting");
  return (
    <div className="deliberation-head">
      <span className="deliberation-summary" role="status">
        {chat ? chatStatus : <>
          {speaker && <span translate="no">{speaker} · </span>}
          {t(`deliberation.${stage}`)} · {plan.assignments.filter(item => runs.get(item.assignmentId) === "completed").length + 1}/{plan.assignments.length}
          {paused && ` · ${t(active.length ? "deliberation.pausing" : "deliberation.paused")}`}
        </>}
      </span>
      {!readOnly && (!current.synthesizer || runs.get(current.assignmentId) !== "running") ? (
        <Button type="button" size="xs" variant="outline" disabled={pending}
          aria-description={!paused && active.length ? t("deliberation.pausing") : undefined}
          onClick={async () => {
            setFailed(false);
            setPending(true);
            try {
              await setDiscussionPaused(session.id, plan.roundId, !paused);
            } catch {
              setFailed(true);
            } finally {
              setPending(false);
            }
          }}>{t(paused ? "deliberation.resume" : "deliberation.pause")}</Button>
      ) : null}
      {discussionBot(plan) && !readOnly && onStop && (
        <Button type="button" size="xs" variant="outline" onClick={onStop}>{t("deliberation.stop")}</Button>
      )}
      {discussionBot(plan) && <BotDiscussionProgress thread={session.id} round={plan.roundId} names={plan.participantNames} />}
      {failed && <span role="alert">{t("deliberation.pause_error")}</span>}
    </div>
  );
}

export function DeliberationResult({
  session,
  logicalAgentNames,
  logicalAgentImages,
}: {
  session?: RelaySession;
  logicalAgentNames?: Record<string, string>;
  logicalAgentImages?: Record<string, string>;
}) {
  const { t } = useTranslation();
  const discussions = useMemo(() => {
    const starts = new Map<string, number>();
    for (const run of session?.agentRuns ?? []) {
      if (!run.rewound && run.assignmentId) starts.set(run.assignmentId, (starts.get(run.assignmentId) ?? 0) + 1);
    }
    return (session?.collaborationRounds ?? []).filter((plan) => plan.deliberation && !plan.deliberation.conversational).map((plan, index) => ({
      id: plan.roundId,
      number: index + 1,
      count: starts.get(plan.assignments?.[0]?.assignmentId) ?? 0,
      plan,
    })).filter((item) => item.count && !(item.id === session?.activeRoundId && session?.status === "running"));
  }, [session?.agentRuns, session?.collaborationRounds, session?.activeRoundId, session?.status]);

  if (!session) return null;
  const last = session.collaborationRounds?.at(-1);
  const summary = last?.deliberation && !last.deliberation.conversational ? session.finalOutcome : undefined;
  if (!summary && !discussions.length) return null;

  const parsed = summary ? parseOutcomeSummary(summary) : null;
  const blocked = session.workOutcome === "blocked";
  const statusStyle = statusPresentation(parsed?.status ?? null, blocked);
  const threadId = session.id;
  const latest = discussions.at(-1);
  const rosterPlan = summary && last?.deliberation ? last : latest?.plan;
  const open = rosterPlan?.deliberation?.mode === "open";
  const participants = resolveParticipants(rosterPlan, logicalAgentNames, logicalAgentImages, t);

  function downloads(item: (typeof discussions)[number]) {
    const group = item.plan.deliberation?.mode === "open";
    const url = relayApiEndpoint(`/threads/${encodeURIComponent(threadId)}/deliberations/${encodeURIComponent(item.id)}/export`);
    return (
      <div key={item.id} className="deliberation-export-row">
        <span className="deliberation-export-label meta-text tabular-nums">{t("deliberation.export", { number: item.number })}</span>
        <div className="deliberation-export-links">
          {!group && Array.from({ length: item.count }, (_, index) => (
            <a key={index} className="deliberation-export-link" href={`${url}?ballot=${index + 1}`} download>
              <ActionImport size={ICON.xs} aria-hidden="true" />
              <span>{t("deliberation.round", { number: index + 1 })}</span>
            </a>
          ))}
          {group || item.count > 1 ? (
            <a className="deliberation-export-link" href={url} download>
              <ActionImport size={ICON.xs} aria-hidden="true" />
              <span>{t("deliberation.all")}</span>
            </a>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <section className="deliberation-result" aria-label={t("deliberation.result")}>
      <header className="deliberation-result-head">
        <h3 className="deliberation-result-title">{t("deliberation.result")}</h3>
        {parsed?.roundNumber ? (
          <span className="deliberation-result-round meta-text tabular-nums">
            {t("deliberation.round", { number: parsed.roundNumber })}
          </span>
        ) : null}
        {parsed ? (
          <Badge variant={statusStyle.badgeVariant} size="compact">
            <StateMark tone={statusStyle.tone} />
            <span>{open && parsed.status ? t(`deliberation.status_${parsed.status}`) : parsed.label}</span>
          </Badge>
        ) : blocked ? (
          <Badge variant="warning" size="compact">
            <StateMark tone="warn" />
            <span>{t("deliberation.status_unresolved")}</span>
          </Badge>
        ) : null}
        {parsed?.adviceOnly ? (
          <span className="deliberation-result-advice ms-auto meta-text">{t("deliberation.advice_only")}</span>
        ) : null}
      </header>

      {participants.length > 0 ? (
        <div className="deliberation-roster">
          <span className="deliberation-roster-label meta-text flex-none">{t("deliberation.participants")}</span>
          <ul className="deliberation-roster-list" aria-label={t("deliberation.participants")}>
            {participants.map((participant) => (
              <li
                key={participant.agentId}
                className="deliberation-participant"
                data-arbiter={participant.isArbiter ? "" : undefined}
              >
                <span className="deliberation-participant-avatar" aria-hidden="true">
                  <ProfileImage
                    src={participant.imageUrl}
                    alt=""
                    fallback={<IdentityMark kind="agent" />}
                  />
                </span>
                <span className="deliberation-participant-name" translate="no">
                  {participant.name}
                </span>
                {participant.isArbiter ? (
                  <Badge variant="neutral" size="compact">
                    {t(open ? "deliberation.moderator" : "deliberation.arbiter_tag")}
                  </Badge>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {parsed ? (
        <dl className="deliberation-fields">
          <div className="deliberation-field">
            <dt>{t("deliberation.recommendation")}</dt>
            <dd>{parsed.recommendation}</dd>
          </div>
          <div className="deliberation-field deliberation-field--minority">
            <dt>{t("deliberation.disagreement")}</dt>
            <dd>{parsed.disagreement}</dd>
          </div>
          <div className="deliberation-field deliberation-field--inset">
            <dt>{t("deliberation.rationale")}</dt>
            <dd>{parsed.rationale}</dd>
          </div>
        </dl>
      ) : summary ? (
        <p className="deliberation-result-raw">{summary}</p>
      ) : null}

      {summary && blocked ? (
        <p className="deliberation-result-blocked" role="status">
          <StateMark tone="warn" />
          <span>{t("deliberation.blocked")}</span>
        </p>
      ) : null}

      {summary ? <p className="deliberation-result-note meta-text m-0">{t("deliberation.evidence")}</p> : null}

      {latest ? (
        <div className="deliberation-exports">
          {downloads(latest)}
          {discussions.length > 1 ? (
            <details className="deliberation-earlier grid gap-(--sp-2) min-w-0">
              <summary>
                <DisclosureChevron size={ICON.xs} aria-hidden="true" />
                <span>{t("deliberation.earlier")}</span>
              </summary>
              <div className="deliberation-earlier-list">
                {discussions.slice(0, -1).reverse().map(downloads)}
              </div>
            </details>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

export function discussionReply(agent: AgentName, stdout: string, t: TFunction, stage = "independent") {
  const last = [...parseAgentStream(agent, stdout)].reverse().find((segment) => segment.kind === "text");
  let reply: Record<string, unknown> | null;
  try {
    reply = JSON.parse(last?.text ?? stdout) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!reply || typeof reply !== "object") return null;

  const isArbiter = typeof reply.status === "string" && reply.status.trim().length > 0;
  const fields = isArbiter
    ? (["recommendation", "disagreement", "rationale"] as const)
    : (["position", "support"] as const);
  const values = fields.map((key) => reply?.[key === "support" ? "evidence" : key]);
  if (!values.every((value): value is string => typeof value === "string" && value.trim().length > 0)) return null;

  const rawStatus = isArbiter ? String(reply.status).trim() : null;
  const knownStatus: AdjudicationStatus | null =
    rawStatus === "consensus" || rawStatus === "decided" || rawStatus === "unresolved" ? rawStatus : null;
  const style = statusPresentation(knownStatus, knownStatus === "unresolved");

  return (
    <div className={`deliberation-reply${isArbiter ? " deliberation-reply--arbiter" : ""}`}>
      <div className="deliberation-reply-head">
        <Badge variant="neutral" size="compact">
          {t(stage !== "independent" ? `deliberation.${stage}` : isArbiter ? "deliberation.arbiter_badge" : "deliberation.submission_badge")}
        </Badge>
        {knownStatus ? (
          <Badge variant={style.badgeVariant} size="compact">
            <StateMark tone={style.tone} />
            <span>{t(`deliberation.status_${knownStatus}`)}</span>
          </Badge>
        ) : null}
      </div>
      <dl className="deliberation-fields">
        {fields.map((key, index) => (
          <div
            key={key}
            className={`deliberation-field${
              key === "disagreement"
                ? " deliberation-field--minority"
                : key === "support" || key === "rationale"
                  ? " deliberation-field--inset"
                  : ""
            }`}
          >
            <dt>{t(`deliberation.${key}`)}</dt>
            <dd>{values[index]}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

export function ConversationEnd({ session, busy, readOnly, onContinue, onSummarize }: {
  busy: boolean;
  session: RelaySession;
  readOnly: boolean;
  onContinue: (text: string) => void;
  onSummarize: () => void | Promise<boolean | void>;
}) {
  const { t } = useTranslation();
  const [sending, setSending] = useState(false);
  const [rejected, setRejected] = useState(false);
  const last = session.collaborationRounds.at(-1);
  const summary = last?.deliberation?.summaryOfRoundId;
  const ending = session.discussionEnd;
  if (busy || !last || session.activeRoundId !== last.roundId || !["completed", "cancelled", "failed"].includes(session.status)) return null;
  const reason = ending?.roundId === last.roundId ? ending.reason : undefined;
  if (!summary && !reason) return null;
  const failed = summary && (session.status !== "completed" || session.workOutcome === "blocked");
  const unanswered = reason ? ending?.unanswered ?? [] : [];
  const bot = discussionBot(conversationFor(session));
  const canSummarize = (!bot || session.workOutcome === "blocked") && Boolean(summary || session.agentRuns.some(run =>
    run.status === "completed" && !run.rewound && last.assignments.some(a => a.assignmentId === run.assignmentId)));
  async function summarize() {
    setSending(true);
    try {
      setRejected(await onSummarize() === false);
    } catch {
      setRejected(true);
    } finally {
      setSending(false);
    }
  }
  return (
    <section className="deliberation-result conversation-end">
      <div className="deliberation-result-head" role="status">
        <strong className="deliberation-result-title">
          {summary ? t(failed ? "deliberation.summary_error" : "deliberation.summarized")
            : t(`deliberation.${reason}`)}
        </strong>
        {unanswered.length > 0 && <span className="meta-text">{t("deliberation.unanswered", { count: unanswered.length })}</span>}
      </div>
      {unanswered.map((text, i) => <p key={i} className="deliberation-result-raw">{text}</p>)}
      {rejected && <span role="alert">{t("deliberation.summary_error")}</span>}
      {!readOnly && <div className="deliberation-result-head">
        <Button type="button" variant="outline" disabled={sending} onClick={() =>
          onContinue([t("deliberation.continue_text"), ...unanswered].join("\n"))}>
          {t(bot ? "deliberation.continue_group" : "deliberation.continue_chat")}
        </Button>
        {canSummarize && (!summary || failed) && (
          <Button type="button" variant="outline" loading={sending} onClick={summarize}>
            {t(bot || failed || rejected ? "deliberation.retry_summary" : "deliberation.summarize")}
          </Button>
        )}
      </div>}
    </section>
  );
}
