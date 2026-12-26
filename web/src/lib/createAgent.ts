import type { DaemonNodeMonitorRecord } from "../types.ts";
import { effortOptions } from "./agentModels.ts";
import { AGENT_RUNTIME_DISPLAY_ORDER, isVisibleAgentRuntime } from "./agentRuntimeOrder.ts";

/**
 * Pure option-derivation helpers for the create-agent form: grouping a
 * user's daemon nodes into computers, and listing the runtimes actually
 * available on a given computer.
 */

export interface NodeLike {
  id: string;
  userId?: string;
  workspaceId?: string;
  managedNodeId?: string;
  supportedAgents?: string[];
  disabledAgents?: string[];
  /** Daemon capabilities, e.g. "agent-model". */
  capabilities?: readonly string[];
  /** Runtimes whose model calls go to a custom endpoint on this node. */
  customModelEndpoints?: readonly string[];
  agentInventory?: DaemonNodeMonitorRecord["agentInventory"];
  /** Model-specific effort levels reported by each runtime on this node. */
  agentDetails?: Readonly<Record<string, { reasoningEfforts?: Record<string, string[]> } | undefined>>;
  /** Model ids each runtime itself reports on this node. */
  agentModels?: Readonly<Record<string, readonly string[] | undefined>>;
  status?: string;
}

// The backend reports active computers as `running`; daemon heartbeat payloads
// also use `busy`. Both can carry the runtime's current model inventory.
const LIVE_NODE_STATUSES = new Set(["ready", "running", "busy"]);

export type ComputerOwnership = "local" | "managed";

/** A workspace path is execution metadata, never a user-facing Computer name. */
export function computerName(node: { id: string; displayName?: string }): string {
  return node.displayName?.trim() || node.id;
}

/** Mirrors the backend's core/computer_identity.py computer_id() one-to-one. */
export function computerId(node: NodeLike): string {
  const managed = node.managedNodeId?.trim();
  if (managed) return `managed:${managed}`;
  const user = node.userId?.trim();
  const machine = node.workspaceId?.trim();
  if (user && machine) return `device:${user}:${machine}`;
  return `node:${node.id}`;
}

export function computersForUser(
  nodes: NodeLike[],
  userId: string,
): { computerId: string; ownership: ComputerOwnership; nodes: NodeLike[] }[] {
  const byComputer = new Map<string, NodeLike[]>();
  for (const node of nodes) {
    if (node.userId !== userId) continue;
    const id = computerId(node);
    byComputer.set(id, [...(byComputer.get(id) ?? []), node]);
  }
  return [...byComputer].map(([id, group]) => ({
    computerId: id,
    ownership: group.some((node) => Boolean(node.managedNodeId?.trim())) ? "managed" : "local",
    nodes: group,
  }));
}

export function runtimesForComputer(nodes: NodeLike[], target: string): string[] {
  const supported = new Set<string>();
  const disabled = new Set<string>();
  for (const node of nodes) {
    if (computerId(node) !== target) continue;
    for (const kind of node.supportedAgents ?? []) supported.add(kind);
    for (const kind of node.disabledAgents ?? []) disabled.add(kind);
  }
  const available = [...supported].filter((kind) => isVisibleAgentRuntime(kind) && !disabled.has(kind));
  const displayOrder: readonly string[] = AGENT_RUNTIME_DISPLAY_ORDER;
  const rank = (kind: string) => {
    const index = displayOrder.indexOf(kind);
    return index < 0 ? displayOrder.length : index;
  };
  return available.sort((left, right) => rank(left) - rank(right));
}

/**
 * Whether a model picked for `kind` on this computer would reach the runtime.
 * Only live nodes running that runtime count: a stale record left behind by
 * re-provisioning says nothing about the daemon that will take the run. With
 * no live node it answers true — nothing is known, and the backend's dispatch
 * gate still refuses an outdated daemon.
 */
export function computerCanSelectModel(nodes: NodeLike[], target: string, kind: string): boolean {
  return liveRunners(nodes, target, kind).every((node) => node.capabilities?.includes("agent-model"));
}

export function liveRunners(nodes: NodeLike[], target: string, kind: string) {
  return nodes.filter((node) => computerId(node) === target
    && LIVE_NODE_STATUSES.has(node.status ?? "")
    && (node.supportedAgents ?? []).includes(kind)
    && !(node.disabledAgents ?? []).includes(kind));
}

export function computerEfforts(nodes: NodeLike[], target: string, kind: string, model: string): string[] {
  const runners = liveRunners(nodes, target, kind);
  const options = runners.map(node => node.capabilities?.includes("reasoning-effort")
    ? effortOptions(node.agentDetails?.[kind]?.reasoningEfforts, model) : []);
  return (options[0] ?? []).filter(level => options.every(levels => levels.includes(level)));
}

/**
 * Whether `kind` on this computer calls a custom model endpoint (a proxy or a
 * compatible provider) whose reported models may be the vendor's ids, which
 * may not exist there. A daemon with `endpoint-models` reports only what the
 * endpoint itself lists, so its options are offered as is.
 */
export function computerUsesCustomModelEndpoint(nodes: NodeLike[], target: string, kind: string): boolean {
  return nodes.some((node) => computerId(node) === target
    && LIVE_NODE_STATUSES.has(node.status ?? "")
    && (node.customModelEndpoints ?? []).includes(kind)
    && !node.capabilities?.includes("endpoint-models"));
}

/**
 * The models `kind` itself reports on this computer, in the runtime's order,
 * merged across the computer's live nodes.
 */
export function computerReportedModels(nodes: NodeLike[], target: string, kind: string): string[] {
  const models = new Set<string>();
  for (const node of nodes) {
    if (computerId(node) !== target || !LIVE_NODE_STATUSES.has(node.status ?? "")) continue;
    for (const model of node.agentModels?.[kind] ?? []) models.add(model);
  }
  return [...models];
}
