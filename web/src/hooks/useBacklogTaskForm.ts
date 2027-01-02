"use client";

import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { useDialogs } from "@/components/ui/DialogProvider";
import { useUpdateTaskMutation, useCreateTaskMutation, useDeleteTaskMutation } from "./mutations/useTaskMutations";
import { useUnsavedChangesGuard } from "./useUnsavedChangesGuard";
import { explicitTaskWorkflowId, RETIRED_WORKFLOW_ID } from "../lib/workflowSelection";
import { assignmentComputerId } from "../lib/taskAssignment";
import { parseRequiredFiles } from "../lib/taskDelivery";
import { attachmentsEqual } from "../lib/taskAttachments";
import {
  NEW_TASK_ACCEPTANCE_POLICY,
  taskAcceptancePolicy,
  taskAssignmentMutationFields,
  taskAssignmentUnchanged,
  taskBoardFormsEqual,
  type AutoTaskAssignment,
  type BacklogTaskFormState,
} from "../lib/taskBoardForm";
import type { AgentTeam, CurrentUser, RelayTaskListItem, UserAgent } from "../types";

/**
 * The backlog task form, as one controller.
 *
 * The board owned this outright, which meant any other surface that wanted to
 * edit a task had the choice of sending the reader to the board or growing a
 * second copy of the form — and a second copy is how two surfaces end up
 * disagreeing about what saving a task does. The project board opens the same
 * record drawer the backlog does, so it edits through the same form.
 *
 * `seed` supplies the scope for new tasks created from a workspace board.
 */
export function useBacklogTaskForm({
  currentUser,
  seed,
  allowIntake = false,
  agents = [],
  teams = [],
  standaloneWorkflows = [],
}: {
  currentUser: CurrentUser;
  seed?: { projectId?: string; computerId?: string };
  /** The Issues page may file an issue with no project (standalone or intake)
      and triage one into a project later. A project's own board never does either. */
  allowIntake?: boolean;
  agents?: readonly UserAgent[];
  teams?: readonly AgentTeam[];
  standaloneWorkflows?: readonly { id: string; computerId?: string | null }[];
}) {
  const { t } = useTranslation();
  const { announce, confirm } = useDialogs();
  const [saveErrorKey, setSaveErrorKey] = useState<string | null>(null);
  const updateTaskMutation = useUpdateTaskMutation({ onTaskSaveError: setSaveErrorKey });
  const createTaskMutation = useCreateTaskMutation({ onTaskSaveError: setSaveErrorKey });
  const deleteTaskMutation = useDeleteTaskMutation();
  const [form, setForm] = useState<BacklogTaskFormState | null>(null);
  const [formBaseline, setFormBaseline] = useState<BacklogTaskFormState | null>(null);
  const [open, setOpen] = useState(false);
  const [assignmentFocus, setAssignmentFocus] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [projectEditable, setProjectEditable] = useState(false);

  const dirty = Boolean(form && formBaseline && !taskBoardFormsEqual(form, formBaseline));
  const confirmDiscardChanges = useUnsavedChangesGuard(dirty && !saving && !deleting);

  function openForm(next: BacklogTaskFormState): void {
    const seeded = next.id ? next : { ...next, projectId: seed?.projectId ?? next.projectId, computerId: seed?.computerId ?? next.computerId };
    setProjectEditable(Boolean(next.id && !next.startedAt && !next.sourceRoutineId
      && ["backlog", "assigned", "queued", "blocked"].includes(next.status)));
    setForm(seeded);
    setFormBaseline(seeded);
    setSaveErrorKey(null);
    setOpen(true);
  }

  function editTask(task: RelayTaskListItem): void {
    openForm({
      variant: "backlog",
      id: task.id,
      number: task.number,
      projectId: task.projectId,
      computerId: task.computerId,
      sourceRoutineId: task.sourceRoutineId,
      externalSource: task.externalSource,
      title: task.title,
      description: task.description,
      priority: task.priority,
      tags: task.tags ?? [],
      attachments: task.attachments ?? [],
      status: task.status,
      requiredFiles: task.requiredArtifactPaths?.join("\n"),
      acceptancePolicy: taskAcceptancePolicy(task),
      aiAcceptance: task.aiAcceptance,
      permissionMode: task.permissionMode ?? "ask",
      collaborationStyle: null,
      startedAt: task.startedAt,
      dueDate: task.dueDate ?? "",
      assigneeUserId:
        task.assigneeUserId ?? task.ownerUserId ?? currentUser.userId ?? currentUser.username,
      assignedAgent: task.assignedAgent ?? "",
      assignedAgentId: task.assignedAgentId ?? "",
      assignedTeamId: task.assignedTeamId ?? "",
      assignedWorkflowId: explicitTaskWorkflowId(task) ?? "",
    });
    setProjectEditable(!task.isRoutine && !task.sourceRoutineId && !task.startedAt
      && !task.workspaceBinding && !task.executionOwner && !task.linkedSessionIds?.length
      && ["backlog", "assigned", "queued", "blocked"].includes(task.status));
  }

  /** Quick-assign entry from a card or row: same drawer, focus on the picker. */
  function assignTask(task: RelayTaskListItem): void {
    setAssignmentFocus(true);
    editTask(task);
  }

  function dismiss(): void {
    setOpen(false);
  }

  /** The drawer calls this after its exit animation — only then is the form
   *  released, so every exit (save, delete, discard) animates out. */
  function release(): void {
    setForm(null);
    setFormBaseline(null);
    setAssignmentFocus(false);
  }

  async function requestClose(): Promise<void> {
    if (!open || saving || deleting) return;
    if (!(await confirmDiscardChanges())) return;
    dismiss();
  }

  async function submit(event: Pick<FormEvent<HTMLFormElement>, "preventDefault">, auto?: AutoTaskAssignment): Promise<void> {
    event.preventDefault();
    if (!form || !form.title.trim() || (!form.id && !form.projectId && !form.computerId && !allowIntake)) return;
    /* A project change rides the same PATCH as the assignment. Assigning an
       Agent or Team to a standalone task (no project, no computer yet) binds
       it to that assignee's Computer in the same request. */
    const delivery = parseRequiredFiles(form.requiredFiles);
    if (!form.id && (delivery.error || (form.autoPlan && !auto))) return;
    const movesIntoProject = Boolean(form.id && form.projectId && form.projectId !== formBaseline?.projectId);
    const hasAssignment = Boolean(form.assignedAgentId || form.assignedTeamId || form.assignedWorkflowId);
    const derivedComputerId = !form.projectId && !form.computerId && !form.sourceRoutineId && hasAssignment
      ? assignmentComputerId(form, agents, teams, standaloneWorkflows)
      : undefined;
    const computerId = form.computerId || derivedComputerId;
    const bindsComputer = Boolean(form.id && !formBaseline?.computerId && !form.projectId && derivedComputerId);
    const intake = !form.projectId && !computerId && !form.sourceRoutineId;
    const keepRetiredWorkflow = form.assignedWorkflowId === RETIRED_WORKFLOW_ID && taskAssignmentUnchanged(form, formBaseline);
    const attachmentIds = !form.sourceRoutineId
      ? (!form.id
        ? (form.attachments?.length ? form.attachments.map((item) => item.id) : undefined)
        : (!attachmentsEqual(form.attachments, formBaseline?.attachments)
          ? (form.attachments ?? []).map((item) => item.id)
          : undefined))
      : undefined;
    setSaveErrorKey(null);
    setSaving(true);
    try {
      const payload: import("../types").TaskMutationInput & { title: string } = {
        title: form.title.trim(),
        ...(!form.id || form.description !== formBaseline?.description ? { description: form.description } : {}),
        ...(form.connectionGrants !== undefined ? { connectionGrants: form.connectionGrants, ...(form.id ? { expectedGrantIds: form.expectedGrantIds } : {}) } : {}),
        ...(attachmentIds !== undefined ? { attachmentIds } : {}),
        priority: form.priority,
        tags: form.tags,
        ...(form.id && form.status !== formBaseline?.status ? { status: form.status } : {}),
        ...(!delivery.paths.length && form.acceptancePolicy === "ai" ? { aiAcceptance: form.aiAcceptance } : {}),
        acceptancePolicy: delivery.paths.length ? "human" : form.acceptancePolicy ?? NEW_TASK_ACCEPTANCE_POLICY,
        ...(form.permissionMode !== formBaseline?.permissionMode ? { permissionMode: form.permissionMode } : {}),
        dueDate: form.dueDate,
        /* Unassigned intake sends no assignment on create. Clearing is still
           sent for a legacy issue that carried one. */
        ...(keepRetiredWorkflow ? {} : {
          collaborationStyle: form.assignedTeamId ? (form.collaborationStyle === "solo" ? "build_review" : form.collaborationStyle ?? "") : "",
          ...(intake && !form.id && !hasAssignment ? {} : taskAssignmentMutationFields(form)),
        }),
        ...(movesIntoProject ? { projectId: form.projectId } : {}),
        ...(bindsComputer ? { computerId: derivedComputerId } : {}),
      };
      if (form.id) {
        const input: import("../types").TaskMutationInput = { ...payload };
        if (form.externalSource?.synced) {
          delete input.title;
          delete input.description;
          delete input.tags;
        }
        await updateTaskMutation.mutateAsync({ taskId: form.id, input });
      } else await createTaskMutation.mutateAsync({ ...payload,
        ...(form.autoPlan ? auto : {}),
        ...(delivery.paths.length ? { requiredArtifactPaths: delivery.paths } : {}), ...(form.projectId ? { projectId: form.projectId } : {}), ...(computerId ? { computerId } : {}) });
      dismiss();
    } catch {
      // The mutation reports the save error beside the submit control.
    } finally {
      setSaving(false);
    }
  }

  async function remove(): Promise<void> {
    if (!form?.id || deleting) return;
    const confirmed = await confirm({
      title: t("backlog.delete_title"),
      message: t("backlog.delete_body", { title: form.title }),
      confirmLabel: t("backlog.delete_task"),
      cancelLabel: t("dialog.cancel"),
      tone: "danger",
    });
    if (!confirmed) return;
    setDeleting(true);
    try {
      await deleteTaskMutation.mutateAsync({ taskId: form.id });
      dismiss();
      announce({ message: t("backlog.toast_deleted"), tone: "success" });
    } catch {
      // mutation onError surfaces a toast; keep the drawer open for retry.
    } finally {
      setDeleting(false);
    }
  }

  const projectChoice: "required" | "optional" | "locked" = !form?.id
    ? (allowIntake ? "optional" : "required")
    : projectEditable ? (formBaseline?.projectId ? "required" : "optional") : "locked";

  return {
    form,
    formBaseline,
    setForm,
    projectChoice,
    open,
    assignmentFocus,
    saving,
    saveError: saveErrorKey ? t(saveErrorKey) : null,
    deleting,
    openForm,
    editTask,
    assignTask,
    release,
    requestClose,
    submit,
    remove,
  };
}
