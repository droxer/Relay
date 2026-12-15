import { useTranslation } from "react-i18next";
import { Button } from "./ui/button";
import { ChevronDownIcon, ICON } from "./icons";
import { TransferHeading } from "./TransferHeading";
import type { DirectDelegationView } from "../lib/directDelegations";

export function DirectDelegationCard({ delegation, names, images, onFollowUp }: {
  onFollowUp?: (name: string) => void;
  images?: Record<string, string>;
  delegation: DirectDelegationView;
  names?: Record<string, string>;
}) {
  const { t } = useTranslation();
  const requester = names?.[delegation.requestedByAgentId] ?? t("delegation.requester");
  const target = names?.[delegation.targetAgentId] ?? t("delegation.delegate");
  const report = delegation.child?.workResult;
  return (
    <details className="direct-delegation" data-status={delegation.status}>
      <summary>
        <TransferHeading
          image={images?.[delegation.requestedByAgentId]}
          label={
            <>
              <span className="sr-only">{t("delegation.receipt", { requester, target })}</span>
              <span aria-hidden="true">{requester} <span className="delegation-to">→ @{target}</span></span>
            </>
          }
          status={t(`delegation.status.${delegation.status}`)}
        />
        <ChevronDownIcon size={ICON.sm} aria-hidden="true" />
        <span className="direct-delegation-objective">{delegation.objective}</span>
      </summary>
      <div className="direct-delegation-body">
        <div className="delegation-request">
          {delegation.context ? <p>{delegation.context}</p> : null}
          {delegation.expectedOutputs.length ? (
            <div>
              <h3>{t("delegation.expected_outputs")}</h3>
              <ul>{delegation.expectedOutputs.map((output) => <li key={output}>{output}</li>)}</ul>
            </div>
          ) : null}
          {delegation.acceptanceCriteria.length ? (
            <div>
              <h3>{t("delegation.acceptance_criteria")}</h3>
              <ul>{delegation.acceptanceCriteria.map((criterion) => <li key={criterion}>{criterion}</li>)}</ul>
            </div>
          ) : null}
        </div>
        {report ? (
          <article aria-label={t("delegation.returned_report", { target })}>
            <TransferHeading
              image={images?.[delegation.targetAgentId]}
              label={target}
              status={t(`delegation.work_status.${report.status}`)}
            />
            {report.note ? <p>{report.note}</p> : null}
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
          </article>
        ) : delegation.child?.status === "failed" ? (
          <p className="delegation-failure">{t("delegation.runtime_failed", { target })}</p>
        ) : null}
        <p className="direct-delegation-note">{t("delegation.accountability", { requester })}</p>
      </div>
    </details>
  );
}
