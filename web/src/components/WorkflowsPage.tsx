"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { deleteWorkflow, RelayApiError, saveWorkflow } from "../api";
import { useInvalidateWorkflows, useStandaloneWorkflows, useWorkflowRecord } from "../hooks/useProjectWorkflows";
import { useUserAgents } from "../hooks/useUserAgents";
import { useUrlSearchState } from "../hooks/useUrlSearchState";
import { computerId as stableComputerId, computerName as stableComputerName } from "../lib/createAgent";
import { nodesAssignedToUser } from "../lib/computerNodes";
import { PREDEFINED_WORKFLOWS } from "../lib/workflowSelection";
import { WORKFLOW_LIMITS } from "../lib/workflowTeamDraft";
import type { CurrentUser, DaemonNodeMonitorRecord, WorkflowPreview } from "../types";
import { ActionAdd, ICON, NavWorkflows } from "./icons";
import { PageHeader } from "./PageHeader";
import { RelayEmptyState } from "./RelayEmptyState";
import { TonePill } from "./StatusPill";
import { ListSkeleton } from "./ListSkeleton";
import { ListRailResizeHandle } from "@/components/ListRailResize";
import { Button } from "@/components/ui/button";
import { useDialogs } from "@/components/ui/DialogProvider";
import { SearchInput } from "@/components/ui/search-input";
import { PredefinedWorkflowIcon } from "./workflow/PredefinedWorkflowIcon";
import { WorkflowEditorForPreview } from "./workflow/WorkflowEditor";
import { WorkflowDetail, WorkflowDetailBack } from "./workflow/WorkflowDetail";
import { workflowProcessMeta } from "./workflow/processMeta";

type WorkflowRow = { id: string; name: string } & (
  | { kind: "preset"; template: typeof PREDEFINED_WORKFLOWS[number] }
  | { kind: "saved"; workflow: WorkflowPreview }
);

export function WorkflowsPage({
  currentUser,
  nodes,
  workflowId,
  onSelectWorkflow,
}: {
  currentUser: CurrentUser;
  nodes: DaemonNodeMonitorRecord[];
  workflowId: string | null;
  onSelectWorkflow: (workflowId: string | null) => void;
}) {
  const { t } = useTranslation();
  const { confirm, prompt } = useDialogs();
  const invalidate = useInvalidateWorkflows();
  const { agents } = useUserAgents(currentUser.userId);
  const query = useStandaloneWorkflows();
  const workflows = useMemo(() => query.data?.workflows ?? [], [query.data]);
  const userComputers = useMemo(
    () => nodesAssignedToUser(nodes, currentUser.userId).filter((node) => !node.retiredAt),
    [nodes, currentUser.userId],
  );
  const computerLabels = useMemo(
    () => new Map(userComputers.map((node) => [stableComputerId(node), stableComputerName(node)])),
    [userComputers],
  );
  const [createOpen, setCreateOpen] = useUrlSearchState(
    "dialog",
    false,
    (value) => value === "create",
    (value) => (value ? "create" : null),
  );
  const [queryText, setQueryText] = useUrlSearchState("q", "", (value) => value ?? "", (value) => value || null);
  const [editing, setEditing] = useState<WorkflowPreview | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const rows = useMemo(() => {
    const entries: WorkflowRow[] = [
      ...PREDEFINED_WORKFLOWS.map((template): WorkflowRow => ({
        kind: "preset", id: `preset:${template}`, name: t(`collab_style.${template}`), template,
      })),
      ...workflows.map((workflow): WorkflowRow => ({
        kind: "saved", id: workflow.id, name: workflow.name, workflow,
      })),
    ];
    return entries.sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: "base" }));
  }, [t, workflows]);

  const agentName = (id: string) => agents.find((agent) => agent.id === id)?.displayName ?? t("backlog.assignment_unavailable_agent");
  const agentImage = (id: string) => agents.find((agent) => agent.id === id)?.profileImageUrl;
  const computerLabelFor = (id?: string | null) => (id ? computerLabels.get(id) ?? id : "");

  const normalized = queryText.trim().toLowerCase();
  const visibleRows = !normalized ? rows : rows.filter((row) => {
    const terms = [row.name];
    if (row.kind === "saved") {
      terms.push(computerLabelFor(row.workflow.computerId));
      for (const step of row.workflow.workflowSteps) {
        terms.push(step.name, agents.find((agent) => agent.id === step.agentId)?.displayName ?? "");
      }
    }
    return terms.join(" ").toLowerCase().includes(normalized);
  });

  const selectedRow = rows.find((row) => row.id === workflowId);
  const selectedWorkflow = selectedRow?.kind === "saved" ? selectedRow.workflow : null;
  const record = useWorkflowRecord(selectedWorkflow);
  const detail = record.data?.workflow;
  const selectedRowRef = useRef<HTMLLIElement>(null);

  useEffect(() => {
    selectedRowRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [selectedRow?.id]);

  const toggleMutation = useMutation({
    mutationFn: (target: WorkflowPreview) => saveWorkflow({ enabled: !target.enabled }, target.id),
    onSuccess: (data) => {
      setActionError(null);
      return invalidate(data, detail ?? null);
    },
    onError: (error) => setActionError(error instanceof Error ? error.message : String(error)),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteWorkflow(id),
    onSuccess: () => {
      setActionError(null);
      onSelectWorkflow(null);
      return invalidate();
    },
    onError: (error) => setActionError(error instanceof Error ? error.message : String(error)),
  });

  const renameMutation = useMutation({
    mutationFn: ({ workflow, name }: { workflow: WorkflowPreview; name: string }) =>
      saveWorkflow({ name, expectedVersion: workflow.version }, workflow.id),
    onSuccess: (data) => {
      setActionError(null);
      return invalidate(data, detail ?? null);
    },
    onError: (error) => setActionError(error instanceof RelayApiError && error.code === "workflow_version_conflict"
      ? t("workflow.rename_conflict") : error instanceof Error ? error.message : String(error)),
  });

  const loading = query.isPending && workflows.length === 0;
  const busy = toggleMutation.isPending || deleteMutation.isPending || renameMutation.isPending;

  async function handleRename(workflow: WorkflowPreview) {
    if (busy) return;
    setActionError(null);
    const result = await prompt({
      title: t("workflow.rename"), message: t("workflow.team_name"),
      defaultValue: workflow.name, confirmLabel: t("thread.rename"),
    });
    if (result === null) return;
    const name = result.trim();
    if (!name || name.length > WORKFLOW_LIMITS.name) {
      setActionError(t(!name ? "workflow.error_required" : "workflow.error_too_long", { limit: WORKFLOW_LIMITS.name }));
      return;
    }
    if (name === workflow.name) return;
    renameMutation.mutate({ workflow, name });
  }

  async function handleDelete(target: WorkflowPreview) {
    if (busy) return;
    const accepted = await confirm({
      title: t("teams.delete_title", { name: target.name }),
      message: t("workflows.delete_message"),
      confirmLabel: t("workflow.delete"),
      tone: "danger",
    });
    if (!accepted) return;
    await deleteMutation.mutateAsync(target.id);
  }

  return (
    <section
      id="workflows-panel"
      className="teams-page"
      data-view={selectedRow ? "detail" : "list"}
      aria-label={t("workflows.title")}
      tabIndex={-1}
    >
      <div className="teams-roster">
        <PageHeader
          title={t("workflows.title")}
          count={t("workflows.count", { count: rows.length })}
          titleAs="h2"
          titleVariant="title"
          layout="stacked"
          topbarActions={selectedRow ? "inactive" : true}
          actions={(
            <Button
              variant="ghost"
              type="button"
              className="page-header-icon-action page-header-icon-action--primary"
              tooltip={t("workflow.create")}
              onClick={() => setCreateOpen(true)}
            >
              <ActionAdd size={ICON.md} aria-hidden="true" />
            </Button>
          )}
        />

        <div className="list-filter-bar">
          <SearchInput
            className="list-filter-search"
            iconSize={ICON.sm}
            label={t("workflows.search_label")}
            name="workflows-query"
            value={queryText}
            placeholder={t("workflows.search_placeholder")}
            onChange={(event) => setQueryText(event.target.value)}
          />
        </div>

        <div className="teams-page-body">
          {visibleRows.length > 0 ? (
            <ul className="teams-list" data-density="compact" aria-label={t("workflows.title")}>
              {visibleRows.map((row) => {
                const selected = row.id === selectedRow?.id;
                const saved = row.kind === "saved" ? row.workflow : null;
                const summary = !saved || saved.kind === "predefined"
                  ? t("workflow.predefined")
                  : workflowProcessMeta(t, saved.workflowSteps);
                const meta = [computerLabelFor(saved?.computerId), summary].filter(Boolean).join(" · ");
                return (
                  <li key={row.id} className="list-virtual" ref={selected ? selectedRowRef : undefined}>
                    <article className="teams-list-row rail-row" data-selected={selected ? "true" : "false"}>
                      <Button
                        variant="ghost"
                        type="button"
                        className="teams-list-row-select"
                        aria-current={selected ? "page" : undefined}
                        onClick={() => {
                          setActionError(null);
                          onSelectWorkflow(row.id);
                        }}
                      >
                        <span className="teams-list-identity">
                          <span className="teams-list-titleline">
                            <span className="teams-list-title">{row.name}</span>
                          </span>
                          <span className="teams-list-sub">
                            <span className="teams-list-roster">{meta}</span>
                          </span>
                        </span>
                        <span className="teams-list-status">
                          {saved && !saved.enabled ? <TonePill tone="neutral" label={t("teams.disabled")} /> : null}
                          <span className="teams-list-mark" aria-hidden="true">
                            {row.kind === "preset" ? <PredefinedWorkflowIcon style={row.template} /> : <NavWorkflows size={ICON.md} />}
                          </span>
                        </span>
                      </Button>
                    </article>
                  </li>
                );
              })}
            </ul>
          ) : null}
          {loading ? (
            <ListSkeleton label={t("workflow.loading")} />
          ) : query.isError && workflows.length === 0 ? (
            <RelayEmptyState
              feature="workflows"
              title={t("workflows.saved_load_failed")}
              body={query.error instanceof Error ? query.error.message : undefined}
              actions={<Button type="button" variant="outline" onClick={() => void query.refetch()}>{t("workspace.retry")}</Button>}
            />
          ) : visibleRows.length === 0 ? (
            <RelayEmptyState
              feature="workflows"
              title={t("workflows.empty_filtered_title")}
              body={t("workflows.empty_filtered_body")}
            />
          ) : null}
        </div>
        <ListRailResizeHandle />
      </div>

      <div className="teams-detail">
        {selectedRow?.kind === "preset" ? (
          <>
            <WorkflowDetailBack onBack={() => onSelectWorkflow(null)} />
            <div className="workspace-page workflow-detail-page">
              <PageHeader
                title={(
                  <span className="workspace-header-title">
                    <span className="workspace-header-mark" aria-hidden="true">
                      <PredefinedWorkflowIcon style={selectedRow.template} />
                    </span>
                    <span className="workflow-detail-title-text">{selectedRow.name}</span>
                  </span>
                )}
                topbarTitle={selectedRow.name}
                titleAs="h2"
                titleVariant="record"
              />
              <div className="workflow-detail-body">
                <div className="workflow-detail-stack">
                  <div className="workflow-detail-card">
                    <p className="workflow-detail-instructions-body">{t(`collab_style.${selectedRow.template}_hint`)}</p>
                    <p className="workflow-detail-instructions-body">{t("workflows.preset_project_hint")}</p>
                  </div>
                </div>
              </div>
            </div>
          </>
        ) : selectedWorkflow ? (
          <WorkflowDetail
            workflow={selectedWorkflow}
            detail={detail}
            isPending={record.isPending}
            isError={record.isError}
            errorMessage={record.error instanceof Error ? record.error.message : undefined}
            onRetry={() => void record.refetch()}
            computerLabel={computerLabelFor(selectedWorkflow.computerId)}
            agentName={agentName}
            agentImage={agentImage}
            busy={busy}
            actionError={actionError}
            onBack={() => onSelectWorkflow(null)}
            onEdit={() => {
              if (selectedWorkflow.kind === "predefined" || detail?.kind === "predefined") void handleRename(selectedWorkflow);
              else setEditing(selectedWorkflow);
            }}
            onToggleEnabled={() => void toggleMutation.mutateAsync(selectedWorkflow)}
            onDelete={() => void handleDelete(selectedWorkflow)}
          />
        ) : (
          <RelayEmptyState
            feature="workflows"
            fill
            title={t("workflows.select_title")}
            body={t("workflows.select_body")}
          />
        )}
      </div>

      <WorkflowEditorForPreview
        open={createOpen || editing !== null}
        workflow={editing}
        computers={userComputers}
        teams={[]}
        agents={agents}
        onDeleted={() => onSelectWorkflow(null)}
        onClose={() => {
          setCreateOpen(false);
          setEditing(null);
        }}
      />
    </section>
  );
}
