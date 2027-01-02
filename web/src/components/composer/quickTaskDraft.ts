import { create } from "zustand";
import type { TaskAttachment, TaskPermissionMode } from "relay-core";
import type { ConnectionGrant } from "../../api-client/connections";
import type { AgentName, TaskPriority } from "../../types";
import { NEW_TASK_ACCEPTANCE_POLICY, type AcceptancePolicy } from "../../lib/taskBoardForm";

export type QuickTaskDraft = {
  title: string;
  description: string;
  priority: TaskPriority;
  dueDate: string;
  permissionMode: TaskPermissionMode;
  acceptancePolicy: AcceptancePolicy;
  aiAcceptance?: import("../../types").RelayTask["aiAcceptance"];
  requiredFiles?: string;
  tags: string[];
  attachments: TaskAttachment[];
  connectionGrants: ConnectionGrant[] | undefined;
  expectedGrantIds: string[] | undefined;
  assignedAgentId: string;
  assignedAgent: "" | AgentName;
  assignedWorkflowId: string;
  deferAssignment?: boolean;
  temporaryPlan?: { scope: string; steps: import("../../types").WorkflowStep[] };
};

export const DEFAULT_QUICK_TASK_DRAFT: QuickTaskDraft = {
  title: "",
  description: "",
  priority: "normal",
  dueDate: "",
  permissionMode: "yolo",
  acceptancePolicy: NEW_TASK_ACCEPTANCE_POLICY,
  tags: [],
  attachments: [],
  connectionGrants: undefined,
  expectedGrantIds: undefined,
  assignedAgentId: "",
  assignedAgent: "",
  assignedWorkflowId: "",
};

type QuickTaskDraftStore = {
  drafts: Record<string, QuickTaskDraft>;
  patchDraft: (key: string, patch: Partial<QuickTaskDraft>) => void;
  resetDraft: (key: string) => void;
  clearAssignee: (key: string) => void;
};

export function quickTaskDraftKey(user: { userId?: string; username?: string }): string {
  return `quick-task:${user.userId ?? user.username ?? "anon"}`;
}

export function quickTaskMoreCount(draft: Pick<QuickTaskDraft, "dueDate" | "permissionMode" | "acceptancePolicy" | "requiredFiles" | "tags">): number {
  let count = 0;
  if (draft.dueDate) count += 1;
  if (draft.permissionMode !== "yolo") count += 1;
  if (draft.acceptancePolicy !== NEW_TASK_ACCEPTANCE_POLICY) count += 1;
  if (draft.requiredFiles?.trim()) count += 1;
  if (draft.tags.length > 0) count += 1;
  return count;
}

export const useQuickTaskDraftStore = create<QuickTaskDraftStore>((set) => ({
  drafts: {},
  patchDraft: (key, patch) => set((state) => ({
    drafts: {
      ...state.drafts,
      [key]: { ...(state.drafts[key] ?? DEFAULT_QUICK_TASK_DRAFT), ...patch },
    },
  })),
  resetDraft: (key) => set((state) => ({
    drafts: {
      ...state.drafts,
      [key]: { ...DEFAULT_QUICK_TASK_DRAFT, tags: [], attachments: [] },
    },
  })),
  clearAssignee: (key) => set((state) => {
    const current = state.drafts[key] ?? DEFAULT_QUICK_TASK_DRAFT;
    if (!current.assignedAgentId && !current.assignedAgent && !current.assignedWorkflowId) return state;
    return {
      drafts: {
        ...state.drafts,
        [key]: {
          ...current,
          deferAssignment: true,
          assignedAgentId: "",
          assignedAgent: "",
          assignedWorkflowId: "",
        },
      },
    };
  }),
}));
