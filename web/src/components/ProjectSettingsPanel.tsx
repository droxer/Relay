"use client";

import "../styles/features/project-settings.css";

import { useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { timestampTitle } from "../lib/workspaceFormat";
import { useProjectSave } from "../hooks/useProjectSave";
import { useUpdateProjectMutation, useArchiveProjectMutation, useUnarchiveProjectMutation, useDeleteProjectMutation } from "../hooks/mutations/useProjectMutations";
import { useUnsavedChangesGuard } from "../hooks/useUnsavedChangesGuard";
import { useUrlSearchState } from "../hooks/useUrlSearchState";
import { formatRelativeTime } from "../lib/adminHelpers";
import {
  DEFAULT_PROJECT_SETTINGS_TAB,
  parseProjectSettingsTab,
  PROJECT_SETTINGS_TABS,
  type ProjectSettingsTab,
} from "../lib/projectPage";
import type { ProjectRecord } from "../types";
import { Button } from "@/components/ui/button";
import { useDialogs } from "@/components/ui/DialogProvider";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  ActionCalendar,
  AdminDelete,
  ICON,
  MetaUpdated,
  NodeOwnershipIcon,
  WorkspaceFolder,
  type NodeOwnership,
} from "./icons";
import { ProjectContextField, ProjectDescriptionField, ProjectGoalField, ProjectNameField } from "./ProjectFormFields";
import { ProjectGitHubIssueSyncSection } from "./ProjectGitHubIssueSyncSection";

type Draft = { name: string; description: string; goal: string; context: string };
const briefFields = ["description", "goal", "context"] as const;

const SETTINGS_TAB_LABEL: Record<ProjectSettingsTab, string> = {
  general: "project.settings_general_tab",
  integrations: "project.settings_integrations_tab",
  danger: "admin.v2.danger_zone",
};

/** The computer a project lives on, as the page resolved it. */
export type ProjectComputerSummary = { label: string; ownership: NodeOwnership };

const draftOf = (project: ProjectRecord): Draft => ({
  name: project.name,
  description: project.description ?? "",
  goal: project.goal ?? "",
  context: project.context ?? "",
});

/** The Settings tab, split into focused sub-tabs so project details, external
 *  integrations (such as GitHub Issues sync), and danger-zone lifecycle actions
 *  each occupy their own clean surface instead of stacking into one long scroll.
 *  What agents propose — context suggestions and the plan/refine request —
 *  lives on the Dashboard with the proposal review. It replaced the edit mode
 *  of the settings drawer, which now only creates projects.
 *
 *  The draft is edited against a BASE — the record as it stood when editing
 *  began — so a save carries that revision and a concurrent change surfaces
 *  as a conflict instead of being overwritten. While nothing is edited, a
 *  newer record (a poll, an archive) is adopted as the new base. Keeping the
 *  draft above the sub-tabs preserves unsaved edits while switching sections. */
export function ProjectSettingsPanel({
  project,
  computer,
  onDeleted,
  onOpenThread,
}: {
  project: ProjectRecord;
  computer: ProjectComputerSummary;
  onDeleted: () => void;
  /** Opens a thread a refused delete names — the run blocking it. */
  onOpenThread?: (sessionId: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const { confirm } = useDialogs();
  const [settingsTab, setSettingsTab] = useUrlSearchState<ProjectSettingsTab>(
    "section",
    DEFAULT_PROJECT_SETTINGS_TAB,
    parseProjectSettingsTab,
    (value) => (value === DEFAULT_PROJECT_SETTINGS_TAB ? null : value),
    "push",
  );
  const updateProjectMutation = useUpdateProjectMutation();
  const archiveProjectMutation = useArchiveProjectMutation();
  const unarchiveProjectMutation = useUnarchiveProjectMutation();
  const deleteProjectMutation = useDeleteProjectMutation();
  const projectSave = useProjectSave(updateProjectMutation.mutateAsync);
  const [base, setBase] = useState(project);
  const [draft, setDraft] = useState<Draft>(() => draftOf(project));
  const [nameError, setNameError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  const savedDraft = draftOf(base);
  const dirty = draft.name !== savedDraft.name
    || briefFields.some((field) => draft[field] !== savedDraft[field]);
  if (!dirty && project.version !== base.version) {
    setBase(project);
    setDraft(draftOf(project));
  }

  const busy = projectSave.pending || archiveProjectMutation.isPending
    || unarchiveProjectMutation.isPending || deleteProjectMutation.isPending;
  const archived = Boolean(project.archivedAt);
  // A linked project works in a folder the owner chose; others in Relay's own.
  const workspaceLabel = project.workspaceHostPath ?? project.workspaceSubpath;
  const confirmDiscard = useUnsavedChangesGuard(dirty && !busy);

  const adopt = (record: ProjectRecord) => {
    projectSave.resetError();
    setBase(record);
    setDraft(draftOf(record));
    setNameError(null);
  };

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !dirty) return;
    const name = draft.name.trim();
    if (!name) {
      setNameError(t("project.name_required"));
      nameRef.current?.focus();
      return;
    }
    /* Each brief field rides the request only when it says something new,
       so a rename never rewrites a brief it did not touch — and an untouched
       context never bumps the revision runs pin. */
    const changedBrief = Object.fromEntries(
      briefFields
        .map((field) => [field, draft[field].trim()] as const)
        .filter(([field, value]) => value !== savedDraft[field].trim()),
    );
    const result = await projectSave.save(base, {
      expectedVersion: base.version,
      name,
      ...changedBrief,
    });
    if (result) adopt(result.project);
  }

  async function archive() {
    if (busy || archived || dirty) return;
    const accepted = await confirm({
      title: t("project.archive_confirm_title", { project: project.name }),
      message: t("project.archive_confirm_message"),
      confirmLabel: t("project.archive"),
      tone: "danger",
    });
    if (!accepted) return;
    try {
      const result = await archiveProjectMutation.mutateAsync({ projectId: project.id, expectedVersion: project.version });
      if (result && !dirty) adopt(result.project);
    } catch {
      // The shared mutation handler announces the error; the panel stays as it was.
    }
  }

  async function unarchive() {
    if (busy || !archived) return;
    try {
      const result = await unarchiveProjectMutation.mutateAsync({ projectId: project.id, expectedVersion: project.version });
      if (result && !dirty) adopt(result.project);
    } catch {
      // The shared mutation handler announces the error; the panel stays as it was.
    }
  }

  async function remove() {
    if (busy) return;
    const accepted = await confirm({
      title: t("project.delete_confirm_title", { project: project.name }),
      message: t("project.delete_confirm_message"),
      confirmLabel: t("project.delete"),
      tone: "danger",
    });
    if (!accepted) return;
    try {
      await deleteProjectMutation.mutateAsync({
        projectId: project.id,
        expectedVersion: project.version,
        ...(onOpenThread ? { openThread: onOpenThread } : {}),
      });
      onDeleted();
    } catch {
      // Stay on the panel so the user can retry after resolving the error.
    }
  }

  return (
    <Tabs
      render={<div className="project-profile project-settings" />}
      value={settingsTab}
      onValueChange={(value) => setSettingsTab(value as ProjectSettingsTab)}
    >
      <TabsList
        className="project-settings-tabs"
        stripKey={settingsTab}
        aria-label={t("project.settings_sections")}
      >
        {PROJECT_SETTINGS_TABS.map((tab) => (
          <TabsTrigger
            key={tab}
            value={tab}
            className={`project-settings-tab${tab === "danger" ? " project-settings-tab--danger" : ""}`}
          >
            {t(SETTINGS_TAB_LABEL[tab])}
          </TabsTrigger>
        ))}
      </TabsList>

      <TabsContent value="general" className="project-settings-panel">
        <form
          className="project-settings-section"
          aria-labelledby="project-settings-details"
          onSubmit={(event) => void save(event)}
          noValidate
        >
        <header className="project-settings-head">
          <h2 id="project-settings-details" className="workspace-dossier-section-title section-caption">
            {t("project.settings_details")}
          </h2>
          {/* Fixed at creation: one quiet line of reference, never inputs. */}
          <dl className="project-settings-facts">
            <div className="project-settings-fact">
              <dt>
                <NodeOwnershipIcon ownership={computer.ownership} size={ICON.xs} aria-hidden="true" />
                <span className="sr-only">{t("project.computer")}</span>
              </dt>
              <dd title={project.computerId} translate="no">{computer.label}</dd>
            </div>
            {workspaceLabel ? (
              <div className="project-settings-fact">
                <dt>
                  <WorkspaceFolder size={ICON.xs} aria-hidden="true" />
                  <span className="sr-only">
                    {t(project.workspaceHostPath ? "project.folder" : "project.shared_workspace")}
                  </span>
                </dt>
                <dd className="code" title={workspaceLabel} translate="no">{workspaceLabel}</dd>
              </div>
            ) : null}
          </dl>
          {archived ? <p className="project-settings-hint body-hint">{t("project.settings_archived")}</p> : null}
        </header>
        <fieldset className="project-settings-fields" disabled={archived || busy}>
          <ProjectNameField
            value={draft.name}
            error={nameError}
            inputRef={nameRef}
            onChange={(name) => {
              setDraft((current) => ({ ...current, name }));
              setNameError(null);
            }}
          />
          <ProjectGoalField
            value={draft.goal}
            onChange={(goal) => setDraft((current) => ({ ...current, goal }))}
          />
          <ProjectDescriptionField
            value={draft.description}
            onChange={(description) => setDraft((current) => ({ ...current, description }))}
          />
          <ProjectContextField
            value={draft.context}
            onChange={(context) => setDraft((current) => ({ ...current, context }))}
          />
        </fieldset>
        {projectSave.error ? <p role="alert" className="project-settings-error text-destructive">{projectSave.error}</p> : null}
        <footer className="project-settings-foot" data-dirty={dirty || undefined}>
          {project.createdAt ? (
            <div className="project-settings-stamps">
              <time dateTime={project.createdAt} title={timestampTitle(project.createdAt, i18n.language)}>
                <ActionCalendar size={ICON.xs} aria-hidden="true" />
                {t("admin.v2.agent_meta_created", { time: formatRelativeTime(project.createdAt, t) })}
              </time>
              <time dateTime={project.updatedAt} title={timestampTitle(project.updatedAt, i18n.language)}>
                <MetaUpdated size={ICON.xs} aria-hidden="true" />
                {t("admin.v2.agent_meta_updated", { time: formatRelativeTime(project.updatedAt, t) })}
              </time>
            </div>
          ) : <span />}
          <div className="project-settings-actions flex justify-end gap-(--sp-2)">
            <Button type="button" variant="ghost" disabled={!dirty || busy} onClick={async () => {
              if (await confirmDiscard()) adopt(project);
            }}>
              {t("unsaved.confirm")}
            </Button>
            <Button type="submit" disabled={!dirty || busy || archived} loading={projectSave.pending}>
              {t("project.save")}
            </Button>
          </div>
        </footer>
        </form>
      </TabsContent>

      <TabsContent value="integrations" className="project-settings-panel">
        <ProjectGitHubIssueSyncSection key={project.id} projectId={project.id} archived={archived} />
      </TabsContent>

      <TabsContent value="danger" className="project-settings-panel">
        <section className="project-settings-section project-settings-section--danger" aria-labelledby="project-settings-danger">
        <header className="project-settings-head">
          <h2 id="project-settings-danger" className="workspace-dossier-section-title section-caption">
            {t("admin.v2.danger_zone")}
          </h2>
        </header>
        <div className="project-settings-danger-rows">
          {/* Archiving is reversible: an archived project offers the way back
              in the row that took it there. */}
          {archived ? (
            <div className="project-settings-danger-row">
              <div className="project-settings-danger-copy grid gap-(--sp-1) min-w-0">
                <strong>{t("project.unarchive")}</strong>
                <p className="body-hint">{t("project.unarchive_hint")}</p>
              </div>
              <Button
                type="button"
                variant="outline"
                onClick={() => void unarchive()}
                loading={unarchiveProjectMutation.isPending}
                loadingLabel={t("project.unarchiving")}
                disabled={busy}
              >
                {t("project.unarchive")}
              </Button>
            </div>
          ) : (
            <div className="project-settings-danger-row">
              <div className="project-settings-danger-copy grid gap-(--sp-1) min-w-0">
                <strong>{t("project.archive")}</strong>
                <p className="body-hint">{t("project.archive_confirm_message")}</p>
                {dirty ? <p className="body-hint" id="project-archive-unsaved" role="status">{t("project.archive_unsaved")}</p> : null}
              </div>
              <Button
                type="button"
                variant="destructive"
                onClick={() => void archive()}
                loading={archiveProjectMutation.isPending}
                loadingLabel={t("project.archiving")}
                disabled={busy || dirty}
                aria-describedby={dirty ? "project-archive-unsaved" : undefined}
              >
                {t("project.archive")}
              </Button>
            </div>
          )}
          <div className="project-settings-danger-row">
            <div className="project-settings-danger-copy grid gap-(--sp-1) min-w-0">
              <strong>{t("project.delete")}</strong>
              <p className="body-hint">{t("project.delete_hint")}</p>
            </div>
            <Button
              type="button"
              variant="destructive"
              onClick={() => void remove()}
              loading={deleteProjectMutation.isPending}
              loadingLabel={t("project.deleting")}
              disabled={busy}
            >
              <AdminDelete size={ICON.sm} aria-hidden="true" />
              {t("project.delete")}
            </Button>
          </div>
        </div>
        </section>
      </TabsContent>
    </Tabs>
  );
}
