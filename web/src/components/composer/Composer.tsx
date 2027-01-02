import "../../styles/features/composer.css";
import "../../styles/features/composer-slip.css";
import { lazy, Suspense, forwardRef, memo, useContext, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { composerPrefix, replaceSlashCommand, stripSlashCommand, type GoalStatusBadge } from "../../lib/goalMode";
import { discussionBot, OPEN_LIMIT, RUNTIMES } from "../../lib/discussion";
import type { AgentTeam, CollaborationStyle, ConnectionGrant, DaemonNodeMonitorRecord, UserAgent, ThreadMessageInput } from "../../types";
import { ComposerImagePreviews, useComposerImages } from "./ComposerImages";
import {
  ComposerAddMenu,
  ComposerConnectionChips,
  connectionRuntimeSupported,
  useComposerConnections,
} from "./ComposerAddMenu";
import { defaultWorkflowId, RETIRED_WORKFLOW_ID } from "../../lib/workflowSelection";
import { agentRoleLabel } from "../../lib/agentRoleLabel";
import { sendShortcutLabel } from "../../lib/sendShortcut";
import {
  ActionAdd,
  ActionHandoff,
  ActionRoute,
  ActionSend,
  ComposerStop,
  ICON,
  NavProjects,
} from "../icons";
import { AgentSelect, type ProjectRoomOption } from "./AgentSelect";
import type { RunPlanProgressProps } from "./RunPlanProgress";
import { ComposerContextLine } from "./ComposerContext";
import { useComposer } from "../../hooks/useComposer";
import { StateMark } from "../StateMark";
import { Badge } from "@/components/ui/badge";
import type { ThreadMessageRetry } from "../../hooks/usePendingThreadMessage";
import { ProjectTaskReferences } from "../markdown/context";
import { taskRanges } from "../../lib/projectTaskReferences";
import { useMentionAutocomplete } from "../../hooks/useMentionAutocomplete";
import { replaceAddressRun, type MentionCandidate } from "../../lib/mentions";
import { skillRangesAt } from "../../lib/skillCommands";
import { MentionHighlight } from "./MentionHighlight";
import { Button } from "@/components/ui/button";
import { MentionPopup } from "./MentionPopup";
import { CommandInput } from "@/components/ui/command";
import { ThreadRuntimeReadout, ThreadRuntimeSelect } from "./ThreadRuntimeSelect";
import { ThreadProjectSelect, type DraftProjectSelection } from "./ThreadProjectSelect";
import { useSkillMenu } from "./useSkillMenu";
import { Textarea } from "@/components/ui/textarea";
import { resolveThreadMessageAddress } from "../../lib/messageRouting";
import type { QueueAddress } from "../../lib/threadQueue";
import type { ThreadPermissionMode } from "relay-core";
import { ComposerPermissionMode } from "./ComposerPermissionMode";


export type ComposerHandle = {
  clear: () => void;
  removeAttachments: (ids: readonly string[]) => void;
  focus: () => void;
  getText: () => string;
  /** Put text back in the box — used to return a message a failed send ate. */
  setText: (text: string) => void;
  continueDiscussion: (text: string) => void;
  /** Send this text as the message, as if typed and submitted — a picked
   *  answer goes through exactly the path a typed one does. A draft already
   *  in the box is put back afterwards rather than lost. */
  send: (text: string, options?: ComposerSendOptions) => Promise<boolean>;
};

export type ComposerSendOptions = {
  userMessageId?: string;
  /** `discuss` asks without handing the agent work: nothing it reports can
   *  move a task. Default is the composer's own `accomplish`. */
  intent?: ThreadMessageInput["intent"];
  /** Approves the step an approval wait holds back, rather than asking for
   *  changes (ADR-023). Only an approval wait's own pick sets it. */
  approve?: boolean;
  /** Read the text the way a typed draft is read — a leading `@` addresses
   *  an agent — rather than as a picked answer. A queued message sets it. */
  asTyped?: boolean;
};

/** How dispatch should read the box. `literal`: the text is a picked answer,
 *  sent as written — a leading "@" is the agent's wording, not an address.
 *  `questionId`: the wait this message answers (see `AwaitingInput`).
 *  `approve`: the answer approves that wait's held step. */
export type MentionAction = { kind: "delegate" | "handoff"; targetId: string; requesterId: string; sessionId: string };
export type ComposerDispatchOptions = { toProjectBot?: boolean; summaryOfRoundId?: string; replyToRoundId?: string; mentionAction?: MentionAction; userMessageId?: string; attachmentIds?: string[]; connectionGrants?: ConnectionGrant[]; literal?: boolean; questionId?: string; approve?: boolean };

const CreateAgentDialog = lazy(() => import("../agents/CreateAgentDialog").then(m => ({ default: m.CreateAgentDialog })));
const RunPlanProgress = lazy(() => import("./RunPlanProgress").then(m => ({ default: m.RunPlanProgress })));
const ComposerMentionActions = lazy(() => import("./ComposerMentionActions"));
const ComposerMentionFooterChip = lazy(() => import("./ComposerMentionActions").then(m => ({ default: m.ComposerMentionFooterChip })));

// Message composer: textarea, agent control, and the send/cancel
// control. Draft state stays inside this component so every
// keystroke does not re-render the full application shell and transcript.
type ComposerProps = {
  draftKey?: string;
  setupUserId?: string;
  sessionId?: string;
  requesterId?: string;
  taskId?: string | null;
  canEditConnections?: boolean;
  logicalAgents: UserAgent[];
  activeLogicalAgentId: string | null;
  onLogicalAgentPicked: (agent: UserAgent) => void;
  /** Teams whose whole roster lives on the thread's computer. */
  teams?: AgentTeam[];
  /** The team this round runs: the pick, or a team thread's own team. */
  activeTeamId?: string | null;
  onTeamPicked?: (team: AgentTeam) => void;
  activeAgentDisplayName: string;
  workingAgentName?: string;
  /** Show the floating working indicator above the composer (e.g. when the
   *  transcript's own tail progress cue is scrolled out of view). */
  showWorkingLine?: boolean;
  selectedUser: string;
  initializingThread: boolean;
  /** A project room owns its Computer and roster, so neither is editable here. */
  projectName?: string;
  projectId?: string;
  draftProject?: DraftProjectSelection;
  /** The project's roster as one target: the round runs every member. */
  projectRoom?: ProjectRoomOption | null;
  projectRoomSelected?: boolean;
  onProjectRoomPicked?: () => void;
  /** Archived or disabled projects remain readable but cannot start another round. */
  readOnly?: boolean;
  runtimeNodes: DaemonNodeMonitorRecord[];
  runtimeNodeId: string | null;
  /** The picked computer resolved against the whole fleet, not just the
   *  currently-selectable subset. */
  selectedRuntimeNode: DaemonNodeMonitorRecord | null;
  /** The thread (or its project) is still on its way, so what the context
   *  row should say is not known yet: the row
   *  holds the readout's line, saying nothing, and the picker waits, rather
   *  than claim there is no computer or offer a team the project room will
   *  replace — each swap was a layout shift. */
  contextPending?: boolean;
  /** The computer an already-started thread is pinned to, shown read-only. */
  activeRuntimeNode: DaemonNodeMonitorRecord | null;
  onRuntimeNodeChange: (nodeId: string) => void;
  running: boolean;
  groupChat?: { roundId: string; deliberation?: { conversational?: boolean; coordinatorAgentId?: string }; participantNames?: Record<string, string>; assignments: { agentId: string }[] };
  permissionMode?: ThreadPermissionMode;
  reserveThreadControls?: boolean;
  permissionModePending?: boolean;
  onPermissionModeChange?: (mode: ThreadPermissionMode) => void;
  /** Agents `@` may name in this thread — the ones on its computer. Empty
   *  while staging a new thread, where the footer picker chooses the target. */
  mentionCandidates?: MentionCandidate[];
  onSend: (style?: CollaborationStyle, intent?: ThreadMessageInput["intent"], options?: ComposerDispatchOptions) => void | Promise<boolean | void>;
  messageRetry?: ThreadMessageRetry | null;
  queueMessageRetry?: ThreadMessageRetry | null;
  onCancelRun: () => void;
  /** Takes a draft written while the run is going. Without it, the box
   *  cannot send until the run ends. */
  onQueue?: (text: string, address: QueueAddress) => boolean | void | Promise<boolean>;
  onSendNow?: (text: string, address: QueueAddress) => Promise<boolean>;
  queuePending?: boolean;
  /** Docked on the card's top edge — what the thread is waiting to hear. */
  prompt?: ReactNode;
  goalStatus?: GoalStatusBadge;
  discussionProgress?: ReactNode;
  runPlan?: RunPlanProgressProps;
  /** Docked under `prompt` — the messages waiting for the next round. */
  queue?: ReactNode;
  /** Replaces the default placeholder, e.g. to name who is being answered. */
  placeholder?: string;
  workflowControls?: { prompt?: ReactNode };
};

export const Composer = memo(forwardRef<ComposerHandle, ComposerProps>(function Composer({
  workflowControls,
  draftKey, setupUserId, sessionId, requesterId, taskId, canEditConnections = true, logicalAgents, activeLogicalAgentId, onLogicalAgentPicked,
  teams, activeTeamId, onTeamPicked, activeAgentDisplayName, workingAgentName, showWorkingLine = false, selectedUser,
  initializingThread, contextPending = false, projectName, projectId, draftProject, projectRoom = null,
  projectRoomSelected = false, onProjectRoomPicked, readOnly = false,
  runtimeNodes, runtimeNodeId, selectedRuntimeNode, activeRuntimeNode, onRuntimeNodeChange,
  running: runActive, groupChat, permissionMode, reserveThreadControls, permissionModePending, onPermissionModeChange,
  mentionCandidates = [], onSend, messageRetry, queueMessageRetry, onCancelRun, onQueue, onSendNow, queuePending = false,
  prompt, queue, goalStatus, discussionProgress, runPlan, placeholder,
}, ref) {
  const { t } = useTranslation();
  const composer = useComposer(draftKey);
  const imageInput = useComposerImages(draftKey);
  // Workflow decisions can outlast the current execution. Keep every send
  // path in queue mode until the entire run closes.
  const running = runActive || !!workflowControls;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const currentDraft = useRef({ key: draftKey, text: "" });
  const connections = useComposerConnections({
    draftKey,
    sessionId: initializingThread ? undefined : sessionId,
    taskId,
    running,
    readOnly,
    canEdit: canEditConnections,
  });
  const uploadNode = initializingThread ? selectedRuntimeNode : activeRuntimeNode;
  const uploadUnavailableReason = uploadNode?.clientOutdated === true
    ? t("composer.upload_client_outdated")
    : undefined;
  const {
    composerText, setComposerText, textareaRef,
  } = composer;
  currentDraft.current = { key: draftKey, text: composerText };
  // Derived every render rather than stored: the draft text is the only
  // source of truth for who this message addresses.
  const { parsed, command, goal, skillStart } = useMemo(
    () => composerPrefix(composerText, mentionCandidates),
    [composerText, mentionCandidates],
  );
  const slashActionKind = command && command.kind !== "goal" ? command.kind : null;
  // A mention is a selection: while the draft addresses someone, the footer
  // names that agent rather than the picker's standing choice, so the composer
  // gives one answer to "who runs this?" instead of two. Staging a new team
  // thread is the exception — creation runs the whole roster, so it keeps
  // naming the team. A started thread sends the mention, so it names the agent.
  const [changedTarget, setChangedTarget] = useState<string>();
  const [continuedRound, setContinuedRound] = useState<string>();
  const coordinator = discussionBot(groupChat);
  const botDefault = Boolean(coordinator && !parsed.mentions.length && groupChat
    && (running || (changedTarget !== groupChat.roundId && continuedRound !== groupChat.roundId)));
  const replyGroup = groupChat && !initializingThread && !parsed.mentions.length && !botDefault
    && (running || changedTarget !== groupChat.roundId) ? groupChat : undefined;
  const recipientsInDraft = botDefault && coordinator ? [projectRoom?.botAgentId ?? coordinator]
    : running && groupChat && !coordinator
    ? Array.from(new Set([...groupChat.assignments.map(item => item.agentId), ...parsed.addressAgentIds]))
    : replyGroup?.assignments.map(item => item.agentId) ?? parsed.addressAgentIds;
  const addressedLogicalAgentId = activeTeamId && initializingThread && parsed.addressAgentIds.length < 2
    ? null
    : recipientsInDraft[0] ?? null;
  const groupNames = recipientsInDraft.length > 1 ? recipientsInDraft.map(id =>
    groupChat?.participantNames?.[id] ?? logicalAgents.find(agent => agent.id === id)?.displayName
      ?? t("queue.recipient_unavailable")) : undefined;
  const groupLabel = command ? undefined : groupNames && t("deliberation.message", { count: groupNames.length });
  // A mention names one member, so it narrows a project round away from the
  // roster exactly the way picking that member in the footer would.
  const roomSelected = Boolean(projectRoom?.projectLead && projectRoomSelected && !addressedLogicalAgentId);
  // Who this message reaches, resolved the way the footer picker names it,
  // so the field's placeholder and accessible name never disagree with it.
  const addressedName = addressedLogicalAgentId
    ? logicalAgents.find((agent) => agent.id === addressedLogicalAgentId)?.displayName
    : undefined;
  const targetTeam = projectName ? undefined : teams?.find((team) => team.id === activeTeamId && !team.deletedAt);
  const targetName = addressedName
    ?? targetTeam?.name
    ?? (roomSelected && projectRoom?.projectLead ? projectRoom.botName || t("project.roles.project_manager")
      : roomSelected && projectRoom?.agentIds.length ? t("composer.target_room") : activeAgentDisplayName);
  const requester = logicalAgents.find(agent => agent.id === requesterId);
  const singleTarget = !goal && !running && sessionId && requesterId && !initializingThread && !readOnly
    && parsed.mentions.length === 1 && !parsed.blocked && addressedLogicalAgentId !== requesterId
    ? addressedLogicalAgentId : null;
  const [action, setAction] = useState<MentionAction | null>(null);
  if (action && (slashActionKind || action.sessionId !== sessionId || action.targetId !== singleTarget || action.requesterId !== requesterId)) {
    setAction(null);
  }
  const effectiveAction: MentionAction | null = slashActionKind && singleTarget && requesterId && sessionId
    ? { kind: slashActionKind, targetId: singleTarget, requesterId, sessionId }
    : action;
  const requesterName = requester?.displayName ?? t("delegation.requester");
  const targetRole = singleTarget && agentRoleLabel(logicalAgents.find(agent => agent.id === singleTarget), t);
  const canDelegate = requester && singleTarget && mentionCandidates.some(c => c.id === requester.id && c.eligible)
    && (requester.delegationAgentIds == null || requester.delegationAgentIds.includes(singleTarget));
  const slashObjective = slashActionKind && command
    ? composerText.slice(Math.max(parsed.mentions.at(-1)?.end ?? 0, command.end)).trim()
    : "";
  const slashIssue = !slashActionKind ? null
    : initializingThread || !sessionId || !requesterId || running ? t("delegation.slash_unavailable")
    : parsed.blocked ? null
    : parsed.mentions.length !== 1 ? t(slashActionKind === "delegate" ? "delegation.slash_target_delegate" : "delegation.slash_target_handoff", { requester: requesterName })
    : addressedLogicalAgentId === requesterId ? t(slashActionKind === "delegate" ? "delegation.slash_self_delegate" : "delegation.slash_self_handoff", { requester: requesterName })
    : slashActionKind === "delegate" && !canDelegate ? null
    : slashActionKind === "delegate" && !slashObjective ? t("delegation.slash_objective_required")
    : null;
  const commandWarn = Boolean(slashIssue || (slashActionKind === "delegate" && singleTarget && !canDelegate));
  const highlightRef = useRef<HTMLDivElement | null>(null);
  const [composing, setComposing] = useState(false);
  const references = useContext(ProjectTaskReferences);
  const hasHash = composerText.includes("#");
  useEffect(() => {
    if (hasHash) references?.request();
  }, [hasHash, references]);
  const taskTokens = references && hasHash ? taskRanges(composerText, references.index) : [];
  const skillTokens = useMemo(
    () => parsed.blocked ? [] : skillRangesAt(composerText, skillStart),
    [composerText, parsed.blocked, skillStart],
  );
  const mentions = useMentionAutocomplete({
    tasks: references?.index,
    text: composerText,
    candidates: mentionCandidates,
    setText: setComposerText,
    textareaRef,
  });
  // The footer picker and `@` are one selection, so picking in the footer
  // rewrites the draft's address run instead of losing to it at dispatch — a
  // leading mention outranks the picker when the message is sent.
  const pickLogicalAgent = (agent: UserAgent) => {
    if (parsed.mentions.length > 0) {
      setComposerText(replaceAddressRun(composerText, parsed.mentions, agent.displayName));
      textareaRef.current?.focus();
    }
    setChangedTarget(groupChat?.roundId);
    onLogicalAgentPicked(agent);
  };
  // Picking a team addresses the whole roster, so a leftover mention naming one
  // agent would quietly narrow the round back down to them.
  const dropMentions = () => {
    if (parsed.mentions.length === 0) return;
    const start = parsed.mentions[0].start;
    const end = parsed.mentions[parsed.mentions.length - 1].end;
    setComposerText(`${composerText.slice(0, start)}${composerText.slice(end).trimStart()}`);
  };
  const pickTeam = (team: AgentTeam) => {
    setChangedTarget(groupChat?.roundId);
    dropMentions();
    onTeamPicked?.(team);
  };
  // Same reason as a team: a leftover mention would quietly narrow a round the
  // author just aimed at the whole project roster.
  const pickRoom = () => {
    setChangedTarget(groupChat?.roundId);
    dropMentions();
    onProjectRoomPicked?.();
  };
  const sendShortcutTitle = useMemo(
    () => t("composer.send_shortcut", { shortcut: sendShortcutLabel() }),
    [t],
  );

  // Both keyboard and form submission share one lock per draft scope for the
  // lifetime of the request, so switching threads never inherits another
  // thread's in-flight lock and sending never needs to remount the composer.
  const sendScope = draftKey ?? "__default__";
  const sendingKeys = useRef(new Set<string>());
  type Submission = "default" | "immediate";
  const [submissions, setSubmissions] = useState<ReadonlyMap<string, Submission>>(() => new Map());
  const submitting = submissions.has(sendScope);
  const sendingNow = submissions.get(sendScope) === "immediate";
  const sendNowLabel = t(sendingNow ? "composer.sending" : "queue.send_now");
  const sendPending = submitting || queuePending;
  const setScopeSubmitting = (scope: string, mode?: Submission) => {
    setSubmissions((current) => {
      if (current.get(scope) === mode) return current;
      const next = new Map(current);
      if (mode) next.set(scope, mode);
      else next.delete(scope);
      return next;
    });
  };
  const hasUnconfirmedSend = Boolean(messageRetry || queueMessageRetry);
  // One answer to "can this draft be sent?", read by both the button's
  // `disabled` and the keyboard path. They were written separately and had
  // already drifted: the button also refused a staged thread with no computer
  // picked, but `triggerSend` did not, so the keyboard shortcut dispatched a round with no
  // runtime — the very bypass the mention comment below was added to close.
  const recipients = addressedLogicalAgentId ? recipientsInDraft
    : roomSelected && projectRoom ? projectRoom.agentIds : targetTeam?.memberAgentIds ?? [activeLogicalAgentId];
  const skills = useSkillMenu(composerText, setComposerText, textareaRef, recipients,
    projectId ?? draftProject?.projectId ?? undefined, false, parsed.blocked ? composerText.length : skillStart);
  const recipientAgents = logicalAgents.filter(agent => recipients?.includes(agent.id));
  const runtimes = recipientAgents.map(agent => agent.executorKind);
  const needsAdapter = runtimes.some(runtime => !["codex", "claude"].includes(runtime));
  const connectionCompatibilityWarning = connections.grants.length > 0
    ? uploadNode && (!uploadNode.capabilities?.includes("service-connections")
        || (needsAdapter && !uploadNode.capabilities.includes("connection-adapters")))
      ? t("composer.connections_client_outdated")
      : runtimes.some(runtime => !connectionRuntimeSupported(runtime))
        ? t("composer.connections_runtime_unsupported")
        : undefined
    : undefined;
  const cannotSendAsWritten = hasUnconfirmedSend || readOnly || contextPending
    || imageInput.busy
    || connections.saving
    || Boolean(connectionCompatibilityWarning)
    || (!!uploadUnavailableReason && imageInput.images.length > 0)
    || (!composerText.trim() && !imageInput.images.length)
    || (initializingThread && !projectName && !runtimeNodeId)
    || (initializingThread && defaultWorkflowId(targetTeam) === RETIRED_WORKFLOW_ID);
  const unsupported = recipientAgents.find(agent => !RUNTIMES.includes(agent.executorKind));
  const groupIssue = command || recipientsInDraft.length < 2 ? null
    : unsupported ? t("deliberation.unsupported", { name: unsupported.displayName })
    : recipientsInDraft.length > OPEN_LIMIT && !(replyGroup && coordinator) ? t("deliberation.limit", { limit: OPEN_LIMIT })
    : imageInput.images.length || connections.grants.length ? t("deliberation.requirements")
    : null;
  const delegateBody = slashActionKind ? slashObjective : composerText.slice(parsed.mentions[0]?.end).trim();
  const cannotSend = cannotSendAsWritten || !!groupIssue || parsed.blocked || !!slashIssue || Boolean(effectiveAction && (
    imageInput.images.length || (effectiveAction.kind === "delegate" && (!canDelegate || !delegateBody))
  ));
  // A draft written mid-run waits in the queue. Text only: an image is an
  // upload bound to this box, so a draft carrying one waits here instead.
  const canQueue = !command && !groupIssue && !effectiveAction && !hasUnconfirmedSend && running && !!onQueue && !readOnly && !!composerText.trim() && !imageInput.images.length && !imageInput.busy;
  const triggerSend = async ({ intent, literal, approve, userMessageId, immediate }: {
    intent?: ThreadMessageInput["intent"]; literal?: boolean; approve?: boolean; userMessageId?: string; immediate?: boolean;
  } = {}): Promise<boolean> => {
    if (sendingKeys.current.has(sendScope) || queuePending || !mounted.current) return false;
    const enqueue = !literal && canQueue ? (immediate ? onSendNow : onQueue) : undefined;
    if (immediate && !enqueue) return false;
    if (!enqueue) {
      if (running) return false;
      if (literal ? cannotSendAsWritten : cannotSend) return false;
    }
    const scope = sendScope;
    sendingKeys.current.add(scope);
    setScopeSubmitting(scope, immediate ? "immediate" : "default");
    try {
      if (enqueue) {
        const address = resolveThreadMessageAddress({
          text: composerText,
          candidates: mentionCandidates,
          defaultAgentId: groupChat || roomSelected || targetTeam ? undefined : activeLogicalAgentId,
        });
        if (address.blocked) return false;
        const queuedAddress: QueueAddress = address.addressAgentIds.length
          ? { addressAgentIds: address.addressAgentIds }
          : targetTeam && !groupChat ? { addressTeamId: targetTeam.id } : {};
        if (await enqueue(composerText, queuedAddress) === false) return false;
        if (mounted.current && currentDraft.current.key === draftKey && currentDraft.current.text === composerText) {
          setComposerText("");
        }
        return true;
      }

      const sent = await onSend(undefined, intent ?? (botDefault && !literal ? "discuss" : undefined), {
        ...(!literal && botDefault ? { toProjectBot: true } : {}),
        ...(!literal && replyGroup ? { replyToRoundId: replyGroup.roundId } : {}),
        ...(!literal && !userMessageId && effectiveAction ? { mentionAction: effectiveAction } : {}),
        ...(userMessageId ? { userMessageId } : {}),
        ...(literal ? { literal: true } : {}),
        ...(approve ? { approve: true } : {}),
        ...(imageInput.images.length ? { attachmentIds: imageInput.images.map(image => image.id) } : {}),
        ...(initializingThread && connections.grants.length ? { connectionGrants: connections.grants } : {}),
      });
      if (sent === false) return false;
      if (!mounted.current) return true;
      if (currentDraft.current.key === draftKey) {
        if (effectiveAction && !literal && !userMessageId && currentDraft.current.text === composerText) {
          setComposerText("");
        }
        for (const image of imageInput.images) imageInput.remove(image.id);
        if (initializingThread) connections.clearDraft();
      }
      return true;
    } catch {
      // Dispatch owns error reporting; keep the draft for retry.
      return false;
    } finally {
      sendingKeys.current.delete(scope);
      if (mounted.current) setScopeSubmitting(scope);
    }
  };

  const retryDelivery = async (message: ThreadMessageRetry) => {
    if (sendingKeys.current.has(sendScope) || message.busy) return;
    const scope = sendScope;
    sendingKeys.current.add(scope);
    setScopeSubmitting(scope, "default");
    try {
      if (await message.retry() && mounted.current && currentDraft.current.key === draftKey) {
        for (const id of message.attachmentIds ?? []) imageInput.remove(id);
      }
    } finally {
      sendingKeys.current.delete(scope);
      if (mounted.current) setScopeSubmitting(scope);
    }
  };

  // A picked answer lands in the box first, then sends once the box (and the
  // handle dispatch reads it through) holds it.
  const queuedSendRef = useRef<{ text: string; intent?: ThreadMessageInput["intent"]; approve?: boolean; userMessageId?: string; literal: boolean; resolve: (sent: boolean) => void } | null>(null);
  // A pick's `literal` read reaches the send through the queue, never the box.
  const triggerSendRef = useRef(triggerSend);
  // Declared first so the queued send below sees this render's closure.
  useEffect(() => { triggerSendRef.current = triggerSend; });
  useEffect(() => {
    const queued = queuedSendRef.current;
    if (!queued || queued.text !== composerText) return;
    queuedSendRef.current = null;
    void triggerSendRef.current(queued).then(queued.resolve);
  }, [composerText]);
  useEffect(() => () => {
    queuedSendRef.current?.resolve(false);
    queuedSendRef.current = null;
  }, []);
  useImperativeHandle(ref, () => ({
    clear: () => setComposerText(""),
    removeAttachments: ids => ids.forEach(id => imageInput.remove(id)),
    focus: () => textareaRef.current?.focus(),
    getText: () => composerText,
    setText: (text: string) => setComposerText(text),
    continueDiscussion: (text: string) => {
      if (!composerText.trim()) {
        setChangedTarget(undefined);
        setContinuedRound(groupChat?.roundId);
        setComposerText(text);
      }
      textareaRef.current?.focus();
    },
    send: (text: string, options?: ComposerSendOptions) => {
      if (sendingKeys.current.has(sendScope) || queuePending) return Promise.resolve(false);
      queuedSendRef.current?.resolve(false);
      queuedSendRef.current = null;
      const intent = options?.intent;
      const approve = options?.approve === true;
      const literal = options?.asTyped !== true;
      // Whatever the person had started typing is theirs: it goes back in the
      // box once the picked answer has gone. A pick that failed leaves the box
      // exactly as it was, empty included — the answer was never a draft, and
      // a stale one sitting there reads as if it still needs sending.
      const previous = composerText;
      const draft = composerText.trim() && composerText !== text ? composerText : null;
      const sent = text === composerText
        ? triggerSendRef.current({ intent, literal, approve, userMessageId: options?.userMessageId })
        : new Promise<boolean>((resolve) => {
          queuedSendRef.current = { text, intent, approve, userMessageId: options?.userMessageId, literal, resolve };
          setComposerText(text);
        });
      return sent.then((ok) => {
        if (!mounted.current) return ok;
        // Only while the box still holds the pick: a newer pick may own it.
        if (!ok) setComposerText((current) => (current === text ? previous : current));
        else if (draft !== null) setComposerText(draft);
        return ok;
      });
    },
  }), [composerText, groupChat?.roundId, imageInput, queuePending, sendScope, setComposerText, textareaRef]);

  const [creatingAgent, setCreatingAgent] = useState(false);
  if (setupUserId && !contextPending && !logicalAgents.length && !composerText
    && !imageInput.images.length && !imageInput.busy && !connections.grants.length && !hasUnconfirmedSend) {
    return (
      <form className="composer composer-setup" onSubmit={event => event.preventDefault()}>
        <p>{t("thread.no_available_agent")}</p>
        <Button type="button" onClick={() => setCreatingAgent(true)}>
          <ActionAdd size={ICON.md} />{t("agents_page.create_action")}
        </Button>
        {creatingAgent && (
          <Suspense fallback={null}>
            <CreateAgentDialog open userId={setupUserId} onClose={() => setCreatingAgent(false)} onCreated={onLogicalAgentPicked} />
          </Suspense>
        )}
      </form>
    );
  }

  // A project room owns its computer and its workspace, so the room names
  // itself here instead of offering a machine; a thread that has started names
  // the computer it was pinned to; only a thread still being staged gets a
  // picker.
  //
  // A started thread's answer is a fact, not a choice, and the thread header
  // now states it as a mark — so the readouts stand down wherever that header
  // is on screen (`--header-fact`, hidden above the phone breakpoint) rather
  // than printing the same computer or project twice on one screen. Only the
  // picker, the one slot that can still be acted on, always shows.
  const headerStatesIt = !initializingThread ? "composer-context--header-fact" : undefined;
  const computerSlot = draftProject?.projectId ? null : contextPending ? (
    <span className="composer-context composer-context--header-fact" aria-hidden="true" />
  ) : projectName ? (
    // Same readout shape as the pinned computer, different words: a project
    // thread's settled fact is its shared workspace, not a machine.
    <ComposerContextLine
      className={headerStatesIt}
      label={t("thread.runs_in")}
      mark={<NavProjects size={ICON.sm} aria-hidden="true" />}
      name={projectName}
      title={t("project.shared_workspace")}
      srDetail={t("project.shared_workspace")}
    />
  ) : initializingThread ? (
    <ThreadRuntimeSelect
      nodes={runtimeNodes}
      value={runtimeNodeId}
      selectedNode={selectedRuntimeNode}
      onValueChange={onRuntimeNodeChange}
    />
  ) : (
    <ThreadRuntimeReadout
      className={headerStatesIt}
      node={activeRuntimeNode}
      nodeId={runtimeNodeId}
    />
  );

  return (
    <form className="composer" onSubmit={(e) => { e.preventDefault(); triggerSend(); }}>
      {workflowControls?.prompt ? (
        <div className="workflow-controls mx-auto flex w-full flex-col items-end gap-(--sp-2)">
          {workflowControls.prompt}
        </div>
      ) : !workflowControls && running && showWorkingLine && !prompt && !hasUnconfirmedSend ? (
        <div className="composer-working-line" aria-live="off">
          <div className="composer-working-inner">
            <StateMark tone="live" />
            <span className="composer-working-text">
              {workingAgentName ? t("thread.agent_working", { agent: workingAgentName }) : t("agent_stream.empty_working")}
            </span>
          </div>
        </div>
      ) : null}
      {!workflowControls && (goalStatus ? (
        <div className="composer-working-inner" role="status">
          <span className="composer-goal-status">
            <Badge variant={goalStatus.variant} size="compact">
              <StateMark tone={goalStatus.tone} shape={goalStatus.shape} />
              {t(goalStatus.key)}
            </Badge>
            {goalStatus.reason ? <span className="composer-working-text">· {goalStatus.reason}</span> : null}
          </span>
        </div>
      ) : discussionProgress)}
      {prompt || queue || hasUnconfirmedSend || runPlan ? (
        <div className="composer-dock">
          {runPlan && (
            <Suspense fallback={null}>
              <RunPlanProgress key={sessionId} {...runPlan} />
            </Suspense>
          )}
          {!workflowControls && prompt}
          {queue}
          {([["direct", messageRetry], ["queue", queueMessageRetry]] as const).map(([kind, message]) => message ? (
            <div className="composer-slip" key={kind}>
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <div className="min-w-0 flex-1 text-sm">
                  <p className="font-medium" role="status">{t(message.busy ? "composer.sending" : "composer.unconfirmed_send")}</p>
                  <p className="truncate">{message.text}</p>
                </div>
                <Button type="button" size="xs" variant="outline" disabled={readOnly || sendPending || message.busy}
                  onClick={() => void retryDelivery(message)}>{t("composer.retry_send")}</Button>
                <Button type="button" size="xs" variant="ghost" disabled={sendPending || message.busy}
                  onClick={message.dismiss}>{t("composer.dismiss_send")}</Button>
              </div>
            </div>
          ) : null)}
        </div>
      ) : null}
      <div
        className="composer-input-wrap"
        data-running={running || undefined}
        data-mention-action={effectiveAction?.kind}
        data-mention-warning={slashIssue || (effectiveAction && imageInput.images.length > 0) ? "" : undefined}
      >
        <div className="composer-input">
          <ComposerImagePreviews input={imageInput} />
          {singleTarget && requesterId && sessionId && (!running || effectiveAction) ? (
            <Suspense fallback={null}>
              <ComposerMentionActions
                action={effectiveAction}
                canDelegate={Boolean(canDelegate)}
                hasImages={imageInput.images.length > 0}
                requesterId={requesterId}
                requesterName={requesterName}
                sendPending={sendPending}
                sessionId={sessionId}
                targetId={singleTarget}
                targetName={targetName}
                targetRole={targetRole}
                onSelect={(next) => {
                  if (command && slashActionKind) {
                    if (!next) {
                      setComposerText(stripSlashCommand(composerText, command));
                    } else if (next.kind !== slashActionKind) {
                      setComposerText(replaceSlashCommand(composerText, command, next.kind));
                    }
                    setAction(null);
                  } else {
                    setAction(next);
                  }
                  textareaRef.current?.focus();
                }}
              />
            </Suspense>
          ) : null}
          {skills.menu && <div className="mention-popup" data-skills="">{skills.menu}</div>}
          <MentionPopup taskState={mentions.taskOpen ? references?.state : undefined} matches={mentions.matches} onPick={mentions.pick}>
          {/* The mirror sits under the textarea inside a positioned wrapper so
              the pills track the text through resize and scroll. */}
          <div className="composer-textarea-wrap relative grid min-w-0" data-mention-ink={(parsed.mentions.length > 0 || taskTokens.length > 0 || skillTokens.length > 0 || Boolean(command)) && !composing ? true : undefined}>
            <MentionHighlight ref={highlightRef} text={composerText} mentions={parsed.mentions} tasks={taskTokens} command={command} commandWarn={commandWarn} skills={skillTokens} />
            {/* The shared Textarea, with the composer's own geometry on top:
                this field is one of two grid-stacked layers (the other is the
                mention mirror) and the two must break text identically, so the
                padding, font, and wrapping come from `.composer-textarea`
                rather than the primitive's defaults. Going through the
                primitive anyway keeps every multi-line field in the app one
                component, and lets the CSS stop reaching through a tag name. */}
            {/* The composer textarea IS the combobox input while `@` is open.
                `Combobox.Input` renders an <input> by default, so the Textarea
                comes in through `render` — and `type` is cleared because the
                primitive sets `type="text"`, which is not a valid attribute on
                a <textarea>.

                The conditional ARIA this used to write by hand is gone and not
                missed: base-ui applies `role="combobox"`, `aria-expanded`,
                `aria-controls`, `aria-autocomplete` and `aria-activedescendant`
                only while the list is open, so a composer with no `@` in
                flight still announces as the plain multi-line field it is. */}
            <CommandInput
              render={<Textarea ref={textareaRef} rows={1} /> as never}
              {...skills.aria}
              type={undefined}
              className="composer-textarea"
              aria-label={!selectedUser ? t("composer.aria_label_no_user")
                : groupLabel ?? (targetName ? t("composer.aria_label", { user: selectedUser, agent: targetName })
                  : t("composer.choose_agent"))}
              autoComplete="off"
              disabled={readOnly}
              name="message"
              placeholder={groupLabel ?? placeholder ?? (!selectedUser ? t("composer.placeholder_no_user")
                : !targetName ? t("composer.choose_agent")
                  : running && onQueue ? t("composer.placeholder_queue")
                    : t("composer.placeholder_named", { target: targetName }))}
              value={composerText}
              onChange={(e) => {
                setComposerText(e.target.value);
                skills.setCaret(e.target.selectionStart);
                mentions.onCaretChange(e.target.selectionStart ?? e.target.value.length);
              }}
              onSelect={(e) => { skills.setCaret(e.currentTarget.selectionStart); mentions.onCaretChange(e.currentTarget.selectionStart ?? 0); }}
              onFocus={mentions.focus}
              onBlur={() => { skills.setCaret(null); mentions.blur(); }}
              onKeyDown={(e) => {
                // Enter confirms IME composition without sending or picking.
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) {
                  e.preventBaseUIHandler();
                  return;
                }
                // Shift+Enter always keeps the textarea's native newline.
                if (e.key === "Enter" && e.shiftKey) {
                  e.preventBaseUIHandler();
                  return;
                }
                if (!e.metaKey && !e.ctrlKey && skills.handleKey(e.key)) {
                  e.preventDefault();
                  e.preventBaseUIHandler();
                  e.stopPropagation();
                  return;
                }
                // The popup gets first refusal on navigation keys.
                if (!(e.metaKey || e.ctrlKey) && mentions.handleKey(e.key)) {
                  e.preventDefault();
                  return;
                }
                // Do not send an unfinished reference while its candidates are loading.
                if (e.key === "Enter" && mentions.taskOpen && references?.state === "loading" && !e.metaKey && !e.ctrlKey) {
                  e.preventDefault();
                  e.preventBaseUIHandler();
                  return;
                }
                // An open mention accepts Enter before the message is sent.
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey || mentions.matches.length === 0)) {
                  e.preventDefault();
                  triggerSend();
                }
              }}
              onPaste={(event) => {
                const files = Array.from(event.clipboardData.files).filter(file => file.type.startsWith("image/"));
                if (files.length && !readOnly && !running && !sendPending && !uploadUnavailableReason) {
                  event.preventDefault();
                  void imageInput.add(files);
                }
              }}
              onCompositionStart={() => setComposing(true)}
              onCompositionEnd={() => setComposing(false)}
              onScroll={(e) => {
                // A tall draft scrolls inside the textarea; the mirror has to
                // follow or the pills detach from their names.
                if (highlightRef.current) highlightRef.current.scrollTop = e.currentTarget.scrollTop;
              }}
            />
          </div>
          </MentionPopup>
          {parsed.blocked || groupIssue || slashIssue ? (
            <p className="composer-mention-notice" role="status">
              <span className="composer-mention-notice-dot" aria-hidden="true" />
              <span>{parsed.blocked ? t("composer.mention_blocked") : groupIssue ?? slashIssue}</span>
            </p>
          ) : null}
          <ComposerConnectionChips connections={connections} compatibilityWarning={connectionCompatibilityWarning} />
          <div className="composer-footer">
            {/* Who runs this round sits inside the card, beside the send
                control — the agent is the choice the author keeps making for
                the thread's whole life, so it lives where the hand already is
                (the model picker's slot in Claude and Codex). Where the round
                runs is environment, not a per-message choice: it trails the
                card in the context row below. */}
            <div className="composer-targets" data-mention-addressed={addressedLogicalAgentId ? "" : undefined}>
              {(!groupNames || connections.grants.length > 0) && <ComposerAddMenu
                imageInput={imageInput}
                connections={connections}
                disabled={readOnly || sendPending}
                imageDisabled={readOnly || running || sendPending}
                uploadUnavailableReason={uploadUnavailableReason}
                running={running}
              />}
              {references && !readOnly && <Button type="button" variant="ghost" size="icon-xs"
                aria-label={t("composer.reference_task")} title={t("composer.reference_task")}
                onMouseDown={event => event.preventDefault()}
                onClick={() => {
                  const field = textareaRef.current;
                  if (!field) return;
                  const start = field.selectionStart;
                  const prefix = composerText.slice(0, start);
                  const insert = /[\w/#]$/.test(prefix) ? " #" : "#";
                  const next = start + insert.length;
                  setComposerText(prefix + insert + composerText.slice(field.selectionEnd));
                  mentions.onCaretChange(next);
                  field.focus();
                  requestAnimationFrame(() => field.setSelectionRange(next, next));
                }}>#</Button>}
              <AgentSelect
                groupNames={groupNames}
                showGroupCount={!command}
                logicalAgents={logicalAgents}
                activeLogicalAgentId={addressedLogicalAgentId ?? activeLogicalAgentId}
                onLogicalAgentPicked={pickLogicalAgent}
                teams={projectName ? [] : teams}
                activeTeamId={projectName || addressedLogicalAgentId ? null : activeTeamId}
                onTeamPicked={pickTeam}
                teamOptionsEnabled={!projectName}
                room={projectName ? projectRoom : null}
                roomSelected={roomSelected}
                onRoomPicked={pickRoom}
                running={running}
              />
              {!groupNames && (permissionMode || reserveThreadControls) ? (
                <ComposerPermissionMode
                  mode={permissionMode}
                  pending={permissionModePending}
                  onChange={onPermissionModeChange}
                />
              ) : null}
              {!running && !groupNames && effectiveAction ? (
                <Suspense fallback={null}>
                  <ComposerMentionFooterChip
                    kind={effectiveAction.kind}
                    requesterName={requesterName}
                  />
                </Suspense>
              ) : null}
            </div>
            {/* Keep one element mounted across Send and Stop so focus survives.
                Group chat labels both actions beside the recipient list. When a
                docked prompt or immediate Send now owns the primary action, Stop
                steps down to outline so the view keeps one primary plate. */}
            {!workflowControls && (() => {
              const sendActionKind = !running && !groupNames ? (effectiveAction?.kind ?? slashActionKind) : null;
              return (
                <Button variant={running && (Boolean(prompt) || (canQueue && !groupChat)) ? "outline" : "default"}
                  type={running ? "button" : "submit"}
                  data-mention-send={!running && !groupNames && effectiveAction ? effectiveAction.kind : undefined}
                  className={running
                    ? "send-button send-button-cancel h-(--control-h-sm) w-auto px-3"
                    : groupNames || sendActionKind ? "send-button send-button-group h-(--control-h-sm) w-auto px-3"
                    : "send-button h-(--control-h-sm) w-(--control-h-sm) px-0"}
                  disabled={!running && (sendPending || cannotSend)}
                  onClick={running ? onCancelRun : undefined}
                  aria-busy={sendPending || undefined}
                  aria-label={running ? undefined : sendPending ? t("composer.sending") : sendActionKind ? undefined : t("composer.send")}
                  tooltip={running
                    ? t(onQueue ? "queue.stop_hint" : "composer.cancel_run")
                    : parsed.blocked
                      ? t("composer.mention_blocked")
                      : sendShortcutTitle}
                >
                  {groupNames && !running ? t("composer.send") : sendActionKind ? (
                    <>
                      {sendActionKind === "delegate"
                        ? <ActionRoute size={ICON.sm} aria-hidden="true" />
                        : <ActionHandoff size={ICON.sm} aria-hidden="true" />}
                      <span>{t(`delegation.action_${sendActionKind}`)}</span>
                    </>
                  ) : (
                    <span className="send-button-icon" key={running ? "stop" : "send"}>
                      {running ? <ComposerStop size={ICON.sm} /> : <ActionSend size={ICON.md} />}
                    </span>
                  )}
                  {running ? <span className="send-button-label">{t("composer.stop")}</span> : null}
                </Button>
              );
            })()}
            {canQueue || ((workflowControls || groupChat) && running && onQueue && !readOnly) ? (
              <Button variant="outline" type="submit" size="sm" className="composer-queue-button" disabled={sendPending || !canQueue || parsed.blocked}
                tooltip={groupChat ? undefined : t("composer.queue_shortcut", { shortcut: sendShortcutLabel() })}>
                {t(groupChat ? "deliberation.queue" : "composer.queue")}
                {!groupChat && <span aria-hidden="true">↵</span>}
              </Button>
            ) : null}
            {canQueue && !groupChat && !workflowControls && (
              <Button type="button" size="sm" className="composer-send-now"
                disabled={sendPending || parsed.blocked || !onSendNow}
                aria-label={sendNowLabel} aria-busy={sendingNow || undefined} tooltip={t("queue.steer_hint")}
                onClick={() => void triggerSend({ immediate: true })}>
                {sendNowLabel}
              </Button>
            )}
          </div>
        </div>
      </div>
      {/* Context row: the computer the round runs on. A picker while the
          thread is being staged (it gates which agents exist at all), a
          settled readout afterwards — and that readout stands down wherever
          the thread header already states it. */}
      <div className="composer-meta">
        {draftProject ? <ThreadProjectSelect {...draftProject} loading={contextPending} locked={draftProject.locked || sendPending} /> : null}
        {computerSlot}
      </div>
    </form>
  );
}));
