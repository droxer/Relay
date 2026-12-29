import type { CreateAgentInput, ProjectRecord } from "../types";
import { apiJson } from "./client";
import type { AppliedManagerProposal, ApplyManagerInput, ManagerProposal, ProjectManagerResponse } from "../domain-types/project-manager";

const path = (id: string) => `/projects/${encodeURIComponent(id)}/manager`;
export function getProjectManager(id: string, signal?: AbortSignal): Promise<ProjectManagerResponse> {
  return apiJson(path(id), { signal });
}
export function listThreadProposals(projectId: string, threadId: string, signal?: AbortSignal): Promise<{ proposals: ManagerProposal[] }> {
  return apiJson(`${path(projectId)}/proposals?${new URLSearchParams({ threadId })}`, { signal });
}
export interface ProjectChannelBoundProject {
  id: string;
  name: string;
  botName?: string;
}

export interface ProjectChannelConnection {
  id: string;
  name: string;
  boundProject?: ProjectChannelBoundProject | null;
}

export function channelOptions(id: string, provider: "feishu" | "telegram", signal?: AbortSignal): Promise<{
  selected: string | null; connections: ProjectChannelConnection[];
}> {
  return apiJson(`/${provider}/projects/${encodeURIComponent(id)}`, { signal });
}
export function saveProjectBot(id: string, agent: CreateAgentInput | null, expectedVersion: number, feishuIntegrationId?: string | null, telegramIntegrationId?: string | null, automationReportsEnabled?: boolean, taskUpdatesEnabled?: boolean, taskRecoveryMode?: ProjectRecord["taskRecoveryMode"]): Promise<ProjectManagerResponse> {
  return apiJson(path(id), { method: "PUT", body: { agent, expectedVersion, feishuIntegrationId, telegramIntegrationId, automationReportsEnabled, taskUpdatesEnabled, taskRecoveryMode } });
}
/** Starts a new Project Conversation with the current bot as its first Agent. */
export function openProjectLeadConversation(id: string): Promise<{ threadId: string; agentId: string }> {
  return apiJson(`${path(id)}/conversation`, { method: "POST", body: {} });
}
export function applyManagerProposal(id: string, proposalId: string, body: ApplyManagerInput): Promise<AppliedManagerProposal> {
  return apiJson(`${path(id)}/proposals/${encodeURIComponent(proposalId)}/apply`, { method: "POST", body });
}
export function dismissManagerProposal(id: string, proposalId: string): Promise<unknown> {
  return apiJson(`${path(id)}/proposals/${encodeURIComponent(proposalId)}/dismiss`, { method: "POST", body: {} });
}

export function projectReportCount(id: string, signal?: AbortSignal) {
  return apiJson<{ count: number }>(`${path(id)}/reports`, { signal });
}

export function sendProjectTestReport(id: string) {
  return apiJson<{ relink: string[] }>(`${path(id)}/reports/test`, { method: "POST", body: {} });
}
