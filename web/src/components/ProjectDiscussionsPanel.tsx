"use client";

import "../styles/features/project-discussions.css";

import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDebouncedValue } from "../hooks/useDebouncedValue";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { useProjectDiscussions, useProjectDiscussionPin } from "../hooks/useProjectDiscussions";
import { useQueueClock } from "../hooks/useQueueClock";
import { useUrlSearchState } from "../hooks/useUrlSearchState";
import { PROJECT_LEAD_TOPICS, projectLeadTopicLabel, type ProjectLeadTopic } from "../lib/projectLeadTopics";
import { mergeSessionSummaries } from "../lib/sessionPollMerge";
import { groupThreads } from "../lib/threadGroups";
import { threadNodeOffline } from "../lib/threadRuntime";
import { canDeleteThread, runningAgentName, type ThreadParticipant } from "../lib/threads";
import { pruneSelection, selectionCheckState, toggleAllSelected, toggleSelected } from "../lib/taskSelection";
import type { DaemonNodeMonitorRecord, RelaySession, UserAgent } from "../types";
import { ActionAdd, ActionPin, ChevronDownIcon, ICON, NavThreads } from "./icons";
import { ListSkeleton } from "./ListSkeleton";
import { MobileTopbarActions, PHONE_QUERY } from "./MobileTopbarSlot";
import { ProjectDiscussionRow, type DiscussionItem } from "./ProjectDiscussionRow";
import { StateMark } from "./StateMark";
import { TaskSelectionBar } from "./task-board/TaskSelection";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { ButtonGroup, ButtonGroupSeparator } from "./ui/button-group";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { SearchInput } from "./ui/search-input";
import { WorkspaceEmpty, WorkspaceError } from "./workspace/WorkspacePrimitives";

export function ProjectDiscussionsPanel({
  projectId, archived, agents, lead, computers, onOpenThread, onNewThread, onRenameThread,
  onCloseThread, onDeleteDiscussions, onDiscussWithLead, discussing,
}: {
  projectId: string;
  archived: boolean;
  agents: readonly UserAgent[];
  lead?: ThreadParticipant | null;
  computers: readonly DaemonNodeMonitorRecord[];
  onOpenThread: (sessionId: string) => void;
  onNewThread?: () => void;
  onRenameThread: (session: RelaySession) => void;
  onCloseThread: (sessionId: string, title?: string) => void;
  onDeleteDiscussions: (ids: readonly string[]) => Promise<readonly string[]>;
  onDiscussWithLead?: (topic?: ProjectLeadTopic) => void;
  discussing: boolean;
}) {
  const { t } = useTranslation();
  const phone = useMediaQuery(PHONE_QUERY);
  const [search, setSearch] = useUrlSearchState("q", "", (value) => value ?? "", (value) => value);
  const query = useDebouncedValue(search.trim(), 250);
  const discussions = useProjectDiscussions(projectId, query);
  const pin = useProjectDiscussionPin(projectId);
  const [selecting, setSelecting] = useState(false);
  const [selection, setSelection] = useState<ReadonlySet<string>>(() => new Set());
  const [deleting, setDeleting] = useState(false);
  const sessions = useMemo(() => mergeSessionSummaries([], discussions.sessions), [discussions.sessions]);
  const summaryStats = useMemo(
    () => new Map(discussions.sessions.map((summary) => [summary.id, {
      runCount: summary.runCount,
      artifactCount: summary.artifactCount,
    }])),
    [discussions.sessions],
  );
  const items = useMemo<DiscussionItem[]>(() => {
    const running = new Map(computers.flatMap(node => node.activeRuns.map(run => [run.sessionId, run] as const)));
    const participantsById = new Map<string, ThreadParticipant>(agents.map(agent => [agent.id, agent]));
    if (lead && !participantsById.has(lead.id)) participantsById.set(lead.id, lead);
    const names = new Map(Array.from(participantsById, ([id, agent]) => [id, agent.displayName]));
    return sessions.map((session) => {
      const run = running.get(session.id);
      const stats = summaryStats.get(session.id);
      return {
        session,
        runningAgent: run?.agent,
        runningAgentName: runningAgentName(session, run, names),
        nodeOffline: threadNodeOffline(session, agents, computers),
        taskAwaitsHuman: session.taskActivity?.awaitsHuman,
        participants: (session.participantAgentIds ?? [])
          .map(agentId => participantsById.get(agentId))
          .filter((agent): agent is ThreadParticipant => Boolean(agent)),
        runCount: stats?.runCount ?? 0,
        artifactCount: stats?.artifactCount ?? session.workspaceArtifactCount ?? 0,
      };
    });
  }, [agents, computers, lead, sessions, summaryStats]);
  const itemsById = useMemo(() => new Map(items.map((item) => [item.session.id, item])), [items]);
  const now = useQueueClock(sessions);
  const groups = groupThreads(items, [], now);
  const statusSections = [
    { tone: "attn", items: groups.needsYou, label: t("thread.group_needs_you") },
    { tone: "run", items: groups.running, label: t("thread.group_running") },
    { tone: "queued", items: groups.queued, label: t("thread.group_queued") },
    { tone: "idle", items: groups.idle, label: t("project.discussions_recent") },
  ] as const;
  const tones = new Map(statusSections.flatMap(({ tone, items }) => items.map(item => [item.session.id, tone] as const)));
  const sections = [
    { tone: "pinned", items: items.filter(item => item.session.discussionPinned), label: t("project.discussions_pinned") },
    ...statusSections.map(section => ({
      ...section,
      items: section.items
        .filter(item => !item.session.discussionPinned)
        .map(item => itemsById.get(item.session.id) ?? { ...item, runCount: 0, artifactCount: 0 }),
    })),
  ];
  const showRecentHeading = sections.some(section => section.tone !== "idle" && section.items.length > 0);
  const selectableIds = sections.flatMap(section => section.items.filter(canDeleteThread).map(item => item.session.id));
  const checked = pruneSelection(selection, selectableIds);
  const checkState = selectionCheckState(checked, selectableIds);
  const filtered = query.length > 0 || search.trim().length > 0;
  const empty = discussions.loaded && items.length === 0;

  async function deleteSelected() {
    setDeleting(true);
    try {
      const ids = selectableIds.filter(id => checked.has(id));
      const accepted = new Set(await onDeleteDiscussions(ids));
      const remaining = ids.filter(id => !accepted.has(id));
      setSelection(new Set(remaining));
      if (!remaining.length) setSelecting(false);
    } finally {
      setDeleting(false);
    }
  }

  const newDiscussion = onNewThread ? (
    <Button type="button" size="sm" onClick={onNewThread}>
      <ActionAdd size={ICON.sm} aria-hidden="true" />
      {t("project.discussions_new")}
    </Button>
  ) : null;
  const actions = newDiscussion && onDiscussWithLead ? (
    <ButtonGroup aria-label={t("project.discussions_new")}>
      {newDiscussion}
      <ButtonGroupSeparator />
      <DropdownMenu>
        <DropdownMenuTrigger
          disabled={discussing}
          render={(
            <Button type="button" size="icon-sm" aria-label={t("project_manager.quick_topics")}>
              <ChevronDownIcon size={ICON.sm} aria-hidden="true" />
            </Button>
          )}
        />
        <DropdownMenuContent align="end">
          <DropdownMenuItem onClick={() => onDiscussWithLead()}>{t("project.discussions_with_lead")}</DropdownMenuItem>
          <DropdownMenuSeparator />
          {PROJECT_LEAD_TOPICS.map(topic => (
            <DropdownMenuItem key={topic} onClick={() => onDiscussWithLead(topic)}>
              {projectLeadTopicLabel(t, topic)}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </ButtonGroup>
  ) : newDiscussion;
  /* On a phone, the create action moves into the top bar as the same bare "+"
     every list route uses (folding lead discussion topics into its menu when
     a lead is available), instead of leaving a filled split button in the
     toolbar under the search field. */
  const phoneActions = !onNewThread ? null : onDiscussWithLead ? (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={(
          <Button
            type="button"
            variant="ghost"
            className="page-header-icon-action page-header-icon-action--primary"
            aria-label={t("project.discussions_new")}
          >
            <ActionAdd size={ICON.md} aria-hidden="true" />
          </Button>
        )}
      />
      <DropdownMenuContent align="end">
        <DropdownMenuItem onClick={onNewThread}>
          <ActionAdd size={ICON.sm} aria-hidden="true" />
          {t("project.discussions_new")}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled={discussing} onClick={() => onDiscussWithLead()}>
          {t("project.discussions_with_lead")}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {PROJECT_LEAD_TOPICS.map(topic => (
          <DropdownMenuItem key={topic} disabled={discussing} onClick={() => onDiscussWithLead(topic)}>
            {projectLeadTopicLabel(t, topic)}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  ) : (
    <Button
      type="button"
      variant="ghost"
      className="page-header-icon-action page-header-icon-action--primary"
      tooltip={t("project.discussions_new")}
      onClick={onNewThread}
    >
      <ActionAdd size={ICON.md} aria-hidden="true" />
    </Button>
  );

  const emptyActions = filtered ? (
    <Button type="button" variant="outline" size="sm" onClick={() => setSearch("")}>
      {t("backlog.clear_filters")}
    </Button>
  ) : !archived && onDiscussWithLead ? (
    <div className="project-discussions-empty-actions">
      {actions}
      <div className="project-discussions-topics" role="group" aria-label={t("project_manager.quick_topics")}>
        {PROJECT_LEAD_TOPICS.map(topic => (
          <Button
            key={topic}
            type="button"
            variant="outline"
            size="dense"
            disabled={discussing}
            onClick={() => onDiscussWithLead(topic)}
          >
            {projectLeadTopicLabel(t, topic)}
          </Button>
        ))}
      </div>
    </div>
  ) : actions;

  return (
    <div className="project-discussions">
      {phone && phoneActions && !selecting ? (
        <MobileTopbarActions>{phoneActions}</MobileTopbarActions>
      ) : null}
      {(!empty || filtered || selecting) && (
        <div className="project-discussions-toolbar inline-cluster flex-wrap">
          <SearchInput
            className="list-filter-search"
            iconSize={ICON.sm}
            label={t("project.discussions_search")}
            placeholder={t("project.discussions_search")}
            value={search}
            disabled={deleting}
            onChange={(event) => {
              setSelection(new Set());
              setSearch(event.currentTarget.value);
            }}
          />
          {(selectableIds.length > 0 || selecting) && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={deleting || pin.isPending}
              onClick={() => {
                setSelecting(!selecting);
                setSelection(new Set());
              }}
            >
              {t(selecting ? "dialog.cancel" : "project.discussions_select")}
            </Button>
          )}
          {!phone && !empty && !selecting && actions}
        </div>
      )}
      {selecting && !empty && (
        <div className="project-discussions-select-strip">
          <label className="project-discussions-select-all">
            <Checkbox
              checked={checkState === "all"}
              indeterminate={checkState === "some"}
              disabled={deleting || !selectableIds.length}
              onCheckedChange={() => setSelection(toggleAllSelected(checked, selectableIds))}
            />
            {t("project.discussions_select_all")}
          </label>
          <span className="meta-text tnum">
            {t("project.discussions_selected", { count: checked.size })}
          </span>
        </div>
      )}
      {discussions.isPending ? (
        <div className="project-discussions-skeleton" aria-busy="true">
          <ListSkeleton label={t("project.discussions_loading")} rows={3} />
        </div>
      ) : !discussions.loaded ? (
        <WorkspaceError message={t("project.discussions_load_failed")} onRetry={() => void discussions.refetch()} />
      ) : empty ? (
        <WorkspaceEmpty
          title={t(filtered ? "project.discussions_no_matches" : "project.discussions_empty")}
          hint={filtered ? undefined : t(archived ? "project.discussions_archived" : onNewThread
            ? "project.discussions_empty_hint" : "project.discussions_read_only")}
          mark={<NavThreads size={ICON.md} aria-hidden="true" />}
          actions={emptyActions}
          announce
        />
      ) : sections.map(({ tone, items, label }) => items.length > 0 && (
        <section key={tone} className="discussion-group" data-tone={tone}>
          {(tone !== "idle" || showRecentHeading) && (
            <div className="discussion-group-head inline-cluster">
              {tone === "pinned" ? <ActionPin size={ICON.xs} aria-hidden="true" />
                : tone === "attn" || tone === "queued" ? <StateMark tone="warn" />
                : tone === "run" ? <StateMark tone="live" /> : null}
              <h2 className="micro-label m-0">{label}</h2>
              <span className="muted-meta tnum" aria-hidden="true">{items.length}</span>
            </div>
          )}
          <ul className="discussion-rows" aria-label={label}>
            {items.map(item => (
              <ProjectDiscussionRow
                key={item.session.id}
                item={item}
                tone={tones.get(item.session.id) ?? "idle"}
                now={now}
                onSelect={onOpenThread}
                onRename={onRenameThread}
                onClose={onCloseThread}
                onSetDiscussionPin={(id, pinned) => pin.mutate({ id, pinned })}
                discussionPinPending={pin.isPending}
                discussionSelection={selecting ? {
                  checked: checked.has(item.session.id),
                  disabled: deleting,
                  onToggle: () => setSelection(current => toggleSelected(current, item.session.id)),
                } : undefined}
              />
            ))}
          </ul>
        </section>
      ))}
      {discussions.hasNextPage && (
        <div className="project-discussions-more">
          {discussions.isFetchNextPageError && <p role="alert">{t("project.discussions_load_older_failed")}</p>}
          <Button
            type="button"
            variant="outline"
            size="dense"
            disabled={discussions.isFetchingNextPage || pin.isPending || deleting}
            onClick={() => void discussions.fetchNextPage({ cancelRefetch: false })}
          >
            {t(discussions.isFetchingNextPage ? "project.discussions_loading" : "project.discussions_load_more")}
          </Button>
        </div>
      )}
      {selecting && (
        <TaskSelectionBar
          count={checked.size}
          deleting={deleting}
          onClear={() => setSelection(new Set())}
          onDelete={() => void deleteSelected()}
          deleteLabel={t("project.discussions_delete_selected")}
          selectedLabel={t("project.discussions_selected", { count: checked.size })}
        />
      )}
    </div>
  );
}
