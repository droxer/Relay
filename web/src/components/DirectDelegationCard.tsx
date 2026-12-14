import { Button } from "./ui/button";
import { useTranslation } from "react-i18next";
import type { DirectDelegationView } from "../lib/directDelegations";

export function DirectDelegationCard({ delegation, names, onFollowUp }: {
  delegation: DirectDelegationView;
  onFollowUp?: (name: string) => void;
  names?: Record<string, string>;
}) {
  const { t } = useTranslation();
  const requester = names?.[delegation.requestedByAgentId] ?? t("delegation.requester");
  const target = names?.[delegation.targetAgentId] ?? t("delegation.delegate");
  const report = delegation.child?.workResult;
  return (
    <details className="direct-delegation">
      <summary>
        <span>{t("delegation.receipt", { requester: `@${requester}`, target: `@${target}` })}</span>
        <span className="direct-delegation-objective">{delegation.objective}</span>
        <span className="direct-delegation-status">{t(`delegation.status.${delegation.status}`)}</span>
      </summary>
      {delegation.context ? <p>{delegation.context}</p> : null}
      <h3>{t("delegation.expected_outputs")}</h3>
      <ul>{delegation.expectedOutputs.map((output) => <li key={output}>{output}</li>)}</ul>
      <h3>{t("delegation.acceptance_criteria")}</h3>
      <ul>{delegation.acceptanceCriteria.map((criterion) => <li key={criterion}>{criterion}</li>)}</ul>
      {report ? (
        <>
          <h3>{t("delegation.returned_report", { target })}</h3>
          <p>{t(`delegation.work_status.${report.status}`)}{report.note ? `: ${report.note}` : ""}</p>
          {report.evidence.length ? (
            <details>
              <summary>{t("delegation.evidence", { count: report.evidence.length })}</summary>
              <ul>{report.evidence.map((evidence, index) => <li key={index}>{evidence}</li>)}</ul>
            </details>
          ) : null}
          {onFollowUp && names?.[delegation.targetAgentId] ? (
            <Button type="button" variant="outline" size="xs" onClick={() => onFollowUp(target)}>
              {t("delegation.follow_up", { target })}
            </Button>
          ) : null}
        </>
      ) : delegation.child?.status === "failed" ? <p>{t("delegation.runtime_failed", { target })}</p> : null}
      <p className="direct-delegation-note">{t("delegation.accountability", { requester })}</p>
    </details>
  );
}
