import { useLongPress } from "../hooks/useLongPress";
import { ThreadActionSheet } from "./ThreadActionSheet";
import { memo } from "react";
import { useTranslation } from "react-i18next";
import {
  ActionEdit,
  ActionPin,
  ActionUnpin,
  AdminDelete,
  ICON,
  NavMore,
  NavThreads,
} from "./icons";
import { AgentMark } from "./AgentMark";
import { AvatarStack } from "./AvatarStack";
import { ChatSource, chatProviderName } from "./ChatSource";
import { IdentityMark } from "./IdentityMark";
import { OfflineBadge } from "./OfflineBadge";
import { ProfileImage } from "./ProfileImage";
import { StateMark } from "./StateMark";
import { threadStatusLabelKey } from "./ThreadStatusBadge";
import type { RelaySession } from "../types";
import { canDeleteThread, sessionAgents, threadLabel, type ThreadItem } from "../lib/threads";
import { runtimeLabel } from "../lib/runtimeLabel";
import { formatThreadStamp } from "../lib/threadStamp";
import { queuedRun, queueWaitLabel, shownExecutionPhase } from "../lib/queuedRun";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

export type DiscussionTone = "attn" | "run" | "queued" | "idle";

export type DiscussionItem = ThreadItem & {
  runCount: number;
  artifactCount: number;
};

type ProjectDiscussionRowProps = {
  item: DiscussionItem;
  tone: DiscussionTone;
  now: number;
  onSelect: (sessionId: string) => void;
  onRename?: (session: RelaySession) => void;
  onClose?: (sessionId: string, title?: string) => void;
  onSetDiscussionPin?: (sessionId: string, pinned: boolean) => void;
  discussionPinPending?: boolean;
  discussionSelection?: { selecting: boolean; menuOnly: boolean; checked: boolean; disabled: boolean; onToggle: () => void };
};

const MAX_INLINE_REFS = 2;

/** Wide-surface row for the Project Discussions tab: aligned status track,
 *  identity + context subline, participants track, tabular timestamp, and
 *  overflow menu actions. */
export const ProjectDiscussionRow = memo(function ProjectDiscussionRow({
  item,
  tone: suppliedTone,
  now,
  onSelect,
  onRename,
  onClose,
  onSetDiscussionPin,
  discussionPinPending,
  discussionSelection,
}: ProjectDiscussionRowProps) {
  const { t, i18n } = useTranslation();
  const { session } = item;
  const reading = { nodeOffline: item.nodeOffline, now };
  const executionPhase = shownExecutionPhase(session, reading);
  const queued = queuedRun(session, reading);
  const tone = executionPhase === "unresponsive" || executionPhase === "recovery_required"
    ? "err"
    : queued
      ? "queued"
      : executionPhase && ["stopping", "finalizing"].includes(executionPhase)
        ? "attn"
        : suppliedTone === "idle" && session.status === "failed"
          ? "err"
          : suppliedTone;

  const label = threadLabel(session);
  const stamp = formatThreadStamp(session.updatedAt, i18n.language, now);
  const offlineLabel = item.nodeOffline ? t("thread.node_offline") : "";
  const stateLabel = t(threadStatusLabelKey(session, reading));
  const source = chatProviderName(session.chatProvider, i18n.language);

  const relatedTasks = session.taskActivity?.relatedTasks ?? [];
  const visibleRefs = relatedTasks.slice(0, MAX_INLINE_REFS);
  const extraRefCount = relatedTasks.length - visibleRefs.length;
  const relatedLabels = relatedTasks.map(({ ref, title }) => `${ref} ${title}`).join(", ");
  const relatedLabel = relatedTasks.length ? t("thread.related_tasks", { count: relatedTasks.length }) : "";

  const faces = item.participants?.length
    ? item.participants.map((agent) => ({
        id: agent.id,
        name: agent.displayName,
        mark: <ProfileImage src={agent.profileImageUrl} alt="" fallback={<IdentityMark kind="agent" />} />,
      }))
    : sessionAgents(session).map((agent) => ({
        id: agent,
        name: runtimeLabel(agent),
        mark: <AgentMark agent={agent} size={ICON.sm} />,
      }));
  const participantNames = faces.map((face) => face.name).join(", ");
  const soloParticipant = faces.length === 1 ? faces[0].name : null;

  const queueWait = queued ? queueWaitLabel(queued.queuedAt, now, "minute") : "";
  const status: { text: string; tone: "attn" | "run" | "queued" | "err" | "idle" } | null =
    queued
      ? {
          tone: "queued",
          text: queued.cause === "offline"
            ? t("thread.queued_offline")
            : queueWait ? t("thread.queued_for", { duration: queueWait }) : t("thread.execution_queued"),
        }
      : executionPhase && executionPhase !== "terminal" && executionPhase !== "running"
        ? { tone: executionPhase === "starting" ? "run" : "attn", text: t(`thread.execution_${executionPhase}`) }
        : executionPhase === "running" || tone === "run"
          ? {
              tone: "run",
              text: item.runningAgentName
                ? t("thread.agent_working", { agent: item.runningAgentName })
                : t("thread.group_running"),
            }
          : tone === "attn"
            ? { tone: "attn", text: t("thread.statuses.waiting_for_human") }
            : session.status === "failed"
              ? { tone: "err", text: t("thread.statuses.failed") }
              : session.status === "cancelled"
                ? { tone: "idle", text: t("thread.statuses.cancelled") }
                : null;

  const trimmedTitle = session.title?.trim() ?? "";
  const trimmedGoal = session.taskGoal.trim();
  const preview = trimmedTitle && trimmedGoal && trimmedTitle !== trimmedGoal ? trimmedGoal : "";
  const runCountLabel = item.runCount > 0 ? t("workspace.session_runs", { count: item.runCount }) : "";
  const artifactCountLabel = item.artifactCount > 0 ? t("task_review.artifact_count", { count: item.artifactCount }) : "";
  const hasSubline = Boolean(status || preview || runCountLabel || artifactCountLabel);

  const rowLabel = [
    label,
    source,
    participantNames,
    relatedLabel,
    relatedLabels,
    offlineLabel,
    stateLabel,
    stamp,
  ].filter(Boolean).join(" · ");

  const deleteEnabled = canDeleteThread(item);
  const pinned = Boolean(session.discussionPinned);
  const pinDisabled = discussionPinPending || Boolean(session.deletionRequestedAt);
  const press = useLongPress(!discussionSelection?.selecting && Boolean(
    onRename || onClose || onSetDiscussionPin || discussionSelection,
  ));
  const PinIcon = pinned ? ActionUnpin : ActionPin;
  const pinActionLabel = t(pinned ? "project.discussions_unpin" : "project.discussions_pin");

  const leadMark = pinned
    ? <ActionPin size={ICON.sm} aria-hidden="true" />
    : tone === "run"
      ? <StateMark tone="live" />
      : tone === "attn" || tone === "queued"
        ? <StateMark tone="warn" />
        : tone === "err"
          ? <StateMark tone="bad" />
          : <NavThreads size={ICON.sm} aria-hidden="true" />;

  return (
    <li
      className="discussion-row rail-row list-virtual"
      data-selecting={discussionSelection?.selecting || undefined}
      data-selected={discussionSelection?.checked ? "true" : "false"}
      data-tone={tone}
      data-pinned={pinned ? "true" : undefined}
    >
      {discussionSelection && (!discussionSelection.menuOnly || discussionSelection.selecting) && (
        <span className="discussion-row-selection">
          {deleteEnabled && (
            <Checkbox
              checked={discussionSelection.checked}
              disabled={discussionSelection.disabled}
              aria-label={t("project.discussions_select_row", { name: label })}
              onCheckedChange={discussionSelection.onToggle}
            />
          )}
        </span>
      )}

      <Button
        variant="ghost"
        className="discussion-row-main"
        type="button"
        ref={press.trigger}
        {...press.handlers}
        aria-label={rowLabel}
        onClick={() => onSelect(session.id)}
      >
        <span className="discussion-row-lead" aria-hidden="true">
          {leadMark}
        </span>

        <span className="discussion-row-identity grid gap-(--sp-0-5) min-w-0">
          <span className="discussion-row-title-line inline-cluster min-w-0">
            <strong className="discussion-row-title primary-name truncate min-w-0" title={label}>{label}</strong>
            <ChatSource name={source} />
            {visibleRefs.map((task) => (
              <span
                key={task.taskId}
                className="discussion-row-ref tnum"
                title={`${task.ref} ${task.title}`}
              >
                {task.ref}
              </span>
            ))}
            {extraRefCount > 0 ? (
              <span className="discussion-row-ref tnum" title={relatedLabels}>+{extraRefCount}</span>
            ) : null}
            {item.nodeOffline ? (
              <OfflineBadge className="flex-none" title={offlineLabel} />
            ) : null}
          </span>

          {hasSubline ? (
            <span className="discussion-row-subline meta-text">
              {status ? (
                <span className="discussion-row-status flex-none" data-tone={status.tone}>{status.text}</span>
              ) : null}
              {preview ? (
                <span className="discussion-row-preview truncate min-w-0" title={preview}>{preview}</span>
              ) : null}
              {runCountLabel ? (
                <span className="muted-meta flex-none tnum">{runCountLabel}</span>
              ) : null}
              {artifactCountLabel ? (
                <span className="muted-meta flex-none tnum">{artifactCountLabel}</span>
              ) : null}
            </span>
          ) : null}
        </span>

        <span className="discussion-row-participants">
          {soloParticipant ? (
            <span className="discussion-row-solo meta-text truncate min-w-0" title={soloParticipant}>{soloParticipant}</span>
          ) : null}
          {faces.length > 0 ? (
            <AvatarStack
              className="discussion-row-avatars"
              items={faces}
              max={4}
              label={participantNames}
            />
          ) : null}
        </span>

        <span className="discussion-row-stamp muted-meta tnum">
          {stamp}
        </span>
      </Button>

      {press.open && (
        <ThreadActionSheet
          title={label}
          trigger={press.trigger}
          onOpenChange={press.setOpen}
          onSelectMultiple={discussionSelection?.onToggle}
          selectDisabled={discussionSelection?.disabled}
          onPin={onSetDiscussionPin && (() => onSetDiscussionPin(session.id, !pinned))}
          pinned={pinned}
          pinDisabled={pinDisabled}
          onRename={onRename && (() => onRename(session))}
          onDelete={onClose && (() => onClose(session.id, label))}
          deleteEnabled={deleteEnabled}
        />
      )}
      {discussionSelection?.selecting || press.compact ? null : (
        <span className="discussion-row-actions">
          {(onRename || onClose || onSetDiscussionPin) ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={(
                  <Button
                    variant="icon"
                    size="icon-xs"
                    className="conversation-more-btn"
                    type="button"
                    aria-label={t("thread.more_actions", { name: label })}
                  >
                    <NavMore size={ICON.sm} aria-hidden="true" />
                  </Button>
                )}
              />
              <DropdownMenuContent align="end">
                {onSetDiscussionPin ? (
                  <DropdownMenuItem
                    disabled={pinDisabled}
                    onClick={() => onSetDiscussionPin(session.id, !pinned)}
                  >
                    <PinIcon size={ICON.sm} aria-hidden="true" />
                    {pinActionLabel}
                  </DropdownMenuItem>
                ) : null}
                {onRename ? (
                  <DropdownMenuItem onClick={() => onRename(session)}>
                    <ActionEdit size={ICON.sm} aria-hidden="true" />
                    {t("thread.rename")}
                  </DropdownMenuItem>
                ) : null}
                {onClose ? (
                  <DropdownMenuItem danger disabled={!deleteEnabled} onClick={() => onClose(session.id, label)}>
                    <AdminDelete size={ICON.sm} aria-hidden="true" />
                    {deleteEnabled ? t("thread.delete") : t("thread.delete_blocked")}
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </span>
      )}
    </li>
  );
});
