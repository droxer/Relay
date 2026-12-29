"use client";
import "../styles/features/manager-proposal.css";
import { type ReactElement, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { applyManagerProposal, dismissManagerProposal } from "../api-client/project-manager";
import type {
  AppliedManagerProposal, ApplyManagerInput, ManagerDependencies, ManagerFields, ManagerProposal, ProposalWorkflow,
} from "../domain-types/project-manager";
import { navigateToAppPath } from "../lib/appRoute";
import { PREREQUISITES_MAX } from "../lib/taskPrerequisites";
import { ProposalAssignment, type ProposalChoice } from "./ProposalAssignment";
import { ProposalField } from "./ProposalField";
import { Alert } from "./ui/alert";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";

interface ManagerProposalCardProps {
  projectId: string;
  proposal: ManagerProposal;
  disabled: boolean;
  onChanged: (applied?: AppliedManagerProposal) => void;
  workflows?: ProposalWorkflow[];
  agents?: ProposalChoice[];
  teams?: ProposalChoice[];
}

function selectedEntries<T>(entries: Record<string, T>, selected: string[]): Record<string, T> {
  return Object.fromEntries(Object.entries(entries).filter(([id]) => selected.includes(id)));
}

export function ManagerProposalCard({
  projectId, proposal, disabled, onChanged, agents = [], teams = [], workflows = [],
}: ManagerProposalCardProps): ReactElement {
  const { t } = useTranslation();
  const [selected, setSelected] = useState(proposal.operations.map(op => op.id));
  const [source, setSource] = useState("");
  const [edits, setEdits] = useState<Record<string, ManagerFields>>({});
  const [versions, setVersions] = useState<Record<string, number>>({});
  const [links, setLinks] = useState<Record<string, ManagerDependencies>>({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const application = useRef<{ fingerprint: string; key: string } | null>(null);

  const pending = proposal.state === "pending";
  const readOnly = disabled || busy;
  const hasCreate = proposal.operations.some(op => op.kind === "create" && selected.includes(op.id));
  const discussionRoundId = hasCreate && source ? source : undefined;

  const reviews: NonNullable<ApplyManagerInput["workflowReviews"]> = {};
  const stale = new Set<string>();
  for (const op of proposal.operations) {
    if (op.kind !== "create") continue;
    const draft = edits[op.id] ?? op.fields;
    const id = draft.assignedWorkflowId;
    const version = versions[op.id] ?? op.workflowVersion;
    if (id && !workflows.some(workflow => workflow.id === id && workflow.available && workflow.version === version)) {
      stale.add(op.id);
    }
    if (!selected.includes(op.id)) continue;
    if (id && version) {
      reviews[op.id] = { id, version };
    } else if (op.fields.assignedWorkflowId) {
      // An explicit null confirms removal of the proposed Workflow.
      reviews[op.id] = null;
    }
  }
  const blocked = selected.some(id => stale.has(id));

  function taskHref(taskId: string): string {
    return `/projects/${encodeURIComponent(projectId)}?task=${encodeURIComponent(taskId)}`;
  }

  function edit(id: string, fields: ManagerFields): void {
    setEdits(old => ({ ...old, [id]: fields }));
  }

  async function apply(): Promise<void> {
    if (busy || blocked) return;
    const fields = selectedEntries(edits, selected);
    const dependencies = selectedEntries(links, selected);
    const fingerprint = JSON.stringify({ selected, fields, dependencies, reviews, discussionRoundId });
    if (application.current?.fingerprint !== fingerprint) {
      application.current = { fingerprint, key: crypto.randomUUID() };
    }
    setBusy(true);
    setError("");
    try {
      const applied = await applyManagerProposal(projectId, proposal.id, {
        operationIds: selected, fields, dependencies, discussionRoundId,
        ...(Object.keys(reviews).length ? { workflowReviews: reviews } : {}),
        expectedRevision: proposal.revision,
        idempotencyKey: application.current.key,
      });
      onChanged(applied);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      if (message.includes("manager_workflow_")) {
        setError(t("project_manager.workflow_changed"));
        onChanged();
      } else {
        setError(message);
      }
    } finally {
      setBusy(false);
    }
  }

  async function dismiss(): Promise<void> {
    setBusy(true);
    setError("");
    try {
      await dismissManagerProposal(projectId, proposal.id);
      onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  const status = t(`project_manager.proposal_${proposal.state}`);
  return <section className="manager-proposal" aria-label={t("project_manager.changes")} data-settled={!pending || undefined}>
    <h3>{t("project_manager.changes")}</h3>
    <p role="status">{status}</p>
    {pending && hasCreate && Boolean(proposal.discussionRefs?.length) && <div className="manager-field">
      <label htmlFor={`${proposal.id}-discussion`}>{t("project_manager.source_discussion")}</label>
      <select id={`${proposal.id}-discussion`} disabled={readOnly} value={source}
        onChange={event => setSource(event.target.value)}>
        <option value="">{t("project_manager.no_discussion")}</option>
        {proposal.discussionRefs?.map(ref => <option key={ref.roundId} value={ref.roundId}>
          {new Date(ref.timestamp).toLocaleString()} · {ref.topic}
        </option>)}
      </select>
      <small>{t("project_manager.source_hint")}</small>
    </div>}
    {proposal.state === "applied" && proposal.operations.map(op => op.kind === "create" && op.taskId && op.atApplication ?
      <p key={op.id}><a href={taskHref(op.taskId)}>{op.fields.title}</a>
        <span className="manager-before"> · {t(`project_manager.applied_${op.atApplication}`)}</span></p> : null)}
    {pending ? proposal.operations.map((op, index) => {
      const draft = edits[op.id] ?? op.fields;
      const fields = op.kind === "create" ? { ...draft, description: draft.description ?? "" } : draft;
      const { after, afterTaskIds } = links[op.id] ?? op;
      const earlier = proposal.operations.slice(0, index).filter(item => item.kind === "create" && item.key);
      const full = after.length + afterTaskIds.length >= PREREQUISITES_MAX;
      const allowsPrerequisites = op.kind !== "update" || op.after.length > 0 || op.afterTaskIds.length > 0;
      const hasChoices = earlier.length > 0 || op.afterTaskIds.length > 0;
      function toggle(field: keyof ManagerDependencies, key: string, checked: boolean): void {
        const current = { after, afterTaskIds };
        const values = checked ? [...current[field], key] : current[field].filter(value => value !== key);
        setLinks(old => ({ ...old, [op.id]: { ...current, [field]: values } }));
      }
      const label = op.title || fields.title || op.taskId || op.key || op.id;
      return <fieldset key={op.id} disabled={readOnly} className="manager-operation">
        <legend><label className="inline-cluster">
          <Checkbox disabled={readOnly} checked={selected.includes(op.id)}
            onCheckedChange={checked => setSelected(old => checked ? [...old, op.id] : old.filter(id => id !== op.id))} /> {label}
        </label></legend>
        {op.taskId ? <a href={taskHref(op.taskId)} onClick={event => {
          if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
          event.preventDefault(); void navigateToAppPath(event.currentTarget.getAttribute("href")!);
        }}>{t("project_manager.open_task")}</a> : null}
        {Object.entries(fields).map(([name, value]) => {
          if (op.kind === "create" && ["assignedAgentId", "assignedTeamId", "assignedWorkflowId"].includes(name)) return null;
          return <ProposalField key={name} id={`${proposal.id}-${op.id}-${name}`}
            name={name} value={value} before={op.before} agents={agents} teams={teams}
            onChange={next => edit(op.id, { ...draft, [name]: next })} />;
        })}
        {op.kind === "create" && <ProposalAssignment id={`${proposal.id}-${op.id}-assignment`}
          fields={draft} agents={agents} teams={op.fields.assignedTeamId ? teams : []}
          workflows={workflows} stale={stale.has(op.id)} rationale={op.rationale}
          onChange={(next, version) => {
            edit(op.id, next);
            if (version) setVersions(old => ({ ...old, [op.id]: version }));
            setError("");
          }} />}
        {allowsPrerequisites && hasChoices &&
          <div className="manager-field" role="group" aria-label={t("prerequisites.title")}>
            <span>{t("prerequisites.title")}</span>
            {earlier.map(item => {
              const key = item.key!;
              const checked = after.includes(key);
              return <label key={item.id} className="flex min-h-11 items-center gap-2">
                <Checkbox checked={checked} disabled={readOnly || (!checked && (full || !selected.includes(item.id)))}
                  onCheckedChange={value => toggle("after", key, value)} />
                {edits[item.id]?.title || item.fields.title || key}
              </label>;
            })}
            {op.afterTaskIds.map(id => <label key={id} className="flex min-h-11 items-center gap-2">
              <Checkbox checked={afterTaskIds.includes(id)} disabled={readOnly || (full && !afterTaskIds.includes(id))}
                onCheckedChange={value => toggle("afterTaskIds", id, value)} />
              {id}
            </label>)}
          </div>}
      </fieldset>;
    }) : null}
    {error ? <Alert>{error}</Alert> : null}
    {pending && <div className="manager-actions">
      <Button disabled={readOnly || blocked || selected.length === 0} onClick={() => void apply()}>
        {t("project_manager.apply")}
      </Button>
      <Button variant="ghost" disabled={readOnly} onClick={() => void dismiss()}>
        {t("project_manager.dismiss")}
      </Button>
    </div>}
  </section>;
}
