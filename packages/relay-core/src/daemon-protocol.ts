import type { AgentName } from "./state.js";
import type {
  DaemonAgentAdapter,
  DaemonAgentHealthStatus,
  DaemonAgentInventory,
  DaemonHostOs,
  DaemonNodeCapability,
  DaemonNodeSandboxMode,
  RuntimeSubscriptionUsage,
} from "./daemon-node-protocol.js";
import type { AgentRole } from "./session-store.js";
import type { RuntimeCheckFailure } from "./runtime-check-failure.js";

export type SandboxStatus = "provisioning" | "ready" | "busy" | "running" | "stopped" | "failed";
/** A runtime's status on a node record: the daemon's last report, or
 * `unknown` when it never reported one. */
export type AgentRuntimeStatus = DaemonAgentHealthStatus | "unknown";
export type DaemonNodeLocation = "user-device" | "managed";

export interface SandboxRecord {
  id: string;
  displayName?: string;
  userId?: string;
  workspacePath?: string;
  /** Stable host machine identity reported by the daemon; not a workspace path. */
  workspaceId?: string;
  sandboxMode?: DaemonNodeSandboxMode;
  /** The OS the daemon reported; absent until a daemon that knows it registers. */
  hostOs?: DaemonHostOs;
  /** Relay client release; absent for daemons predating release reporting. */
  clientVersion?: string;
  capabilities?: DaemonNodeCapability[];
  nodeLocation?: DaemonNodeLocation;
  managedNodeId?: string;
  provisioningAttemptId?: string;
  credentialVersion?: number;
  retiredAt?: string;
  status: SandboxStatus;
  /** A Computer record can predate runtimes added in a later release. */
  agents: Partial<Record<AgentName, AgentRuntimeStatus>>;
  agentDetails?: Partial<Record<AgentName, {
    failureReason?: RuntimeCheckFailure;
    detail?: string;
    version?: string;
    adapter?: DaemonAgentAdapter;
    reasoningEfforts?: Record<string, string[]>;
    subscriptionUsage?: RuntimeSubscriptionUsage;
  }>>;
  disabledAgents?: AgentName[];
  agentInventory?: Partial<Record<AgentName, DaemonAgentInventory>>;
  /** Runtimes whose model calls go to a custom endpoint, not the vendor API. */
  customModelEndpoints?: AgentName[];
  /** Model ids each runtime itself offers on this node, in the runtime's order. */
  agentModels?: Partial<Record<AgentName, string[]>>;
  agentRoleDefaults?: Partial<Record<AgentName, AgentRole>>;
  agentRoleOverrides?: Partial<Record<AgentName, AgentRole>>;
  maxConcurrentRuns?: number;
  token?: string;
  tokenHash?: string;
  uiTokenHash?: string;
  nodeTokenHash?: string;
  nodeToken?: string;
  createdAt: string;
  updatedAt: string;
  lastSeenAt?: string;
  lastError?: string;
}

export interface SandboxRunAssignment {
  agentId?: string;
  agent: AgentName;
  role?: AgentRole;
}

export interface DaemonNodeActiveRun {
  commandId: string;
  sessionId: string;
  runId: string;
  agent: AgentName;
  logicalAgentId?: string;
  placementId?: string;
  taskGoal: string;
  workspacePath?: string;
  startedAt: string;
}

export interface DaemonNodeMonitorRecord extends Omit<SandboxRecord, "token" | "tokenHash" | "uiTokenHash" | "nodeTokenHash" | "nodeToken"> {
  queuedCommandCount: number;
  activeRuns: DaemonNodeActiveRun[];
  online: boolean;
  stale: boolean;
  /** Online and its command poll is fresh: the backend will hand it work. */
  dispatchable?: boolean;
  lastSeenAgeMs?: number;
  lastPollAgeMs?: number;
}

export interface ControlPanelDaemonNodeRecord extends DaemonNodeMonitorRecord {
  provisioningPlaceholder?: boolean;
  nodeToken?: string;
}
