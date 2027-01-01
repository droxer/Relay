"use client";

import type { MouseEvent, ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { FolderMore, ProjectPin } from "../ProjectFolderControls";
import { DisclosureChevron, FolderOpen, WorkspaceFolder, ICON } from "../icons";
import type { ProjectPins } from "../../hooks/useProjectFolders";
import { GitHubIssueRef } from "../GitHubIssueSource";
import { TaskTagList } from "../TaskTags";
import { cn } from "@/lib/utils";
import { TonePill } from "../StatusPill";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { SortColumnButton } from "@/components/ui/SortableColumnHeader";
import { TaskStatusIcon } from "../TaskStatusIcon";
import { TaskSelectCheckbox } from "../task-board/TaskSelection";
import { hrefForTaskRecord, type TaskRoster } from "../task-board/BacklogRecords";
import { sortIndicator, type SortState } from "../../lib/listSort";
import { issueNeedsProject, NO_GROUP, type IssueGroup, type IssueGroupBy, type IssueSortKey } from "../../lib/issueQueues";
import { TaskRefLink } from "../task-board/TaskRefLink";
import { TaskHoldupLine } from "../task-board/TaskHoldupLine";
import { InlineAssignee, InlineDue, InlinePriority, InlineStatus } from "../task-board/InlineTaskFields";
import type { InlineTaskEdits } from "../../hooks/useInlineTaskEdits";
import type { ProjectListItem, RelayTaskListItem, TaskStatus } from "../../types";

/** What a row needs beyond the task itself, resolved by the page per record. */
export interface IssueRowContext {
  projectName?: string;
  /** A closed project's issue shows its properties but offers no edits. */
  readOnly?: boolean;
  /** The issue's project — its computer decides who may take the issue. */
  project?: ProjectListItem | null;
  ready: boolean;
  agentDisplayName?: string;
  agentImageUrl?: string | null;
}

/**
 * The Issues table: one header, then one `<tbody>` per band.
 *
 * It is a full table, not the project board's lean list, because it is read
 * across projects: the project and the status are columns here. Whichever of
 * them the page groups by moves into the band instead — a row under a band
 * that says "Blocked" has already said it, so the column would only repeat it.
 *
 * Plain markup rather than TanStack: bands are row groups, which a flat row
 * model does not express, and sorting is already the page's (URL-backed).
 */
export function IssuesTable({
  folders,
  groups,
  groupBy,
  groupTotals,
  sort,
  onSort,
  selectAll,
  selectedIds,
  onToggleSelect,
  contextFor,
  onOpenIssue,
  edits = null,
  roster = { agents: [], teams: [] },
}: {
  /** The current page, banded. */
  groups: IssueGroup[];
  folders?: {
    pins: ProjectPins;
    collapsed: Set<string>;
    toggle: (key: string) => void;
    more: (key: string) => void;
    busy: (group: IssueGroup) => boolean;
  };
  groupBy: IssueGroupBy;
  /** Each band's WHOLE size across pages — what a band reports. */
  groupTotals: ReadonlyMap<string, number>;
  sort: SortState<IssueSortKey> | null;
  onSort: (key: IssueSortKey) => void;
  selectAll: ReactNode;
  selectedIds: ReadonlySet<string>;
  onToggleSelect: (taskId: string, shiftKey?: boolean) => void;
  contextFor: (task: RelayTaskListItem) => IssueRowContext;
  onOpenIssue: (taskId: string) => void;
  /** Inline property edits; `null` renders every row read-only. */
  edits?: InlineTaskEdits | null;
  /** The agents and teams a row's assignee picker chooses from. */
  roster?: TaskRoster;
}) {
  const { t } = useTranslation();
  const showStatus = groupBy !== "status";
  const showProject = groupBy !== "project";
  const columnCount = 6 + Number(showStatus) + Number(showProject);

  function head(key: IssueSortKey, label: string, className?: string, align: "start" | "end" = "start"): ReactNode {
    const { active, direction, ariaSort } = sortIndicator(sort, key);
    return (
      <TableHead className={className} aria-sort={sort?.key === key ? ariaSort : undefined}>
        <SortColumnButton label={label} sortKey={key} onSort={onSort} align={align} active={active} direction={direction} />
      </TableHead>
    );
  }

  function bandLabel(group: IssueGroup): string {
    if (groupBy === "status") return t(`backlog.statuses.${group.key as TaskStatus}`);
    if (group.key !== NO_GROUP) return group.label;
    return groupBy === "project" ? t("issues.no_project") : groupBy === "assignee" ? t("issues.unassigned") : t("issues.all");
  }

  function openIssue(event: MouseEvent<HTMLAnchorElement>, taskId: string): void {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    onOpenIssue(taskId);
  }

  return (
    <Table aria-label={t("issues.title")} className="issues-table task-table">
      <TableHeader>
        <TableRow className="backlog-rows-head hover:bg-transparent">
          <TableHead className="w-4 task-col-select">{selectAll}</TableHead>
          <TableHead className="task-col-ref">{t("backlog.col_ref")}</TableHead>
          {head("title", t("issues.col_issue"), "task-col-title")}
          {showStatus ? head("status", t("backlog.status"), "issue-col-status") : null}
          {showProject ? head("project", t("issues.col_project"), "issue-col-project") : null}
          {head("priority", t("backlog.priority"), "task-col-priority")}
          {head("assignee", t("backlog.assignee"), "task-col-assignee")}
          {head("due", t("backlog.due"), "task-col-due", "end")}
        </TableRow>
      </TableHeader>
      {groups.map((group) => (
        <TableBody key={group.key} className="issues-group" aria-label={groupBy === "none" ? undefined : bandLabel(group)}>
          {groupBy === "none" ? null : (
            <TableRow className="issues-band hover:bg-transparent" data-status={groupBy === "status" ? group.key : undefined}
              data-intake={groupBy === "project" && group.key === NO_GROUP ? "true" : undefined}>
              <TableCell className="w-4 task-col-select" aria-hidden="true" />
              <TableCell colSpan={columnCount - 1}>
                {folders ? (
                  <div className="flex items-center gap-2">
                    <button type="button" className="issues-band-inner inline-cluster min-w-0 flex-1 text-start pointer-coarse:min-h-11"
                      aria-expanded={!folders.collapsed.has(group.key)} onClick={() => folders.toggle(group.key)}>
                      <DisclosureChevron size={ICON.xs} aria-hidden="true" className={folders.collapsed.has(group.key) ? "" : "rotate-90"} />
                      {folders.collapsed.has(group.key) ? <WorkspaceFolder size={ICON.md} /> : <FolderOpen size={ICON.md} />}
                      <span className="list-group-name primary-label">{bandLabel(group)}</span>
                      <span className="list-group-count tnum secondary-label">{groupTotals.get(group.key)}</span>
                      {group.key === NO_GROUP && <span className="issues-band-hint">{t("issues.intake_hint")}</span>}
                    </button>
                    {group.key !== NO_GROUP && <ProjectPin id={group.key} name={group.label} pins={folders.pins} />}
                  </div>
                ) : <span className="issues-band-inner inline-cluster min-w-0">
                  {groupBy === "status" ? <TaskStatusIcon status={group.key as TaskStatus} /> : null}
                  <span className="list-group-name primary-label">{bandLabel(group)}</span>
                  <span className="list-group-count tnum secondary-label">{groupTotals.get(group.key) ?? group.tasks.length}</span>
                  {groupBy === "project" && group.key === NO_GROUP ? (
                    <span className="issues-band-hint">{t("issues.intake_hint")}</span>
                  ) : null}
                </span>}
              </TableCell>
            </TableRow>
          )}
          {group.tasks.map((task) => {
            const context = contextFor(task);
            const rowEdits = context.readOnly ? null : edits;
            // Grouped by project, the "No project" band already says it.
            const intake = groupBy !== "project" && issueNeedsProject(task);
            return (
              <TableRow
                key={task.id}
                className="backlog-row group"
                data-status={task.status}
                data-priority={task.priority}
                data-selected={selectedIds.has(task.id) ? "true" : undefined}
              >
                <TableCell className="w-4 task-col-select">
                  {context.readOnly ? null : (
                    <TaskSelectCheckbox
                      className="backlog-select-box"
                      checked={selectedIds.has(task.id)}
                      label={t("backlog.select_task", { title: task.title })}
                      onCheckedChange={(shiftKey) => shiftKey ? onToggleSelect(task.id, true) : onToggleSelect(task.id)}
                    />
                  )}
                </TableCell>
                <TableCell className="code task-col-ref backlog-row-ref">
                  <TaskRefLink task={task} href={hrefForTaskRecord(task.id)} onOpen={() => onOpenIssue(task.id)} />
                </TableCell>
                <TableCell className="task-col-title">
                  <div className="backlog-row-lead-main">
                    <a className="backlog-row-title" href={hrefForTaskRecord(task.id)} onClick={(event) => openIssue(event, task.id)}>
                      {task.title}
                    </a>
                    {intake && task.status !== "done" ? <TonePill tone="warn" label={t("issues.needs_project")} className="issue-intake-chip" /> : null}
                    {showStatus && ["review", "blocked", "waiting_for_human", "running", "queued"].includes(task.status) ? (
                      <span className="issue-phone-state" aria-hidden="true">{t(`backlog.statuses.${task.status}`)}</span>
                    ) : null}
                    <GitHubIssueRef source={task.externalSource} />
                    <TaskTagList tags={task.tags} max={2} />
                    <TaskHoldupLine task={task} compact className={showStatus ? "task-holdup--phone" : undefined} />
                  </div>
                </TableCell>
                {showStatus ? (
                  <TableCell className="issue-col-status">
                    <div className="task-status-cell flex items-center gap-(--sp-1)">
                      <InlineStatus
                        task={task}
                        labeled
                        readOnly={!rowEdits}
                        onChange={(status) => rowEdits?.changeStatus(task, status)}
                        onToggleHold={() => { void rowEdits?.toggleHold(task); }}
                      />
                      <TaskHoldupLine task={task} compact className="task-holdup--desktop" />
                    </div>
                  </TableCell>
                ) : null}
                {showProject ? (
                  <TableCell className="issue-col-project">
                    <span className={cn("issue-project", !context.projectName && "issue-project--none")}>
                      {context.projectName ?? "—"}
                    </span>
                  </TableCell>
                ) : null}
                <TableCell className="task-col-priority">
                  <InlinePriority
                    priority={task.priority}
                    readOnly={!rowEdits}
                    onChange={(priority) => rowEdits?.changePriority(task, priority)}
                  />
                </TableCell>
                <TableCell className="task-col-assignee">
                  <InlineAssignee
                    task={task}
                    agents={roster.agents}
                    teams={roster.teams}
                    project={context.project}
                    display={{ name: context.agentDisplayName, imageUrl: context.agentImageUrl, ready: context.ready }}
                    readOnly={!rowEdits}
                    onChange={(change) => rowEdits?.changeAssignment(task, change)}
                  />
                </TableCell>
                <TableCell className="task-col-due">
                  <InlineDue
                    task={task}
                    readOnly={!rowEdits}
                    onChange={(dueDate) => rowEdits?.changeDue(task, dueDate)}
                  />
                </TableCell>
              </TableRow>
            );
          })}
          {folders && !folders.collapsed.has(group.key) && (groupTotals.get(group.key) ?? 0) > group.tasks.length && (
            <TableRow className="issues-band issues-more">
              <TableCell colSpan={columnCount}>
                <FolderMore busy={folders.busy(group)} onClick={() => folders.more(group.key)} />
              </TableCell>
            </TableRow>
          )}
        </TableBody>
      ))}
    </Table>
  );
}
