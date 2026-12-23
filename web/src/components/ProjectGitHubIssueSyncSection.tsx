"use client";

import "../styles/features/github-issue.css";
import { useId, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  deleteProjectGitHubIssueSync,
  getProjectGitHubIssueSync,
  RelayApiError,
  saveProjectGitHubIssueSync,
} from "../api";
import { listConnections } from "../api-client/connections";
import { GITHUB_ERROR_CODES, githubErrorKey } from "../lib/githubImport";
import { formatRelativeTime } from "../lib/adminHelpers";
import { timestampTitle } from "../lib/workspaceFormat";
import type {
  ProjectGitHubIssueSyncResponse,
  ProjectGitHubIssueSyncStatus,
  SaveProjectGitHubIssueSyncInput,
} from "../types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

export function projectGitHubIssueSyncQueryKey(projectId: string) {
  return ["projects", projectId, "github-issue-sync"] as const;
}

const STATUS_BADGE_VARIANT: Record<ProjectGitHubIssueSyncStatus, "success" | "warning" | "danger"> = {
  active: "success",
  retrying: "warning",
  paused: "danger",
};

function isKnownGitHubErrorCode(code: string | undefined): boolean {
  return Boolean(code && (GITHUB_ERROR_CODES as readonly string[]).includes(code));
}

function formatSyncError(error: unknown, t: (key: string) => string): string {
  if (error instanceof RelayApiError) {
    if (isKnownGitHubErrorCode(error.code)) return t(githubErrorKey(error.code));
    if (error.code === "project_archived") return t("project.github_sync.archived_hint");
    return error.message || t("project.github_sync.action_failed");
  }
  return t("project.github_sync.action_failed");
}

function formatSyncRecordError(message: string, t: (key: string) => string): string {
  return isKnownGitHubErrorCode(message) ? t(githubErrorKey(message)) : message;
}

/** Independent Project Settings card for automatic GitHub Issues sync.
 *  Kept outside the project details <form> so forms never nest, and keyed by
 *  projectId so draft state stays isolated per project. */
export function ProjectGitHubIssueSyncSection({
  projectId,
  archived,
}: {
  projectId: string;
  archived: boolean;
}) {
  const { t, i18n } = useTranslation();
  const queryClient = useQueryClient();
  const headingId = useId();
  const connectionLabelId = useId();
  const [connectionId, setConnectionId] = useState("");
  const [repository, setRepository] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);

  const syncQuery = useQuery({
    queryKey: projectGitHubIssueSyncQueryKey(projectId),
    queryFn: ({ signal }) => getProjectGitHubIssueSync(projectId, signal),
    refetchInterval: (query) => query.state.data?.sync && !archived ? 15_000 : false,
  });
  const connectionsQuery = useQuery({
    queryKey: ["connections", "list"],
    queryFn: listConnections,
  });

  const saveMutation = useMutation({
    mutationFn: (input: SaveProjectGitHubIssueSyncInput) => saveProjectGitHubIssueSync(projectId, input),
    onSuccess: (data: ProjectGitHubIssueSyncResponse) => {
      queryClient.setQueryData(projectGitHubIssueSyncQueryKey(projectId), data);
      setActionError(null);
    },
    onError: (caught: unknown) => {
      setActionError(formatSyncError(caught, t));
    },
  });

  const deleteMutation = useMutation({
    mutationFn: () => deleteProjectGitHubIssueSync(projectId),
    onSuccess: (data: ProjectGitHubIssueSyncResponse) => {
      queryClient.setQueryData(projectGitHubIssueSyncQueryKey(projectId), data);
      setActionError(null);
    },
    onError: (caught: unknown) => {
      setActionError(formatSyncError(caught, t));
    },
  });

  const allConnections = connectionsQuery.data?.connections ?? [];
  const githubConnections = allConnections.filter(
    (item) => item.provider === "github" && item.status !== "disconnected",
  );
  const connectedGitHubConnections = githubConnections.filter((item) => item.status === "connected");
  const chosenConnection = githubConnections.find((item) => item.id === connectionId);
  const chosenConnectionUnavailable = Boolean(connectionId) && (!chosenConnection || chosenConnection.status !== "connected");

  const sync = syncQuery.data?.sync ?? null;
  const boundConnection = sync
    ? allConnections.find((item) => item.provider === "github" && item.id === sync.connectionId)
    : undefined;
  const boundConnectionUnavailable = Boolean(sync && connectionsQuery.data)
    && (!boundConnection || boundConnection.status !== "connected");

  const busy = saveMutation.isPending || deleteMutation.isPending;
  const trimmedRepository = repository.trim();
  const canEnable = !archived
    && !busy
    && !connectionsQuery.isPending
    && !connectionsQuery.isError
    && Boolean(chosenConnection && chosenConnection.status === "connected")
    && trimmedRepository.length > 0;

  async function handleEnable(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canEnable) return;
    setActionError(null);
    try {
      await saveMutation.mutateAsync({ connectionId, repository: trimmedRepository });
    } catch {
      // Handled by mutation onError.
    }
  }

  async function handleRetry() {
    if (!sync || busy || archived || boundConnectionUnavailable) return;
    setActionError(null);
    try {
      await saveMutation.mutateAsync({ connectionId: sync.connectionId, repository: sync.repository });
    } catch {
      // Handled by mutation onError.
    }
  }

  async function handleDisable() {
    if (!sync || busy) return;
    setActionError(null);
    try {
      await deleteMutation.mutateAsync();
    } catch {
      // Handled by mutation onError.
    }
  }

  const badgeVariant = sync ? STATUS_BADGE_VARIANT[sync.status] : "neutral";
  const badgeLabel = sync
    ? t(`project.github_sync.status.${sync.status}`)
    : t("project.github_sync.status.disabled");

  return (
    <section className="project-settings-section" aria-labelledby={headingId}>
      <header className="project-settings-head">
        <div className="project-github-sync-head-row">
          <h2 id={headingId} className="workspace-dossier-section-title section-caption">
            {t("project.github_sync.title")}
          </h2>
          {!syncQuery.isPending && !syncQuery.isError ? (
            <Badge variant={badgeVariant}>{badgeLabel}</Badge>
          ) : null}
        </div>
        <p className="project-settings-hint body-hint">{t("project.github_sync.description")}</p>
        {archived ? <p className="project-settings-hint body-hint">{t("project.github_sync.archived_hint")}</p> : null}
      </header>

      {syncQuery.isPending ? (
        <div className="project-settings-fields">
          <p role="status" className="project-settings-hint body-hint">{t("project.github_sync.loading")}</p>
        </div>
      ) : syncQuery.isError ? (
        <div className="project-settings-fields">
          <div role="alert" className="project-github-sync-load-error flex flex-wrap items-center justify-between gap-(--sp-3)">
            <p className="text-destructive">{t("project.github_sync.load_failed")}</p>
            <Button type="button" variant="outline" onClick={() => void syncQuery.refetch()}>
              {t("project.github_sync.retry")}
            </Button>
          </div>
        </div>
      ) : sync ? (
        <>
          <div className="project-settings-fields">
            <dl className="project-github-sync-summary">
              <div className="project-github-sync-row">
                <dt className="secondary-label">{t("project.github_sync.repository")}</dt>
                <dd className="code" translate="no">{sync.repository}</dd>
              </div>
              <div className="project-github-sync-row">
                <dt className="secondary-label">{t("project.github_sync.connection")}</dt>
                <dd>
                  <span translate="no">{boundConnection?.label ?? sync.connectionId}</span>
                  {boundConnectionUnavailable ? (
                    <Badge variant="warning">{t("github_import.reconnect")}</Badge>
                  ) : null}
                </dd>
              </div>
              <div className="project-github-sync-row">
                <dt className="secondary-label">{t("project.github_sync.last_sync")}</dt>
                <dd>
                  {sync.lastSyncAt ? (
                    <time dateTime={sync.lastSyncAt} title={timestampTitle(sync.lastSyncAt, i18n.language)}>
                      {formatRelativeTime(sync.lastSyncAt, t)}
                    </time>
                  ) : (
                    t("project.github_sync.never_synced")
                  )}
                </dd>
              </div>
              <div className="project-github-sync-row">
                <dt className="secondary-label">{t("project.github_sync.progress")}</dt>
                <dd>{t("project.github_sync.counts", { linked: sync.linked ?? 0 })}</dd>
              </div>
              {Boolean(sync.scannedPages) && <div className="project-github-sync-row">
                <dt className="secondary-label">{t("project.github_sync.scanning")}</dt>
                <dd>{t("project.github_sync.pages", { pages: sync.scannedPages })}</dd>
              </div>}
            </dl>
            <p className="project-settings-hint body-hint">{t("project.github_sync.switch_hint")}</p>
            <a className="github-import-manage-link" href="/connections">
              {t("github_import.manage_connections")}
            </a>

            {boundConnectionUnavailable ? (
              <p role="alert" className="project-github-sync-alert text-destructive">
                {t("project.github_sync.reconnect_required")}
              </p>
            ) : null}
            {sync.error ? (
              <p role="alert" className="project-github-sync-alert text-destructive">
                {formatSyncRecordError(sync.error, t)}
              </p>
            ) : null}
          </div>

          {actionError ? (
            <p role="alert" className="project-settings-error text-destructive">{actionError}</p>
          ) : null}

          <footer className="project-settings-foot">
            <span />
            <div className="project-settings-actions flex justify-end gap-(--sp-2)">
              {sync.status === "paused" ? (
                <Button
                  type="button"
                  disabled={busy || archived || boundConnectionUnavailable}
                  loading={saveMutation.isPending}
                  loadingLabel={t("project.github_sync.retrying")}
                  onClick={() => void handleRetry()}
                >
                  {t("project.github_sync.retry")}
                </Button>
              ) : null}
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                loading={deleteMutation.isPending}
                loadingLabel={t("project.github_sync.disabling")}
                onClick={() => void handleDisable()}
              >
                {t("project.github_sync.disable")}
              </Button>
            </div>
          </footer>
        </>
      ) : (
        <form onSubmit={(event) => void handleEnable(event)} noValidate>
          <fieldset className="project-settings-fields" disabled={archived || busy}>
            <Field
              label={t("project.github_sync.connection")}
              labelId={connectionLabelId}
              wrapper="div"
              hint={t("project.github_sync.connection_hint")}
              required
            >
              <Select
                disabled={archived || busy || connectionsQuery.isPending || connectedGitHubConnections.length === 0}
                value={connectionId}
                onValueChange={(value) => {
                  setConnectionId(value ?? "");
                  setActionError(null);
                }}
              >
                <SelectTrigger className="w-full" aria-labelledby={connectionLabelId}>
                  <SelectValue>
                    {() => chosenConnection?.label ?? t("project.github_sync.connection_placeholder")}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {githubConnections.map((item) => (
                    <SelectItem key={item.id} value={item.id} disabled={item.status !== "connected"}>
                      {item.label}{item.status !== "connected" ? ` — ${t("github_import.reconnect")}` : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {connectionsQuery.isPending ? (
                <p role="status" className="project-settings-hint body-hint">{t("connections.loading")}</p>
              ) : null}
              {connectionsQuery.isError ? (
                <div role="alert" className="project-github-sync-load-error flex flex-wrap items-center justify-between gap-(--sp-3)">
                  <p className="text-destructive">{t("connections.load_failed")}</p>
                  <Button type="button" variant="ghost" disabled={busy} onClick={() => void connectionsQuery.refetch()}>
                    {t("github_connection.retry")}
                  </Button>
                </div>
              ) : null}
              {!connectionsQuery.isPending && !connectionsQuery.isError && connectedGitHubConnections.length === 0 ? (
                <p className="project-settings-hint body-hint">{t("project.github_sync.no_connections")}</p>
              ) : null}
              {chosenConnectionUnavailable ? (
                <p role="alert" className="project-github-sync-alert text-destructive">
                  {t("github_import.errors.connection_unavailable")}
                </p>
              ) : null}
              <a className="github-import-manage-link" href="/connections">
                {t("github_import.manage_connections")}
              </a>
            </Field>

            <Field
              label={t("project.github_sync.repository")}
              hint={t("project.github_sync.repository_hint")}
              required
              disabled={archived || busy}
            >
              <Input
                required
                disabled={archived || busy}
                autoComplete="off"
                spellCheck={false}
                value={repository}
                onChange={(event) => {
                  setRepository(event.target.value);
                  setActionError(null);
                }}
                placeholder="owner/repository"
              />
            </Field>
          </fieldset>

          {actionError ? (
            <p role="alert" className="project-settings-error text-destructive">{actionError}</p>
          ) : null}

          <footer className="project-settings-foot">
            <span />
            <div className="project-settings-actions flex justify-end gap-(--sp-2)">
              <Button
                type="submit"
                disabled={!canEnable}
                loading={saveMutation.isPending}
                loadingLabel={t("project.github_sync.enabling")}
              >
                {t("project.github_sync.enable")}
              </Button>
            </div>
          </footer>
        </form>
      )}
    </section>
  );
}
