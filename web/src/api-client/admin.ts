import type { DashboardRange, DashboardBucketSize } from "../lib/dashboardRange.js";
import type {
  AgentName,
  AssignControlPanelDaemonNodeResponse,
  ControlPanelDaemonNodesResponse,
  ControlPanelUsersResponse,
  CreateControlPanelDaemonNodeInput,
  CreateControlPanelDaemonNodeResponse,
  CreateControlPanelUserInput,
  CreateControlPanelUserResponse,
  CreateManagedNodeInput,
  CreateManagedNodeResponse,
  ManagedNodeRecord,
  ManagedNodesResponse,
  OrgSettingsResponse,
  UnassignControlPanelDaemonNodeResponse,
  UpdateControlPanelUserInput,
  UserRecord,
} from "../types.ts";
import { apiJson, privateConditionalJson, type PrivateResponseCache } from "./client.ts";

export function listControlPanelDaemonNodes(
  signal?: AbortSignal, responseCache?: PrivateResponseCache<ControlPanelDaemonNodesResponse>,
): Promise<ControlPanelDaemonNodesResponse> {
  return privateConditionalJson("/admin/daemon-nodes?view=web", signal, responseCache);
}

export function listControlPanelUsers(
  signal?: AbortSignal, params?: string, responseCache?: PrivateResponseCache<ControlPanelUsersResponse>,
): Promise<ControlPanelUsersResponse> {
  const path = params === undefined ? "/admin/users" : `/admin/users?view=web&${params}`;
  return privateConditionalJson(path, signal, responseCache);
}

export function getDashboardAgents(signal?: AbortSignal): Promise<{ count: number }> {
  return apiJson("/admin/dashboard/agents", { signal });
}

export function createControlPanelUser(
  input: CreateControlPanelUserInput,
): Promise<CreateControlPanelUserResponse> {
  return apiJson<CreateControlPanelUserResponse>("/admin/users", {
    method: "POST",
    body: {
      userId: input.userId,
      username: input.username,
      password: input.password,
      ...(input.nodeId ? { nodeId: input.nodeId } : {}),
      ...(input.email ? { email: input.email } : {}),
      ...(input.displayName ? { displayName: input.displayName } : {}),
      ...(input.maxLocalComputers != null ? { maxLocalComputers: input.maxLocalComputers } : {}),
      ...(input.maxConcurrentTasks != null ? { maxConcurrentTasks: input.maxConcurrentTasks } : {}),
    },
  });
}

/** Patch a user's profile. Only the keys present in `input` are sent, so
    an omitted field is left alone; `maxLocalComputers: null` clears the
    override rather than meaning "no computers". */
/** A one-time password reset link for a user, emailed when mail is set up;
    the link always comes back so it can be handed over another way. */
export interface AdminPasswordReset {
  url: string;
  expiresAt: string;
  delivery: "sent" | "bounced" | "failed" | "skipped";
}

export function issueUserPasswordReset(userId: string): Promise<AdminPasswordReset> {
  return apiJson<AdminPasswordReset>(`/admin/users/${encodeURIComponent(userId)}/password-reset`, {
    method: "POST",
  });
}

export function updateControlPanelUser(
  input: UpdateControlPanelUserInput,
): Promise<{ user: UserRecord }> {
  return apiJson<{ user: UserRecord }>(
    `/admin/users/${encodeURIComponent(input.userId)}`,
    {
      method: "PATCH",
      body: {
        ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
        ...(input.email !== undefined ? { email: input.email } : {}),
        ...(input.maxConcurrentTasks !== undefined ? { maxConcurrentTasks: input.maxConcurrentTasks } : {}),
        ...(input.maxLocalComputers !== undefined
          ? { maxLocalComputers: input.maxLocalComputers }
          : {}),
      },
    },
  );
}

export function getOrgSettings(signal?: AbortSignal): Promise<OrgSettingsResponse> {
  return apiJson<OrgSettingsResponse>("/admin/settings", { signal });
}

/** Rotates the persisted admin token; the previous value stops working
    immediately. Refused (409) while the token is env-managed. */
export function reissueAdminToken(): Promise<{ adminToken: string }> {
  return apiJson<{ adminToken: string }>("/admin/admin-token/reissue", {
    method: "POST",
  });
}

/** Each field is optional: the backend leaves out what is not sent, so saving
    one card never overwrites the other with a stale value read earlier. */
export function updateOrgSettings(
  patch: { maxLocalComputersPerUser?: number; maxTaskRounds?: number; outputRetentionDays?: number },
): Promise<OrgSettingsResponse> {
  return apiJson<OrgSettingsResponse>("/admin/settings", {
    method: "PUT",
    body: patch,
  });
}

export function assignControlPanelDaemonNode(
  input: { nodeId: string; userId: string },
): Promise<AssignControlPanelDaemonNodeResponse> {
  return apiJson<AssignControlPanelDaemonNodeResponse>(`/admin/daemon-nodes/${encodeURIComponent(input.nodeId)}/assignment`, {
    method: "PUT",
    body: { userId: input.userId },
  });
}

export function createControlPanelDaemonNode(
  input: CreateControlPanelDaemonNodeInput,
): Promise<CreateControlPanelDaemonNodeResponse> {
  return apiJson<CreateControlPanelDaemonNodeResponse>("/admin/daemon-nodes", {
    method: "POST",
    body: {
      ...(input.userId ? { userId: input.userId } : {}),
      ...(input.displayName ? { displayName: input.displayName } : {}),
      ...(input.workspacePath ? { workspacePath: input.workspacePath } : {}),
      ...(input.sandboxMode ? { sandboxMode: input.sandboxMode } : {}),
      ...(input.nodeLocation ? { nodeLocation: input.nodeLocation } : {}),
    },
  });
}

export function createManagedNode(input: CreateManagedNodeInput): Promise<CreateManagedNodeResponse> {
  return apiJson<CreateManagedNodeResponse>("/admin/managed-nodes", {
    method: "POST",
    body: {
      userId: input.userId,
      ...(input.displayName ? { displayName: input.displayName } : {}),
      assignmentMode: "dedicated",
      // The deployment picks the provider (RELAY_MANAGED_NODE_PROVIDER), and
      // the provider fixes the sandbox mode, so neither is sent from here.
      profile: "standard",
      workspacePolicy: { kind: "user-home" },
      desiredState: "running",
    },
  });
}

export function updateManagedNodeDisplayName(
  nodeId: string,
  displayName: string | null,
): Promise<{ node: ManagedNodeRecord }> {
  return apiJson<{ node: ManagedNodeRecord }>(
    `/admin/managed-nodes/${encodeURIComponent(nodeId)}`,
    { method: "PATCH", body: { displayName } },
  );
}

export function deleteManagedNode(nodeId: string): Promise<CreateManagedNodeResponse | void> {
  return apiJson<CreateManagedNodeResponse | void>(`/admin/managed-nodes/${encodeURIComponent(nodeId)}`, {
    method: "DELETE",
  });
}

export function listManagedNodes(signal?: AbortSignal, cursor?: string): Promise<ManagedNodesResponse> {
  const search = new URLSearchParams({ view: "history" });
  if (cursor) search.set("cursor", cursor);
  return apiJson<ManagedNodesResponse>(`/admin/managed-nodes?${search}`, { signal });
}

export function recoverManagedNode(nodeId: string): Promise<{ node: ManagedNodeRecord }> {
  return apiJson<{ node: ManagedNodeRecord }>(
    `/admin/managed-nodes/${encodeURIComponent(nodeId)}/recover`,
    { method: "POST" },
  );
}

export function permanentlyDeleteManagedNode(nodeId: string): Promise<void> {
  return apiJson<void>(`/admin/managed-nodes/${encodeURIComponent(nodeId)}/record`, {
    method: "DELETE",
  });
}

export function unassignControlPanelDaemonNode(
  nodeId: string,
): Promise<UnassignControlPanelDaemonNodeResponse> {
  return apiJson<UnassignControlPanelDaemonNodeResponse>(
    `/admin/daemon-nodes/${encodeURIComponent(nodeId)}/assignment`,
    { method: "DELETE" },
  );
}

export function deleteControlPanelDaemonNode(nodeId: string): Promise<void> {
  return apiJson<void>(`/admin/daemon-nodes/${encodeURIComponent(nodeId)}`, { method: "DELETE" });
}

export function updateControlPanelDaemonNodeDisabledAgents(
  nodeId: string,
  disabledAgents: AgentName[],
): Promise<UnassignControlPanelDaemonNodeResponse> {
  return apiJson<UnassignControlPanelDaemonNodeResponse>(
    `/admin/daemon-nodes/${encodeURIComponent(nodeId)}/disabled-agents`,
    { method: "PATCH", body: { disabledAgents } },
  );
}

export function deleteControlPanelUser(
  userId: string,
): Promise<{ user: { id: string; deletedAt: string }; unassignedNodes: string[] }> {
  return apiJson<{ user: { id: string; deletedAt: string }; unassignedNodes: string[] }>(
    `/admin/users/${encodeURIComponent(userId)}`,
    { method: "DELETE" },
  );
}

export interface DashboardSessionsResponse {
  bucketSize?: DashboardBucketSize;
  total: number;
  last24h: number;
  last7d: number;
  statusCounts: Record<string, number>;
  dailyCounts: Array<{ date: string; count: number; completed: number; failed: number }>;
  topUsers: Array<{ userId: string; sessionCount: number; displayName?: string; handle?: string }>;
}

export interface DashboardProjectMetrics {
  total: number;
  enabled: number;
  disabled: number;
  archived: number;
  created: number;
  activeInRange: number;
}

export interface DashboardTaskMetrics {
  total: number;
  open: number;
  created: number;
  done: number;
  inProgress: number;
  blocked: number;
  backlog: number;
  cancelled: number;
  inProjects: number;
  standalone: number;
  statusCounts: Record<string, number>;
}

export interface DashboardConversationMetrics {
  total: number;
  chats: number;
  totalChats: number;
  projectChats: number;
  standaloneChats: number;
  taskRuns: number;
  automationRuns: number;
}

export interface DashboardWorkResponse {
  projects: DashboardProjectMetrics;
  tasks: DashboardTaskMetrics;
  conversations: DashboardConversationMetrics;
}

export interface TokenCounts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** cacheRead + cacheWrite. */
  cache: number;
  /** Every token processed, cache reads included. */
  total: number;
  /** The headline: input + output + cacheWrite. */
  fresh: number;
}

export interface RuntimeUsageRow {
  agent: string | null;
  runs: number;
  reportedRuns: number;
  fresh: number;
  cacheRead: number;
}

export interface TokenUsageSnapshot {
  /** Retained run ledger, grouped by runtime in the selected reporting window. */
  runtimes?: RuntimeUsageRow[];
  bucketSize?: DashboardBucketSize;
  available: boolean;
  /** The IANA zone the server bucketed days in (falls back to UTC). */
  timeZone: string;
  totalInput: number;
  totalOutput: number;
  totalCacheRead: number;
  totalCacheWrite: number;
  totalCache: number;
  total: number;
  fresh: number;
  daily: Array<TokenCounts & { date: string }>;
  /** Runs that completed in the summary window without reporting counts, per runtime. */
  unreportedRuns: Array<{ agent: string; runs: number }>;
}

export function getDashboardSessions(signal?: AbortSignal, range?: DashboardRange): Promise<DashboardSessionsResponse> {
  return apiJson<DashboardSessionsResponse>(`/admin/dashboard/sessions?${dashboardQuery(range)}`, { signal });
}

export function getDashboardWork(signal?: AbortSignal, range?: DashboardRange): Promise<DashboardWorkResponse> {
  return apiJson<DashboardWorkResponse>(`/admin/dashboard/work?${dashboardQuery(range)}`, { signal });
}

export function getDashboardTokens(signal?: AbortSignal, timeZone = viewerTimeZone(), range?: DashboardRange): Promise<TokenUsageSnapshot> {
  // Days are bucketed in the viewer's zone so a late-evening run lands on the
  // day the chart labels it with.
  const query = `?${dashboardQuery(range, timeZone)}`;
  return apiJson<TokenUsageSnapshot>(`/admin/dashboard/tokens${query}`, { signal });
}

function viewerTimeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

function dashboardQuery(range?: DashboardRange, timeZone = viewerTimeZone()): string {
  const query = new URLSearchParams();
  if (timeZone) query.set("tz", timeZone);
  if (range === "all") {
    query.set("all_time", "true");
  } else if (range) {
    query.set("start", range.start);
    query.set("end", range.end);
  }
  return query.toString();
}
