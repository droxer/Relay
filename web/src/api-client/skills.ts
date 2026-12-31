import type {
  SkillDetail,
  SkillFileInput,
  SkillFilePreview,
  SkillRecord,
  SkillRevisionPage,
  SkillRepositoryImportResult,
  SkillsResponse,
  SkillVisibility,
} from "../types.ts";
import { apiJson } from "./client.ts";

export function listSkills(signal?: AbortSignal): Promise<SkillsResponse> { return apiJson("/skills", { signal }); }
const SKILL_REVISION_PAGE_SIZE = 10;

export function getSkill(skillId: string, signal?: AbortSignal, channel: "stable" | "latest" = "latest"): Promise<SkillDetail> {
  const params = new URLSearchParams({ revision_limit: String(SKILL_REVISION_PAGE_SIZE) });
  if (channel === "stable") params.set("channel", channel);
  return apiJson(`/skills/${encodeURIComponent(skillId)}?${params}`, { signal });
}
export function getSkillRevisionPage(skillId: string, before: number, signal?: AbortSignal): Promise<SkillRevisionPage> {
  return apiJson(`/skills/${encodeURIComponent(skillId)}/revisions?before=${before}&limit=${SKILL_REVISION_PAGE_SIZE}`, { signal });
}
export function createSkill(input: { name: string; namespace?: string; displayName?: string; description?: string; visibility: SkillVisibility; source: "authored" | "upload"; files: SkillFileInput[] }): Promise<SkillRecord> { return apiJson("/skills", { method: "POST", body: input }); }
export function importSkill(input: { name?: string; namespace?: string; displayName?: string; description?: string; visibility?: SkillVisibility; url: string; ref: string; subpath: string }): Promise<SkillRecord | SkillRepositoryImportResult> { return apiJson("/skills/import", { method: "POST", body: input }); }
export function reimportSkill(skillId: string) { return apiJson(`/skills/${encodeURIComponent(skillId)}/import`, { method: "POST", body: {} }); }
export function reviseSkill(skillId: string, files: SkillFileInput[], note?: string) { return apiJson(`/skills/${encodeURIComponent(skillId)}/revisions`, { method: "POST", body: { files, ...(note ? { note } : {}) } }); }
export function updateSkill(skillId: string, patch: { displayName?: string; description?: string; visibility?: SkillVisibility }): Promise<SkillRecord> { return apiJson(`/skills/${encodeURIComponent(skillId)}`, { method: "PATCH", body: patch }); }
export function deleteSkill(skillId: string): Promise<void> { return apiJson(`/skills/${encodeURIComponent(skillId)}`, { method: "DELETE" }); }
export function grantSkill(skillId: string, agentIds: string[], pin: "latest" | { revisionId: string } = "latest") { return apiJson<{ granted: unknown[] }>(`/skills/${encodeURIComponent(skillId)}/grants`, { method: "POST", body: { agentIds, pin } }); }
export function revokeSkill(skillId: string, agentId: string): Promise<void> { return apiJson(`/skills/${encodeURIComponent(skillId)}/grants/${encodeURIComponent(agentId)}`, { method: "DELETE" }); }
export function assignSkill(skillId: string, input: { targetType: "user" | "team" | "project" | "agent" | "org"; targetId: string; mode?: "optional" | "required" | "suggested"; pin?: "stable" | "latest" | { revisionId: string }; invocation?: "implicit" | "explicit" }) { return apiJson(`/skills/${encodeURIComponent(skillId)}/assignments`, { method: "POST", body: input }); }
export function revokeSkillAssignment(skillId: string, assignmentId: string): Promise<void> { return apiJson(`/skills/${encodeURIComponent(skillId)}/assignments/${encodeURIComponent(assignmentId)}`, { method: "DELETE" }); }
export function promoteSkillRevision(skillId: string, revisionId: string): Promise<SkillRecord> { return apiJson(`/skills/${encodeURIComponent(skillId)}/revisions/${encodeURIComponent(revisionId)}/promote`, { method: "POST", body: {} }); }
export function readSkillFile(skillId: string, path: string, channel: "stable" | "latest" = "stable", signal?: AbortSignal): Promise<SkillFilePreview> { return apiJson(`/skills/${encodeURIComponent(skillId)}/files?path=${encodeURIComponent(path)}&channel=${channel}`, { signal }); }
export function skillExportUrl(skillId: string, channel: "stable" | "latest" = "stable") { return `/api/v1/skills/${encodeURIComponent(skillId)}/export?channel=${channel}`; }

export interface AgentSkillOption {
  source: "agent" | "team" | "org" | "user" | "legacy";
  automatic: boolean;
  assignmentId?: string;
}

export function agentSkillOptions(agentId: string | undefined, signal: AbortSignal) {
  const query = agentId ? `?agent_id=${encodeURIComponent(agentId)}` : "";
  return apiJson<{ options: Record<string, AgentSkillOption> }>(`/agent-skill-options${query}`, { signal });
}

export function changeAgentSkill(agentId: string, skillId: string, removeId: string | null) {
  const path = `/agents/${encodeURIComponent(agentId)}/skills/${encodeURIComponent(skillId)}`;
  return removeId
    ? apiJson(`${path}/${encodeURIComponent(removeId)}`, { method: "DELETE" })
    : apiJson(path, { method: "PUT" });
}

export interface InvocableSkill { slug: string; description: string }

export function invocableSkills(agentId: string, projectId: string | undefined, signal: AbortSignal) {
  const query = projectId ? `?project_id=${encodeURIComponent(projectId)}` : "";
  return apiJson<{ skills: InvocableSkill[] }>(
    `/agents/${encodeURIComponent(agentId)}/invocable-skills${query}`, { signal },
  );
}
