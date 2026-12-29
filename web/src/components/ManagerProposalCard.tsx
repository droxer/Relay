"use client";
import "../styles/features/manager-proposal.css";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { applyManagerProposal, dismissManagerProposal } from "../api-client/project-manager";
import type { AppliedManagerProposal, ManagerDependencies, ManagerFields, ManagerProposal, ProposalWorkflow, ApplyManagerInput } from "../domain-types/project-manager";
import { ProposalAssignment } from "./ProposalAssignment";
import { Alert } from "./ui/alert";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";
import { navigateToAppPath } from "../lib/appRoute";

export function ManagerProposalCard({ projectId, proposal, disabled, onChanged, agents = [], teams = [], workflows = [] }: {
  projectId: string; proposal: ManagerProposal; disabled: boolean; onChanged: (applied?: AppliedManagerProposal) => void;
  workflows?: ProposalWorkflow[];
  agents?: Array<{id: string; displayName: string}>; teams?: Array<{id: string; displayName: string}>;
}) {
  const { t } = useTranslation();
  const [selected, setSelected] = useState(proposal.operations.map(op => op.id));
  const [source, setSource] = useState("");
  const hasCreate = proposal.operations.some(op => op.kind === "create" && selected.includes(op.id));
  const discussionRoundId = hasCreate && source ? source : undefined;
  const [edits, setEdits] = useState<Record<string, ManagerFields>>({});
  const [versions, setVersions] = useState<Record<string, number>>({});
  const [links, setLinks] = useState<Record<string, ManagerDependencies>>({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const application = useRef<{ fingerprint: string; key: string } | null>(null);
  const edit = (id: string, fields: ManagerFields) => setEdits(old => ({ ...old, [id]: fields }));
  const pending = proposal.state === "pending";
  const reviews: NonNullable<ApplyManagerInput["workflowReviews"]> = {};
  const stale = new Set<string>();
  for (const op of proposal.operations) {
    if (op.kind !== "create") continue;
    const draft = edits[op.id] ?? op.fields;
    const id = draft.assignedWorkflowId;
    const version = versions[op.id] ?? op.workflowVersion;
    if (id && !workflows.some(w => w.id === id && w.available && w.version === version)) stale.add(op.id);
    if (!selected.includes(op.id)) continue;
    if (id && version) reviews[op.id] = { id, version };
    else if (op.fields.assignedWorkflowId) reviews[op.id] = null;
  }
  const blocked = selected.some(id => stale.has(id));
  const beforeValue = (name: string, value: unknown) => {
    if (value == null || value === "") return t("project_manager.none");
    if (name === "assignedAgentId" || name === "assignedTeamId") return (name === "assignedAgentId" ? agents : teams).find(a => a.id === value)?.displayName ?? t("project_manager.agent_unavailable");
    if (name === "priority") return t(`backlog.priorities.${String(value)}`);
    return Array.isArray(value) ? value.join(", ") : String(value);
  };
  async function apply() {
    if (busy || blocked) return;
    const fields = Object.fromEntries(Object.entries(edits).filter(([id]) => selected.includes(id)));
    const dependencies = Object.fromEntries(Object.entries(links).filter(([id]) => selected.includes(id)));
    const fingerprint = JSON.stringify({ selected, fields, dependencies, reviews, discussionRoundId });
    if (application.current?.fingerprint !== fingerprint) application.current = { fingerprint, key: crypto.randomUUID() };
    setBusy(true); setError("");
    try {
      const applied = await applyManagerProposal(projectId, proposal.id, { operationIds: selected, fields, dependencies, discussionRoundId,
        ...(Object.keys(reviews).length ? { workflowReviews: reviews } : {}),
        expectedRevision: proposal.revision, idempotencyKey: application.current!.key });
      onChanged(applied);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      if (message.includes("manager_workflow_")) {
        setError(t("project_manager.workflow_changed"));
        onChanged();
      } else setError(message);
    }
    finally { setBusy(false); }
  }
  async function dismiss() {
    setBusy(true); setError("");
    try { await dismissManagerProposal(projectId, proposal.id); onChanged(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  }
  const status = t(`project_manager.proposal_${proposal.state}`);
  return <section className="manager-proposal" aria-label={t("project_manager.changes")} data-settled={!pending || undefined}>
    <h3>{t("project_manager.changes")}</h3>
    <p role="status">{status}</p>
    {pending && hasCreate && Boolean(proposal.discussionRefs?.length) && <div className="manager-field">
      <label htmlFor={`${proposal.id}-discussion`}>{t("project_manager.source_discussion")}</label>
      <select id={`${proposal.id}-discussion`} disabled={disabled || busy} value={source}
        onChange={event => setSource(event.target.value)}>
        <option value="">{t("project_manager.no_discussion")}</option>
        {proposal.discussionRefs?.map(ref => <option key={ref.roundId} value={ref.roundId}>
          {new Date(ref.timestamp).toLocaleString()} · {ref.topic}
        </option>)}
      </select>
      <small>{t("project_manager.source_hint")}</small>
    </div>}
    {proposal.state === "applied" && proposal.operations.map(op => op.kind === "create" && op.taskId && op.atApplication ?
      <p key={op.id}><a href={`/projects/${encodeURIComponent(projectId)}?task=${encodeURIComponent(op.taskId)}`}>{op.fields.title}</a>
        <span className="manager-before"> · {t(`project_manager.applied_${op.atApplication}`)}</span></p> : null)}
    {pending ? proposal.operations.map((op, index) => {
      const draft = edits[op.id] ?? op.fields;
      const fields = op.kind === "create" ? { ...draft, description: draft.description ?? "" } : draft;
      const { after, afterTaskIds } = links[op.id] ?? op;
      const earlier = proposal.operations.slice(0, index).filter(item => item.kind === "create" && item.key);
      const full = after.length + afterTaskIds.length >= 10;
      function toggle(field: keyof ManagerDependencies, key: string, checked: boolean) {
        const current = { after, afterTaskIds };
        const values = checked ? [...current[field], key] : current[field].filter(value => value !== key);
        setLinks(old => ({ ...old, [op.id]: { ...current, [field]: values } }));
      }
      const label = op.title || fields.title || op.taskId || op.key || op.id;
      return <fieldset key={op.id} disabled={!pending || disabled || busy} className="manager-operation">
        <legend><label className="inline-cluster"><Checkbox disabled={disabled || busy} checked={selected.includes(op.id)} onCheckedChange={(checked) => setSelected(old => checked ? [...old, op.id] : old.filter(id => id !== op.id))} /> {label}</label></legend>
        {op.taskId ? <a href={`/projects/${encodeURIComponent(projectId)}?task=${encodeURIComponent(op.taskId)}`} onClick={event => {
          if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
          event.preventDefault(); void navigateToAppPath(event.currentTarget.getAttribute("href")!);
        }}>{t("project_manager.open_task")}</a> : null}
        {Object.entries(fields).map(([name, value]) => {
          if (op.kind === "create" && ["assignedAgentId", "assignedTeamId", "assignedWorkflowId"].includes(name)) return null;
          const id = `${proposal.id}-${op.id}-${name}`;
          return <div key={name} className="manager-field">
            <label htmlFor={id}>{t(`project_manager.field_${name}`)}</label>
            {op.before && name in op.before ? <p className="manager-before">{t("project_manager.before", { value: beforeValue(name, op.before[name as keyof ManagerFields]) })}</p> : null}
            {name === "description" ? <Textarea id={id} value={String(value ?? "")} onChange={e => edit(op.id, { ...draft, description: e.target.value })} /> :
              name === "priority" ? <select id={id} value={String(value)} onChange={e => edit(op.id, { ...draft, priority: e.target.value })}>{["low", "normal", "high"].map(priority => <option key={priority} value={priority}>{t(`backlog.priorities.${priority}`, {defaultValue:priority})}</option>)}</select> :
              name === "assignedAgentId" || name === "assignedTeamId" ? <select id={id} value={String(value ?? "")} onChange={e => edit(op.id, {...draft,[name]:e.target.value || null})}>
                <option value="">{t("project_manager.none")}</option>
                {(name === "assignedAgentId" ? agents : teams).map(a => <option key={a.id} value={a.id}>{a.displayName}</option>)}
                {value && !(name === "assignedAgentId" ? agents : teams).some(a => a.id === value) ? <option value={String(value)}>{t("project_manager.agent_unavailable")}</option> : null}
              </select> :
              <Input id={id} type={name === "dueDate" ? "date" : "text"} value={Array.isArray(value) ? value.join(", ") : String(value ?? "")} onChange={e => edit(op.id, { ...draft, [name]: name === "tags" ? e.target.value.split(",").map(s => s.trim()).filter(Boolean) : (e.target.value || (name === "title" ? "" : null)) })} />}
          </div>;
        })}
        {op.kind === "create" && <ProposalAssignment id={`${proposal.id}-${op.id}-assignment`}
          fields={draft} agents={agents} teams={op.fields.assignedTeamId ? teams : []}
          workflows={workflows} stale={stale.has(op.id)} rationale={op.rationale}
          onChange={(next, version) => {
            edit(op.id, next);
            if (version) setVersions(old => ({ ...old, [op.id]: version }));
            setError("");
          }} />}
        {(op.kind !== "update" || op.after.length || op.afterTaskIds.length) && (earlier.length || op.afterTaskIds.length) ?
          <div className="manager-field" role="group" aria-label={t("prerequisites.title")}>
            <span>{t("prerequisites.title")}</span>
            {earlier.map(item => {
              const key = item.key!;
              const checked = after.includes(key);
              return <label key={item.id} className="flex min-h-11 items-center gap-2">
                <Checkbox checked={checked} disabled={disabled || busy || (!checked && (full || !selected.includes(item.id)))}
                  onCheckedChange={value => toggle("after", key, value)} />
                {edits[item.id]?.title || item.fields.title || key}
              </label>;
            })}
            {op.afterTaskIds.map(id => <label key={id} className="flex min-h-11 items-center gap-2">
              <Checkbox checked={afterTaskIds.includes(id)} disabled={disabled || busy || (full && !afterTaskIds.includes(id))}
                onCheckedChange={value => toggle("afterTaskIds", id, value)} />
              {id}
            </label>)}
          </div> : null}
      </fieldset>;
    }) : null}
    {error ? <Alert>{error}</Alert> : null}
    {pending ? <div className="manager-actions"><Button disabled={disabled || busy || blocked || selected.length === 0} onClick={() => void apply()}>{t("project_manager.apply")}</Button><Button variant="ghost" disabled={disabled || busy} onClick={() => void dismiss()}>{t("project_manager.dismiss")}</Button></div> : null}
  </section>;
}
