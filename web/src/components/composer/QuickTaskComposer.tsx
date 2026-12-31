"use client";

import "../../styles/features/composer.css";
import "../../styles/features/attachment-preview.css";
import "../../styles/features/quick-task-composer.css";
import "../../styles/features/form-options.css";
import "../../styles/features/task-drawer.css";

import {
  forwardRef,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { TaskAttachment, TaskPermissionMode } from "relay-core";
import { Button } from "@/components/ui/button";
import { ChoiceGroup } from "@/components/ui/choice-group";
import { Field } from "@/components/ui/field";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useSkillMenu } from "./useSkillMenu";
import { Textarea } from "@/components/ui/textarea";
import { useDialogs } from "@/components/ui/DialogProvider";
import { RequiredFilesField } from "../task-board/RequiredFilesField";
import { parseRequiredFiles } from "../../lib/taskDelivery";
import { RelayApiError } from "../../api-client/client";
import { validConnectionGrants } from "../../api-client/connections";
import { createAndStartTask, uploadTaskAttachment } from "../../api-client/tasks";
import { loadMessageBlock, loadQueuedRunCard } from "../../lib/routeChunks";
import { taskComputerState, waitingForCommands } from "../../lib/taskDispatch";
import { TASK_PRIORITIES } from "../../lib/backlog";
import { computerId } from "../../lib/createAgent";
import { isSubmitChord, submitShortcutLabel } from "../../lib/shortcuts";
import { recommendTask, taskStep } from "../../lib/autoTask";
import { TaskPlan } from "./TaskPlan";
import { agentOnComputer, assignmentComputerId, taskAssignmentOptions } from "../../lib/taskAssignment";
import {
  attachmentExtensionLabel,
  createAttachmentQueue,
  formatAttachmentSize,
  MAX_TASK_ATTACHMENTS,
  TASK_ATTACHMENT_ACCEPT,
  validateTaskAttachmentFile,
} from "../../lib/taskAttachments";
import {
  NEW_TASK_ACCEPTANCE_POLICY,
  type AcceptancePolicy,
} from "../../lib/taskBoardForm";
import { taskRef } from "../../lib/taskRef";
import {
  projectWorkflowName,
  projectWorkflowOptions,
  projectWorkflowSelectionIssue,
  standaloneWorkflowOptions,
  standaloneWorkflowSelectionIssue,
  type ProjectWorkflowOption,
} from "../../lib/workflowSelection";
import { useCreateTaskMutation } from "../../hooks/mutations/useTaskMutations";
import { invalidateNodes } from "../../hooks/mutations/invalidation";
import { publishTaskState } from "../../hooks/mutations/taskCache";
import { cacheSession } from "../../hooks/mutations/threadCache";
import { useProjectWorkflowChoices, useStandaloneWorkflowChoices } from "../../hooks/useProjectWorkflows";
import type { OpenTaskRecord } from "../../hooks/useTaskThreadLifecycle";
import type {
  AgentTeam,
  CurrentUser,
  DaemonNodeMonitorRecord,
  ProjectListItem,
  TaskPriority,
  UserAgent,
} from "../../types";
import { AssignmentSelect, type AgentView } from "../assignment/AssignmentField";
import { WorkspaceFileIcon } from "../artifact/ArtifactKindIcon";
import {
  ActionAdd,
  ActionRemove,
  ActionRetry,
  ICON,
  NavAgents,
  NavConnections,
  NavMore,
  NavProjects,
  StreamAttachment,
} from "../icons";
import { RosterTriggerValue } from "../roster/RosterOption";
import { workflowComputerCompatibility, WorkflowComputerCompatibility } from "../workflow/WorkflowComputerCompatibility";
import { connectionRuntimeSupported } from "./ComposerAddMenu";
import { ComposerContextLine } from "./ComposerContext";
import { ThreadProjectSelect, type DraftProjectSelection } from "./ThreadProjectSelect";
import { ThreadRuntimeSelect } from "./ThreadRuntimeSelect";
import {
  DEFAULT_QUICK_TASK_DRAFT,
  quickTaskDraftKey,
  quickTaskMoreCount,
  useQuickTaskDraftStore,
} from "./quickTaskDraft";

export type QuickTaskComposerHandle = {
  focusTitle: () => void;
};

type DraftUpload = {
  key: string;
  file: File;
} & ({ status: "uploading" } | { status: "failed"; error: string });

export type QuickTaskComposerProps = {
  currentUser: CurrentUser;
  projects: readonly ProjectListItem[];
  logicalAgents: UserAgent[];
  teams?: AgentTeam[];
  draftProject?: DraftProjectSelection;
  projectName?: string;
  contextPending?: boolean;
  runtimeNodes: DaemonNodeMonitorRecord[];
  runtimeNodeId: string | null;
  selectedRuntimeNode: DaemonNodeMonitorRecord | null;
  onRuntimeNodeChange: (nodeId: string) => void;
  onSelectThread: (sessionId: string) => void;
  onOpenTaskRecord: OpenTaskRecord;
  /** Incremented by pointer activation on the Task tab so focus jumps to title. */
  focusRequestKey?: number;
};

const DatePicker = lazy(() => import("@/components/ui/date-picker").then((m) => ({ default: m.DatePicker })));
const ConnectionGrantField = lazy(() => import("../connections/ConnectionGrantField").then((m) => ({ default: m.ConnectionGrantField })));
const TaskTagsField = lazy(() => import("../task-board/TaskTagsField").then((m) => ({ default: m.TaskTagsField })));

function createSaveErrorKey(error: unknown): string {
  if (error instanceof RelayApiError) {
    const code = error.code ?? error.message;
    if (code === "task_artifact_paths_invalid") return "task_delivery.scope";
    if (code === "connection_grants_changed") return "connections.changed";
    if (code === "connection_trigger_grant_required") return "connections.trigger_required";
    if (code === "connection_client_update_required") return "composer.connections_client_outdated";
  }
  return "errors.save_task";
}

function preloadThreadRunChunks() {
  void loadMessageBlock().catch(() => undefined);
  void loadQueuedRunCard().catch(() => undefined);
}

export const QuickTaskComposer = forwardRef<QuickTaskComposerHandle, QuickTaskComposerProps>(
  function QuickTaskComposer(
    {
      currentUser,
      projects,
      logicalAgents,
      teams = [],
      draftProject,
      projectName,
      contextPending = false,
      runtimeNodes,
      runtimeNodeId,
      selectedRuntimeNode,
      onRuntimeNodeChange,
      onSelectThread,
      onOpenTaskRecord,
      focusRequestKey = 0,
    },
    ref,
  ) {
    const { t } = useTranslation();
    const { announce } = useDialogs();
    const queryClient = useQueryClient();

    const draftKey = quickTaskDraftKey(currentUser);
    const draft = useQuickTaskDraftStore((state) => state.drafts[draftKey] ?? DEFAULT_QUICK_TASK_DRAFT);
    const patchDraft = useQuickTaskDraftStore((state) => state.patchDraft);
    const resetDraft = useQuickTaskDraftStore((state) => state.resetDraft);
    const clearAssignee = useQuickTaskDraftStore((state) => state.clearAssignee);

    const updateDraft = useCallback(
      (patch: Partial<typeof DEFAULT_QUICK_TASK_DRAFT>) => patchDraft(draftKey, patch),
      [draftKey, patchDraft],
    );

    const titleInputRef = useRef<HTMLInputElement>(null);
    const refocusTitleRef = useRef(false);
    const descriptionRef = useRef<HTMLTextAreaElement>(null);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const mountedRef = useRef(true);
    const nextUploadKeyRef = useRef(0);
    const controllersRef = useRef(new Map<string, AbortController>());
    const attachmentsRef = useRef<TaskAttachment[]>(draft.attachments);
    attachmentsRef.current = draft.attachments;
    const [enqueueUpload] = useState(createAttachmentQueue);

    const [uploads, setUploads] = useState<DraftUpload[]>([]);
    const [attachmentNotice, setAttachmentNotice] = useState<string | null>(null);
    const [showConnectionsPanel, setShowConnectionsPanel] = useState(false);
    const [addMenuOpen, setAddMenuOpen] = useState(false);
    const [moreOpen, setMoreOpen] = useState(false);
    const [assignmentOpen, setAssignmentOpen] = useState(false);
    const [titleError, setTitleError] = useState<string | null>(null);
    const [saveErrorKey, setSaveErrorKey] = useState<string | null>(null);
    const [submittingMode, setSubmittingMode] = useState<"create" | "start" | null>(null);
    const [resetNotice, setResetNotice] = useState(false);

    const titleErrorId = useId();
    const dueLabelId = useId();
    const permissionLabelId = useId();
    const permissionHintId = useId();
    const acceptanceLabelId = useId();
    const formErrorId = useId();
    const shortcutLabel = useMemo(() => submitShortcutLabel(), []);

    const createTaskMutation = useCreateTaskMutation({ onTaskSaveError: setSaveErrorKey });

    useImperativeHandle(ref, () => ({
      focusTitle: () => titleInputRef.current?.focus(),
    }), []);

    useEffect(() => {
      if (focusRequestKey > 0) {
        titleInputRef.current?.focus();
      }
    }, [focusRequestKey]);

    useEffect(() => {
      if (submittingMode === null && refocusTitleRef.current) {
        refocusTitleRef.current = false;
        titleInputRef.current?.focus();
      }
    }, [submittingMode]);

    useEffect(() => {
      mountedRef.current = true;
      const controllers = controllersRef.current;
      return () => {
        mountedRef.current = false;
        for (const controller of controllers.values()) controller.abort();
        controllers.clear();
      };
    }, []);

    // Auto-size description textarea softly within min/max bounds.
    useEffect(() => {
      const el = descriptionRef.current;
      if (!el) return;
      el.style.height = "auto";
      const minHeight = parseFloat(getComputedStyle(el).minHeight) || 44;
      el.style.height = `${Math.min(Math.max(el.scrollHeight, minHeight), 240)}px`;
    }, [draft.description]);

    const effectiveProjectId = draftProject?.projectId ?? null;
    const effectiveProject = useMemo(
      () => (effectiveProjectId ? projects.find((item) => item.id === effectiveProjectId) ?? null : null),
      [effectiveProjectId, projects],
    );
    const effectiveComputerId = effectiveProject
      ? effectiveProject.computerId
      : selectedRuntimeNode
        ? computerId(selectedRuntimeNode)
        : undefined;

    const assigneeUserId = currentUser.userId ?? currentUser.username;
    const { agents: agentOptions } = useMemo(
      () => taskAssignmentOptions({
        project: effectiveProject,
        computerId: effectiveProject ? undefined : effectiveComputerId,
        agents: logicalAgents,
        teams,
        assigneeUserId,
        allowWorkflowSelection: true,
      }),
      [effectiveProject, effectiveComputerId, logicalAgents, teams, assigneeUserId],
    );

    const shouldLoadWorkflows = assignmentOpen || Boolean(draft.assignedWorkflowId);
    const projectWorkflowQuery = useProjectWorkflowChoices(
      effectiveProject?.id,
      Boolean(effectiveProject) && shouldLoadWorkflows,
    );
    const standaloneWorkflowQuery = useStandaloneWorkflowChoices(
      !effectiveProject && shouldLoadWorkflows,
    );
    const activeWorkflowQuery = effectiveProject ? projectWorkflowQuery : standaloneWorkflowQuery;

    const projectWorkflows = useMemo(
      () => effectiveProject
        ? projectWorkflowOptions(
          effectiveProject,
          projectWorkflowQuery.isError ? [] : projectWorkflowQuery.data?.workflows,
        )
        : [],
      [effectiveProject, projectWorkflowQuery.isError, projectWorkflowQuery.data?.workflows],
    );
    const standaloneWorkflows = useMemo(
      () => !effectiveProject
        ? standaloneWorkflowOptions(
          standaloneWorkflowQuery.isError ? [] : standaloneWorkflowQuery.data?.workflows,
          effectiveComputerId,
          logicalAgents,
        )
        : [],
      [effectiveProject, standaloneWorkflowQuery.isError, standaloneWorkflowQuery.data?.workflows, effectiveComputerId, logicalAgents],
    );
    const workflowChoices: ProjectWorkflowOption[] = effectiveProject ? projectWorkflows : standaloneWorkflows;

    const selectedAgent = useMemo(
      () => agentOptions.find((agent) => agent.id === draft.assignedAgentId),
      [agentOptions, draft.assignedAgentId],
    );
    const selectedWorkflow = useMemo(
      () => activeWorkflowQuery.data?.workflows.find((workflow) => workflow.id === draft.assignedWorkflowId),
      [activeWorkflowQuery.data?.workflows, draft.assignedWorkflowId],
    );
    const scopeKey = `${effectiveProjectId ?? ""}|${effectiveComputerId ?? ""}`;
    const [editor, setEditor] = useState<typeof draft.temporaryPlan>();
    const editing = editor?.scope === scopeKey ? editor.steps : undefined;
    const custom = draft.temporaryPlan;
    const auto = !draft.deferAssignment && !draft.assignedAgentId && !draft.assignedWorkflowId && !custom;
    const candidates = useMemo(() => {
      if (!effectiveComputerId || contextPending || (effectiveProjectId && !effectiveProject)) return [];
      const roles = new Map(effectiveProject?.members.map(member => [member.agentId, member.role]));
      return agentOptions.filter(agent => agentOnComputer(agent, effectiveComputerId)
        && agent.supervisorUserId === assigneeUserId)
        .map(agent => ({ ...agent, defaultRole: roles.get(agent.id) ?? agent.defaultRole }));
    }, [effectiveComputerId, contextPending, effectiveProjectId, effectiveProject, agentOptions, assigneeUserId]);
    const recommendation = useMemo(() => auto && draft.title.trim()
      ? recommendTask(draft.title + " " + draft.description, candidates)
      : undefined, [auto, draft.title, draft.description, candidates]);
    const plan = useMemo(() => custom?.steps ?? (recommendation?.agents ?? [])
      .map((agent, i) => taskStep(agent, t(i ? "auto_task.review" : "auto_task.work"), i)),
    [custom, recommendation, t]);
    const temporarySteps = (custom || plan.length > 1) ? plan : undefined;
    const directAgentId = draft.assignedAgentId || (!temporarySteps && plan[0]?.agentId) || null;
    const planBlocked = Boolean(editing || (custom && (custom.scope !== scopeKey ||
      custom.steps.some(step => !candidates.some(agent => agent.id === step.agentId)))));
    const skills = useSkillMenu(draft.description, description => updateDraft({ description }), descriptionRef,
      selectedWorkflow?.stepAgentIds ?? temporarySteps?.map(step => step.agentId) ?? [directAgentId], effectiveProject?.id, true);
    const selectedWorkflowOption = useMemo(
      () => workflowChoices.find((workflow) => workflow.id === draft.assignedWorkflowId),
      [workflowChoices, draft.assignedWorkflowId],
    );

    // Clear assignee automatically when switching project or computer makes it invalid.
    // For workflows whose choice list loads asynchronously, remember the pending scope
    // and validate once the new scope's query settles so stale selections are never dropped silently.
    const prevScopeRef = useRef(scopeKey);
    const pendingWorkflowValidationScopeRef = useRef<string | null>(null);
    const workflowQuerySettling = activeWorkflowQuery.isPending
      || (activeWorkflowQuery.isFetching && activeWorkflowQuery.isPlaceholderData);
    const selectedWorkflowLoading = Boolean(draft.assignedWorkflowId && workflowQuerySettling);
    const selectedWorkflowLoadFailed = Boolean(draft.assignedWorkflowId && activeWorkflowQuery.isError);
    const workflowValidationBlocked = selectedWorkflowLoading || selectedWorkflowLoadFailed || planBlocked;

    useEffect(() => {
      if (prevScopeRef.current !== scopeKey) {
        prevScopeRef.current = scopeKey;
        setEditor(undefined);
        if (draft.assignedAgentId) {
          pendingWorkflowValidationScopeRef.current = null;
          const stillValid = agentOptions.some((agent) => agent.id === draft.assignedAgentId);
          if (!stillValid) {
            clearAssignee(draftKey);
            setResetNotice(true);
          }
          return;
        }
        if (draft.assignedWorkflowId) {
          pendingWorkflowValidationScopeRef.current = scopeKey;
        } else {
          pendingWorkflowValidationScopeRef.current = null;
        }
      }

      if (pendingWorkflowValidationScopeRef.current === scopeKey && draft.assignedWorkflowId) {
        if (workflowQuerySettling || activeWorkflowQuery.isError) return;
        pendingWorkflowValidationScopeRef.current = null;
        const stillValid = workflowChoices.some((workflow) => workflow.id === draft.assignedWorkflowId);
        if (!stillValid) {
          clearAssignee(draftKey);
          setResetNotice(true);
        }
      }
    }, [
      scopeKey,
      draft.assignedAgentId,
      draft.assignedWorkflowId,
      agentOptions,
      workflowChoices,
      workflowQuerySettling,
      activeWorkflowQuery.isError,
      clearAssignee,
      draftKey,
    ]);

    const workflowIssue = useMemo(() => {
      if (!draft.assignedWorkflowId || workflowQuerySettling || activeWorkflowQuery.isError) return null;
      return effectiveProject
        ? projectWorkflowSelectionIssue(draft.assignedWorkflowId, projectWorkflows)
        : standaloneWorkflowSelectionIssue(draft.assignedWorkflowId, standaloneWorkflows);
    }, [draft.assignedWorkflowId, workflowQuerySettling, activeWorkflowQuery.isError, effectiveProject, projectWorkflows, standaloneWorkflows]);

    const workflowNeedsComputerCheck = Boolean(
      selectedWorkflow?.requiresParallelComputer || selectedWorkflow?.requiresVerificationComputer,
    );
    const workflowTargetIdentity = effectiveProject?.computerId ?? effectiveComputerId;
    const workflowIncompatible = useMemo(() => {
      if (!workflowNeedsComputerCheck || !workflowTargetIdentity) return false;
      return !workflowComputerCompatibility(runtimeNodes, workflowTargetIdentity, {
        parallel: selectedWorkflow?.requiresParallelComputer,
        verification: selectedWorkflow?.requiresVerificationComputer,
      }).compatible;
    }, [
      workflowNeedsComputerCheck,
      workflowTargetIdentity,
      runtimeNodes,
      selectedWorkflow?.requiresParallelComputer,
      selectedWorkflow?.requiresVerificationComputer,
    ]);

    // Check connection grant compatibility with the target computer & assignee runtimes.
    const connectionCompatibilityWarning = useMemo(() => {
      const grants = draft.connectionGrants ?? [];
      if (!grants.length) return null;
      const targetNode = effectiveProject
        ? runtimeNodes.find((node) => !node.retiredAt && computerId(node) === effectiveProject.computerId)
        : selectedRuntimeNode;
      const participantAgents = selectedAgent
        ? [selectedAgent]
        : selectedWorkflow
          ? logicalAgents.filter((agent) => selectedWorkflow.stepAgentIds?.includes(agent.id))
          : candidates.filter(agent => plan.some(step => step.agentId === agent.id));
      const runtimes = participantAgents.map((agent) => agent.executorKind);
      const needsAdapter = runtimes.some((runtime) => !["claude", "codex"].includes(runtime));
      if (targetNode && (!targetNode.capabilities?.includes("service-connections")
        || (needsAdapter && !targetNode.capabilities.includes("connection-adapters")))) {
        return t("composer.connections_client_outdated");
      }
      if (runtimes.some((runtime) => !connectionRuntimeSupported(runtime))) {
        return t("composer.connections_runtime_unsupported");
      }
      return null;
    }, [draft.connectionGrants, effectiveProject, runtimeNodes, selectedRuntimeNode, selectedAgent, selectedWorkflow, logicalAgents, t, candidates, plan]);

    const uploadingCount = uploads.filter((item) => item.status === "uploading").length;
    const attachmentsUploading = uploadingCount > 0;
    const activeAttachmentCount = draft.attachments.length + uploadingCount;
    const attachmentsAtLimit = activeAttachmentCount >= MAX_TASK_ATTACHMENTS;
    const busy = submittingMode !== null;
    const moreChangedCount = quickTaskMoreCount(draft) + Number(draft.priority !== "normal");

    const hasValidAgent = Boolean(draft.assignedAgentId && selectedAgent);
    const hasValidWorkflow = Boolean(
      draft.assignedWorkflowId
      && !workflowValidationBlocked
      && !workflowIssue
      && !workflowIncompatible,
    );
    const hasAssignee = hasValidAgent || hasValidWorkflow || plan.length > 0;
    const derivedComputerId = useMemo(() => {
      if (effectiveProject) return undefined;
      if (effectiveComputerId) return effectiveComputerId;
      if (!hasAssignee) return undefined;
      return assignmentComputerId(
        {
          assignedAgentId: draft.assignedAgentId || undefined,
          assignedWorkflowId: draft.assignedWorkflowId || undefined,
        },
        logicalAgents,
        teams,
        standaloneWorkflowQuery.data?.workflows ?? [],
      );
    }, [
      effectiveProject,
      effectiveComputerId,
      hasAssignee,
      draft.assignedAgentId,
      draft.assignedWorkflowId,
      logicalAgents,
      teams,
      standaloneWorkflowQuery.data?.workflows,
    ]);
    const queueOnStart = taskComputerState(runtimeNodes, effectiveProject?.computerId ?? derivedComputerId) === "paused";
    const hasCompleteScope = Boolean(effectiveProject || derivedComputerId);
    const delivery = parseRequiredFiles(draft.requiredFiles);
    const canSubmit = !busy && !delivery.error
      && !contextPending
      && !attachmentsUploading
      && !workflowValidationBlocked
      && !workflowIssue
      && !workflowIncompatible
      && !connectionCompatibilityWarning
      && validConnectionGrants(draft.connectionGrants);
    const showCreateAndStart = (hasAssignee && hasCompleteScope) || submittingMode === "start";
    const canCreateAndStart = hasAssignee && hasCompleteScope && canSubmit;

    const assignedAgentView: AgentView | undefined = draft.assignedAgentId
      ? selectedAgent ?? (draft.assignedAgent ? {
        displayName: t("backlog.assignment_unavailable_agent"),
        executorKind: draft.assignedAgent,
        enabled: false,
        availability: "offline",
      } : undefined)
      : undefined;

    const assignmentValue = draft.assignedWorkflowId
      ? `workflow:${draft.assignedWorkflowId}`
      : draft.assignedAgentId
        ? `agent:${draft.assignedAgentId}`
        : auto ? "__auto__" : custom ? "__custom__" : "__none__";

    const runUpload = useCallback(async (key: string, file: File) => {
      const controller = new AbortController();
      controllersRef.current.set(key, controller);
      try {
        const uploaded = await enqueueUpload(controller.signal, () => uploadTaskAttachment(file, controller.signal));
        if (!mountedRef.current || controller.signal.aborted) return;
        controllersRef.current.delete(key);
        setUploads((prev) => prev.filter((item) => item.key !== key));
        const next = [...attachmentsRef.current.filter((item) => item.id !== uploaded.id), uploaded];
        attachmentsRef.current = next;
        updateDraft({ attachments: next });
      } catch (cause) {
        controllersRef.current.delete(key);
        if (!mountedRef.current || controller.signal.aborted) return;
        const message = cause instanceof RelayApiError
          ? cause.message
          : t("backlog.attachment_upload_failed");
        setUploads((prev) => prev.map((item) => (item.key === key ? { ...item, status: "failed", error: message } : item)));
      }
    }, [enqueueUpload, t, updateDraft]);

    const handleSelectFiles = (files: File[]) => {
      if (busy || !files.length) return;
      setAttachmentNotice(null);
      const remaining = MAX_TASK_ATTACHMENTS - activeAttachmentCount;
      if (remaining <= 0) {
        setAttachmentNotice(t("backlog.attachment_limit_reached", { max: MAX_TASK_ATTACHMENTS }));
        return;
      }
      const valid: File[] = [];
      let firstError: string | null = null;
      for (const file of files) {
        const issue = validateTaskAttachmentFile(file);
        if (issue) {
          if (!firstError) {
            firstError = issue === "too_large"
              ? t("backlog.attachment_too_large", { filename: file.name })
              : issue === "empty"
                ? t("backlog.attachment_empty", { filename: file.name })
                : t("backlog.attachment_unsupported", { filename: file.name });
          }
          continue;
        }
        valid.push(file);
      }
      if (valid.length > remaining) {
        firstError = t("backlog.attachment_limit_exceeded", { max: MAX_TASK_ATTACHMENTS });
      }
      if (firstError) setAttachmentNotice(firstError);
      const accepted = valid.slice(0, remaining);
      if (!accepted.length) return;
      const created: DraftUpload[] = accepted.map((file) => ({
        key: `qt-upload-${++nextUploadKeyRef.current}`,
        file,
        status: "uploading",
      }));
      setUploads((prev) => [...prev, ...created]);
      for (const item of created) void runUpload(item.key, item.file);
    };

    const retryUpload = (key: string) => {
      const target = uploads.find((item) => item.key === key && item.status === "failed");
      if (!target || busy) return;
      setAttachmentNotice(null);
      if (activeAttachmentCount >= MAX_TASK_ATTACHMENTS) {
        setAttachmentNotice(t("backlog.attachment_limit_reached", { max: MAX_TASK_ATTACHMENTS }));
        return;
      }
      setUploads((prev) => prev.map((item) => (
        item.key === key ? { key: item.key, file: item.file, status: "uploading" } : item
      )));
      void runUpload(target.key, target.file);
    };

    const removeUpload = (key: string) => {
      const controller = controllersRef.current.get(key);
      if (controller) {
        controller.abort();
        controllersRef.current.delete(key);
      }
      setUploads((prev) => prev.filter((item) => item.key !== key));
    };

    const removeAttachment = (attachmentId: string) => {
      if (busy) return;
      const next = draft.attachments.filter((item) => item.id !== attachmentId);
      attachmentsRef.current = next;
      updateDraft({ attachments: next });
    };

    const clearAllLocalFormState = useCallback(() => {
      pendingWorkflowValidationScopeRef.current = null;
      for (const controller of controllersRef.current.values()) controller.abort();
      controllersRef.current.clear();
      setUploads([]);
      setAttachmentNotice(null);
      setShowConnectionsPanel(false);
      setResetNotice(false);
      setTitleError(null);
      setSaveErrorKey(null);
      setEditor(undefined);
      resetDraft(draftKey);
    }, [draftKey, resetDraft]);

    const clearSelectedWorkflow = () => {
      pendingWorkflowValidationScopeRef.current = null;
      setResetNotice(false);
      updateDraft({ assignedWorkflowId: "", deferAssignment: true });
    };

    const submitTask = async (mode: "create" | "start") => {
      if (busy || contextPending || workflowValidationBlocked || delivery.error) return;
      if (!draft.title.trim()) {
        setTitleError(t("quick_task.title_required"));
        titleInputRef.current?.focus();
        return;
      }
      if (attachmentsUploading) {
        setAttachmentNotice(t("quick_task.attachments_uploading_hint"));
        return;
      }
      if (workflowIssue || workflowIncompatible || connectionCompatibilityWarning || !validConnectionGrants(draft.connectionGrants)) {
        return;
      }
      if (mode === "start" && !canCreateAndStart) return;

      setTitleError(null);
      setSaveErrorKey(null);
      setResetNotice(false);
      setSubmittingMode(mode);

      const targetComputerId = effectiveProject ? undefined : derivedComputerId;
      const intake = !effectiveProject && !targetComputerId;

      const payload: import("../../types").CreateTaskInput = {
        title: draft.title.trim(),
        ...(draft.description ? { description: draft.description } : {}),
        priority: draft.priority,
        tags: draft.tags,
        acceptancePolicy: delivery.paths.length ? "human" : draft.acceptancePolicy ?? NEW_TASK_ACCEPTANCE_POLICY,
        ...(delivery.paths.length ? { requiredArtifactPaths: delivery.paths } : {}),
        permissionMode: draft.permissionMode ?? "yolo",
        dueDate: draft.dueDate,
        ...(draft.attachments.length ? { attachmentIds: draft.attachments.map((item) => item.id) } : {}),
        ...(draft.connectionGrants !== undefined ? { connectionGrants: draft.connectionGrants } : {}),
        ...(effectiveProject ? { projectId: effectiveProject.id } : {}),
        ...(targetComputerId ? { computerId: targetComputerId } : {}),
        ...(hasAssignee ? {
          ...(temporarySteps ? { temporaryWorkflowSteps: temporarySteps } : {}),
          assignedAgentId: directAgentId,
          assignedTeamId: null,
          assignedWorkflowId: draft.assignedWorkflowId || null,
        } : intake ? {} : {
          assignedAgentId: null,
          assignedTeamId: null,
          assignedWorkflowId: null,
        }),
      };

      if (mode === "create") {
        let created;
        try {
          created = await createTaskMutation.mutateAsync(payload);
        } catch {
          // Error key is recorded by useCreateTaskMutation -> onTaskSaveError.
          if (mountedRef.current) setSubmittingMode(null);
          return;
        }
        const ref = taskRef(created);
        clearAllLocalFormState();
        if (mountedRef.current) {
          refocusTitleRef.current = true;
          setSubmittingMode(null);
        }
        announce({
          message: t("quick_task.created_toast", { ref }),
          tone: "success",
          action: {
            label: t("quick_task.view_task"),
            onClick: () => onOpenTaskRecord({ taskId: created.id }),
          },
        });
        return;
      }

      preloadThreadRunChunks();
      let result;
      try {
        result = await createAndStartTask(payload);
      } catch (error) {
        if (mountedRef.current) {
          setSaveErrorKey(createSaveErrorKey(error));
          setSubmittingMode(null);
        }
        return;
      }

      const ref = taskRef(result.task);
      clearAllLocalFormState();

      if (result.session) cacheSession(queryClient, result.session);
      if (payload.connectionGrants) void queryClient.invalidateQueries({ queryKey: ["connections"] });
      void publishTaskState(queryClient, result.task, result.task.id).catch(() => undefined);
      void invalidateNodes(queryClient);

      if (result.dispatch.state === "rejected") {
        const reason = result.dispatch.message ?? t("backlog.toast_start_rejected");
        announce({
          message: t("quick_task.created_start_failed_toast", { ref, reason }),
          tone: "warn",
          action: {
            label: t("quick_task.view_task"),
            onClick: () => onOpenTaskRecord({ taskId: result.task.id }),
          },
        });
        if (mountedRef.current) setSubmittingMode(null);
        return;
      }

      announce({
        message: waitingForCommands(result.dispatch) ? t("recovery.command_wait.body")
          : result.dispatch.code === "task_wip_limit"
          ? t("backlog.wip_wait")
          : (result.dispatch.message ?? t("backlog.toast_started")),
        tone: result.dispatch.state === "started" ? "success" : "info",
      });

      if (result.session?.id) {
        onSelectThread(result.session.id);
      } else {
        onOpenTaskRecord({ taskId: result.task.id });
      }
      if (mountedRef.current) setSubmittingMode(null);
    };

    const handleFormSubmit = (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      void submitTask("create");
    };

    const handleFormKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
      if (busy || contextPending || workflowValidationBlocked || moreOpen || addMenuOpen || assignmentOpen) return;
      const { key, metaKey, ctrlKey, altKey } = event;
      if (isSubmitChord({ key, metaKey, ctrlKey, altKey, isComposing: event.nativeEvent.isComposing })) {
        event.preventDefault();
        void submitTask("create");
      }
    };

    const handleTitleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      if (event.key === "Enter" && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
        event.preventDefault();
        descriptionRef.current?.focus();
      }
    };

    const hasAttachmentsOrDrafts = draft.attachments.length > 0 || uploads.length > 0 || Boolean(attachmentNotice);
    const shouldRenderConnections = showConnectionsPanel || (draft.connectionGrants?.length ?? 0) > 0;
    const priorityLabelId = useId();
    const assignmentTriggerLabel = draft.assignedWorkflowId
      ? projectWorkflowName(draft.assignedWorkflowId, t, selectedWorkflowOption?.name) ?? t("workflow.assigned_workflow")
      : assignedAgentView
        ? null
        : t(auto ? "auto_task.auto" : custom ? "auto_task.custom" : "quick_task.assign_placeholder");

    const assignmentPicker = (
      <AssignmentSelect
        value={assignmentValue}
        agents={agentOptions}
        teams={[]}
        hideAgents={false}
        hideTeams={true}
        selectedAgent={assignedAgentView}
        workflows={workflowChoices}
        workflowMessage={activeWorkflowQuery.isError
          ? t("workflow.load_failed")
          : workflowQuerySettling
            ? t("workflow.loading")
            : undefined}
        workflowAction={!effectiveProject ? { label: t("workflows.create_action"), href: "/workflows?dialog=create" } : undefined}
        onOpenChange={setAssignmentOpen}
        onAuto={() => {
          setEditor(undefined);
          setResetNotice(false);
          updateDraft({ assignedAgentId: "", assignedAgent: "", assignedWorkflowId: "", deferAssignment: false, temporaryPlan: undefined });
        }}
        inline={{
          label: t("backlog.assignment_label"),
          content: editing ? <span>{t("auto_task.switch")}</span> : (
            <span className="quick-task-assign-trigger">
              {assignedAgentView ? (
                <RosterTriggerValue agent={assignedAgentView} />
              ) : (
                <>
                  <NavAgents size={ICON.sm} aria-hidden="true" />
                  <span className="quick-task-assign-label truncate">{assignmentTriggerLabel}</span>
                </>
              )}
            </span>
          ),
        }}
        onSelect={(selection) => {
          setEditor(undefined);
          updateDraft({ temporaryPlan: undefined, deferAssignment: true });
          pendingWorkflowValidationScopeRef.current = null;
          setResetNotice(false);
          if (selection.kind === "none") {
            updateDraft({ assignedAgentId: "", assignedAgent: "", assignedWorkflowId: "" });
            return;
          }
          if (selection.kind === "workflow") {
            updateDraft({ assignedWorkflowId: selection.id, assignedAgentId: "", assignedAgent: "" });
            return;
          }
          if (selection.kind === "agent") {
            const agent = logicalAgents.find((item) => item.id === selection.id);
            if (!agent) return;
            updateDraft({
              assignedAgentId: agent.id,
              assignedAgent: agent.executorKind,
              assignedWorkflowId: "",
            });
          }
        }}
      />
    );

    const createLabel = t(showCreateAndStart ? "auto_task.create_only" : "quick_task.create");
    const computerSlot = draftProject?.projectId ? null : contextPending ? (
      <span className="composer-context" aria-hidden="true" />
    ) : projectName ? (
      <ComposerContextLine
        label={t("thread.runs_in")}
        mark={<NavProjects size={ICON.sm} aria-hidden="true" />}
        name={projectName}
        title={t("project.shared_workspace")}
        srDetail={t("project.shared_workspace")}
      />
    ) : (
      <ThreadRuntimeSelect
        nodes={runtimeNodes}
        value={runtimeNodeId}
        selectedNode={selectedRuntimeNode}
        onValueChange={onRuntimeNodeChange}
      />
    );

    return (
      <form
        className="composer quick-task-composer"
        onSubmit={handleFormSubmit}
        onKeyDown={handleFormKeyDown}
        noValidate
      >
        <div className="composer-input-wrap quick-task-input-wrap" data-busy={busy || undefined}>
          {submittingMode === "start" ? <div className="quick-task-progress" aria-hidden="true" /> : null}
          <div className="composer-input quick-task-input">
            <input
              ref={titleInputRef}
              type="text"
              name="quick-task-title"
              className="quick-task-title"
              aria-label={t("quick_task.title_label")}
              aria-required="true"
              aria-invalid={Boolean(titleError) || undefined}
              aria-describedby={titleError ? titleErrorId : undefined}
              autoComplete="off"
              disabled={busy}
              placeholder={t("quick_task.title_placeholder")}
              value={draft.title}
              onChange={(event) => {
                updateDraft({ title: event.target.value });
                if (titleError && event.target.value.trim()) setTitleError(null);
                if (saveErrorKey) setSaveErrorKey(null);
              }}
              onKeyDown={handleTitleKeyDown}
            />
            {titleError ? (
              <p id={titleErrorId} className="quick-task-notice quick-task-notice--error" role="alert">
                {titleError}
              </p>
            ) : null}

            <hr className="quick-task-divider" aria-hidden="true" />

            <Textarea
              ref={descriptionRef}
              {...skills.aria}
              onSelect={event => skills.setCaret(event.currentTarget.selectionStart)}
              onBlur={() => skills.setCaret(null)}
              onKeyDown={skills.handleTaskKey}
              name="quick-task-description"
              className="quick-task-description"
              rows={2}
              aria-label={t("quick_task.description_label")}
              autoComplete="off"
              disabled={busy}
              placeholder={t("quick_task.description_placeholder")}
              value={draft.description}
              onChange={(event) => {
                skills.setCaret(event.target.selectionStart);
                updateDraft({ description: event.target.value });
                if (saveErrorKey) setSaveErrorKey(null);
              }}
            />

            {skills.menu}
            {custom && custom.scope !== scopeKey ? (
              <div className="quick-task-notice">{t("auto_task.scope")}
                <Button type="button" variant="ghost" size="xs" onClick={() => updateDraft({ temporaryPlan: undefined, deferAssignment: false })}>
                  {t("auto_task.auto")}
                </Button>
              </div>
            ) : editing || plan.length ? (
              <TaskPlan steps={editing ?? plan} agents={candidates} custom={Boolean(custom)}
                assignment={assignmentPicker} summary={plan}
                disabled={busy} editing={Boolean(editing)}
                onEdit={steps => setEditor(steps ? { scope: scopeKey, steps } : undefined)}
                onApply={steps => {
                  updateDraft({ temporaryPlan: { scope: scopeKey, steps } });
                  setEditor(undefined);
                }} />
            ) : auto && draft.title.trim() && !contextPending ? (
              <p className="quick-task-notice">{t("auto_task.unavailable")}</p>
            ) : null}
            {!editing && !plan.length && (
              <div className="quick-task-picker">{assignmentPicker}</div>
            )}
            {recommendation?.missingReviewer && (
              <p className="quick-task-notice" role="status">{t("auto_task.missing_reviewer")}</p>
            )}
            {hasAttachmentsOrDrafts ? (
              <div className="quick-task-chips">
                {draft.attachments.length > 0 || uploads.length > 0 ? (
                  <ul className="quick-task-attachment-list" aria-label={t("backlog.attachments")}>
                    {draft.attachments.map((attachment) => (
                      <li key={attachment.id} className="quick-task-chip">
                        <span className="inline-flex shrink-0 text-(--ink-3)" aria-hidden="true">
                          <WorkspaceFileIcon name={attachment.filename} contentType={attachment.mediaType} size={ICON.xs} />
                        </span>
                        <span className="quick-task-chip-name truncate" title={attachment.filename}>
                          {attachment.filename}
                        </span>
                        <span className="quick-task-chip-meta">
                          {attachmentExtensionLabel(attachment.filename, attachment.mediaType)} · {formatAttachmentSize(attachment.bytes)}
                        </span>
                        <button
                          type="button"
                          className="quick-task-chip-remove"
                          disabled={busy}
                          aria-label={t("backlog.attachment_remove_named", { filename: attachment.filename })}
                          onClick={() => removeAttachment(attachment.id)}
                        >
                          <ActionRemove size={ICON.xs} aria-hidden="true" />
                        </button>
                      </li>
                    ))}
                    {uploads.map((item) => (
                      <li
                        key={item.key}
                        className="quick-task-chip"
                        data-status={item.status}
                      >
                        <span className="inline-flex shrink-0 text-(--ink-3)" aria-hidden="true">
                          <WorkspaceFileIcon name={item.file.name} contentType={item.file.type} size={ICON.xs} />
                        </span>
                        <span className="quick-task-chip-name truncate" title={item.file.name}>
                          {item.file.name}
                        </span>
                        {item.status === "uploading" ? (
                          <span className="quick-task-chip-meta" role="status">
                            {t("quick_task.attachments_uploading")}
                          </span>
                        ) : (
                          <span className="quick-task-chip-error" role="alert">
                            {item.error}
                          </span>
                        )}
                        {item.status === "failed" ? (
                          <button
                            type="button"
                            className="quick-task-chip-action"
                            disabled={busy}
                            aria-label={t("backlog.attachment_retry_named", { filename: item.file.name })}
                            onClick={() => retryUpload(item.key)}
                          >
                            <ActionRetry size={ICON.xs} aria-hidden="true" />
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="quick-task-chip-remove"
                          disabled={busy}
                          aria-label={t("backlog.attachment_remove_named", { filename: item.file.name })}
                          onClick={() => removeUpload(item.key)}
                        >
                          <ActionRemove size={ICON.xs} aria-hidden="true" />
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {attachmentNotice ? (
                  <p className="quick-task-notice quick-task-notice--warn" role="alert">{attachmentNotice}</p>
                ) : null}
              </div>
            ) : null}

            {shouldRenderConnections ? (
              <div className="quick-task-connections">
                <Suspense fallback={null}>
                  <ConnectionGrantField
                    targetType="task"
                    value={draft.connectionGrants}
                    disabled={busy}
                    onChange={(connectionGrants, baseline) =>
                      updateDraft({ connectionGrants, expectedGrantIds: draft.expectedGrantIds ?? baseline })
                    }
                  />
                </Suspense>
              </div>
            ) : null}

            {resetNotice ? (
              <p className="quick-task-notice quick-task-notice--status" role="status">
                {t("quick_task.assignee_reset")}
              </p>
            ) : null}

            {selectedWorkflowLoading ? (
              <p className="quick-task-notice quick-task-notice--status" role="status">
                {t("quick_task.workflow_validating")}
              </p>
            ) : null}

            {selectedWorkflowLoadFailed ? (
              <div className="quick-task-notice quick-task-notice--error" role="alert">
                <span>{t("workflow.load_failed")}</span>
                <Button type="button" variant="ghost" size="xs" onClick={() => void activeWorkflowQuery.refetch()}>
                  {t("workspace.retry")}
                </Button>
                <Button type="button" variant="ghost" size="xs" onClick={clearSelectedWorkflow}>
                  {t("quick_task.clear_workflow")}
                </Button>
              </div>
            ) : null}

            {workflowIssue ? (
              <p className="quick-task-notice quick-task-notice--error" role="alert">
                {t(`workflow.${workflowIssue}`)}
              </p>
            ) : null}

            {workflowNeedsComputerCheck ? (
              <div className="quick-task-compat">
                <WorkflowComputerCompatibility
                  identity={workflowTargetIdentity}
                  parallel={selectedWorkflow?.requiresParallelComputer}
                  verification={selectedWorkflow?.requiresVerificationComputer}
                  role={workflowIncompatible ? "alert" : "status"}
                />
              </div>
            ) : null}

            {connectionCompatibilityWarning ? (
              <p className="quick-task-notice quick-task-notice--warn" role="alert">
                {connectionCompatibilityWarning}
              </p>
            ) : null}

            {submittingMode === "start" ? (
              <p className="quick-task-starting-status" role="status">
                <span className="quick-task-starting-dot" aria-hidden="true" />
                <span>{t(queueOnStart ? "quick_task.queueing_status" : "quick_task.starting_status")}</span>
              </p>
            ) : null}

            {!moreOpen && delivery.error && <p role="alert" className="quick-task-notice quick-task-notice--error">
              {t(delivery.error, { line: delivery.line })}
            </p>}
            {saveErrorKey ? (
              <p id={formErrorId} className="quick-task-notice quick-task-notice--error" role="alert">
                {t(saveErrorKey)}
              </p>
            ) : null}

            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept={TASK_ATTACHMENT_ACCEPT}
              hidden
              disabled={busy || attachmentsAtLimit}
              onChange={(event) => {
                const selected = Array.from(event.target.files ?? []);
                event.target.value = "";
                handleSelectFiles(selected);
              }}
            />

            <div className="composer-footer quick-task-footer">
              <div className="composer-targets quick-task-targets">
                <Popover open={addMenuOpen} onOpenChange={setAddMenuOpen}>
                  <PopoverTrigger
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="quick-task-add-trigger size-(--control-h-xs) rounded-full"
                        disabled={busy}
                        aria-label={t("quick_task.add_trigger")}
                        title={addMenuOpen ? undefined : t("quick_task.add_trigger")}
                        data-active={shouldRenderConnections || hasAttachmentsOrDrafts ? "" : undefined}
                      >
                        <ActionAdd size={ICON.md} aria-hidden="true" />
                      </Button>
                    }
                  />
                  <PopoverContent
                    className="quick-task-popover"
                    side="top"
                    align="start"
                    sideOffset={10}
                    aria-label={t("quick_task.add_trigger")}
                  >
                    <button
                      type="button"
                      className="quick-task-menu-item"
                      disabled={busy || attachmentsAtLimit}
                      onClick={() => {
                        setAddMenuOpen(false);
                        fileInputRef.current?.click();
                      }}
                    >
                      <StreamAttachment size={ICON.sm} aria-hidden="true" />
                      <span>{t("quick_task.add_attachment")}</span>
                    </button>
                    <button
                      type="button"
                      className="quick-task-menu-item"
                      disabled={busy}
                      onClick={() => {
                        setAddMenuOpen(false);
                        setShowConnectionsPanel(true);
                      }}
                    >
                      <NavConnections size={ICON.sm} aria-hidden="true" />
                      <span>{t("quick_task.add_connection")}</span>
                    </button>
                  </PopoverContent>
                </Popover>

                <Popover open={moreOpen} onOpenChange={setMoreOpen}>
                  <PopoverTrigger
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="quick-task-tool-btn"
                        disabled={busy}
                        aria-label={moreChangedCount > 0
                          ? t("quick_task.more_active", { count: moreChangedCount })
                          : t("quick_task.more_label")}
                        data-active={moreChangedCount > 0 ? "" : undefined}
                      >
                        <NavMore size={ICON.sm} aria-hidden="true" />
                        {moreChangedCount > 0 ? (
                          <span className="quick-task-more-dot" aria-hidden="true" />
                        ) : null}
                      </Button>
                    }
                  />
                  <PopoverContent
                    className="quick-task-more-popover"
                    side="top"
                    align="start"
                    sideOffset={10}
                    aria-label={t("quick_task.more_label")}
                  >
                    <div className="flex flex-col gap-(--sp-4) min-w-0">
                      <Field label={t("quick_task.priority_label")} labelId={priorityLabelId} wrapper="div">
                        <ChoiceGroup<TaskPriority>
                          aria-labelledby={priorityLabelId}
                          name="quick-task-priority"
                          value={draft.priority}
                          disabled={busy}
                          options={TASK_PRIORITIES.map(value => ({ value, label: t(`backlog.priorities.${value}`) }))}
                          onValueChange={priority => updateDraft({ priority })}
                        />
                      </Field>
                      <Field label={t("backlog.due")} wrapper="div" labelId={dueLabelId}>
                        <Suspense fallback={null}>
                          <DatePicker
                            labelId={dueLabelId}
                            name="quick-task-due-date"
                            value={draft.dueDate}
                            onValueChange={(dueDate) => updateDraft({ dueDate })}
                          />
                        </Suspense>
                      </Field>

                      <Field
                        label={t("backlog.permission_mode")}
                        labelId={permissionLabelId}
                        hint={<span id={permissionHintId}>{t("backlog.permission_mode_hint")}</span>}
                        wrapper="div"
                      >
                        <ChoiceGroup<TaskPermissionMode>
                          name="quick-task-permission"
                          aria-labelledby={permissionLabelId}
                          aria-describedby={permissionHintId}
                          value={draft.permissionMode}
                          disabled={busy}
                          onValueChange={(permissionMode) => updateDraft({ permissionMode })}
                          options={[
                            { value: "yolo", label: t("backlog.permission_yolo") },
                            { value: "ask", label: t("backlog.permission_ask") },
                          ]}
                        />
                      </Field>

                      <Field label={t("backlog.acceptance_policy")} labelId={acceptanceLabelId} wrapper="div">
                        <ChoiceGroup<AcceptancePolicy>
                          name="quick-task-acceptance"
                          aria-labelledby={acceptanceLabelId}
                          value={delivery.paths.length ? "human" : draft.acceptancePolicy}
                          disabled={busy}
                          onValueChange={(acceptancePolicy) => updateDraft({ acceptancePolicy })}
                          options={[
                            { value: "automatic", label: t("backlog.acceptance_automatic"), disabled: Boolean(delivery.paths.length) },
                            { value: "human", label: t("backlog.acceptance_human") },
                          ]}
                        />
                      </Field>

                      <RequiredFilesField value={draft.requiredFiles} disabled={busy}
                        onChange={requiredFiles => { setSaveErrorKey(null); updateDraft({ requiredFiles }); }} />
                      <Suspense fallback={null}>
                        <TaskTagsField
                          name="quick-task-tags"
                          tags={draft.tags}
                          disabled={busy}
                          onChange={(tags) => updateDraft({ tags })}
                        />
                      </Suspense>
                    </div>
                  </PopoverContent>
                </Popover>
              </div>

              <div className="quick-task-actions">
                <Button
                  type="submit"
                  variant={showCreateAndStart ? "outline" : "default"}
                  size="sm"
                  className="quick-task-submit-btn"
                  loading={submittingMode === "create"}
                  disabled={!canSubmit}
                  aria-busy={busy || undefined}
                  aria-label={submittingMode === "create" ? t("quick_task.creating") : createLabel}
                  aria-describedby={saveErrorKey ? formErrorId : undefined}
                  tooltip={attachmentsUploading ? t("quick_task.attachments_uploading_hint") : t("quick_task.shortcut_hint", { shortcut: shortcutLabel })}
                >
                  {submittingMode === "create" ? t("quick_task.creating") : createLabel}
                </Button>
                {showCreateAndStart ? (
                  <Button
                    type="button"
                    variant="default"
                    size="sm"
                    className="quick-task-start-btn"
                    loading={submittingMode === "start"}
                    disabled={!canCreateAndStart}
                    onPointerEnter={preloadThreadRunChunks}
                    onFocus={preloadThreadRunChunks}
                    onClick={() => void submitTask("start")}
                  >
                    <span>{submittingMode === "start" ? t("quick_task.starting") : t(queueOnStart ? "quick_task.create_and_queue" : "quick_task.create_and_start")}</span>
                  </Button>
                ) : null}
              </div>
            </div>
          </div>
        </div>

        <div className="composer-meta">
          {draftProject ? (
            <ThreadProjectSelect {...draftProject} loading={contextPending} locked={draftProject.locked || busy} />
          ) : null}
          {computerSlot}
        </div>
      </form>
    );
  },
);
