import type {
  CollaborationStyle,
  AgentName,
  AgentRole,
  AgentRoleLevel,
  AgentRuntimeStatus,
  ControlPanelDaemonNodeRecord,
  DaemonAgentInventory,
  DaemonAgentMcpServer,
  DaemonAgentSkill,
  DaemonMcpTransport,
  DaemonNodeMonitorRecord,
  RelayArtifact,
  RelayTaskEvent,
  RelayTaskSummary,
  RelaySession as CoreSession,
  SandboxRecord,
  SessionStatus,
  TaskPriority,
  RoutineOccurrenceTriggerKind,
  RoutinePauseReason,
  RoutineSchedule,
  RoutineState,
  ScheduleRepeat,
  RoutineTrigger,
  RoutineTriggerKind,
  RoutineTriggerOn,
  RoutineTriggerFilters,
  TaskStatus,
  TokenUsage,
} from "relay-core";
import type { ThreadTaskActivity } from "./sessions.ts";

export type {
  CollaborationStyle,
  AgentName,
  AgentRole,
  AgentRoleLevel,
  AgentRuntimeStatus,
  ControlPanelDaemonNodeRecord,
  DaemonAgentInventory,
  DaemonAgentMcpServer,
  DaemonAgentSkill,
  DaemonMcpTransport,
  DaemonNodeMonitorRecord,
  RelayArtifact,
  RelayTaskEvent,
  RelayTaskSummary,
  SandboxRecord,
  SessionStatus,
  TaskPriority,
  RoutineOccurrenceTriggerKind,
  RoutinePauseReason,
  RoutineSchedule,
  RoutineState,
  ScheduleRepeat,
  RoutineTrigger,
  RoutineTriggerKind,
  RoutineTriggerOn,
  RoutineTriggerFilters,
  TaskStatus,
  TokenUsage,
};

export type RelaySession = CoreSession & {
  /** Thread summaries omit individual runs. */
  hasCompletedRun?: boolean;
  taskGoalTruncated?: boolean;
  artifactIndexStatus?: NonNullable<CoreSession["artifactIndexStatus"]> & {
    /** Runs with workspace files still being indexed by the backend. */
    pendingRunIds?: string[];
  };
  taskActivity?: ThreadTaskActivity;
  /** The original run request acknowledged by a message send or replay. */
  messageRunRequestId?: string;
  /** Number of earlier transcript events available to load. */
  eventStart?: number;
  /** Revision of the most recent HTTP transcript window. */
  transcriptRevision?: string;
};

/**
 * Canonical agent ordering for web surfaces. Mirrors AGENT_REGISTRY in
 * relay-core/src/agents.ts (which isn't importable here because web bundles
 * can't pull node-only modules — see AGENTS.md). Update both when adding an
 * agent.
 */
export const AGENT_NAMES: AgentName[] = ["claude", "pi", "codex", "opencode", "antigravity", "grok"];

/** Single tone vocabulary for every status surface (toasts, pills, dots, stream status, system rows). */
export type Tone = "good" | "bad" | "warn" | "info" | "neutral";
