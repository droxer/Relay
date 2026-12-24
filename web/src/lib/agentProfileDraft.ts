/**
 * The editable part of an agent's profile — name, role, model, instructions —
 * as one draft, saved together in one PATCH. Every field compares trimmed so
 * stray whitespace never reads as an unsaved change.
 */
import type { AgentRole, AgentRoleLevel } from "../types.ts";
import { agentEffort, agentModel, modelPolicyFor } from "./agentModels.ts";

export interface AgentProfileDraft {
  name: string;
  role: AgentRole | "";
  roleLevel: AgentRoleLevel | "";
  /** The pinned model id, or "" for the runtime default. */
  model: string;
  reasoningEffort: string;
  instructions: string;
}

export interface AgentProfilePatch {
  displayName?: string;
  defaultRole?: AgentRole;
  roleLevel?: AgentRoleLevel | null;
  modelPolicy?: { model?: string; reasoningEffort?: string };
  instructions?: string;
}

interface DraftSource {
  displayName: string;
  defaultRole?: AgentRole | null;
  roleLevel?: AgentRoleLevel | null;
  modelPolicy?: Record<string, unknown>;
  instructions?: string | null;
}

export function profileDraftOf(agent: DraftSource): AgentProfileDraft {
  return {
    name: agent.displayName,
    role: agent.defaultRole ?? "",
    roleLevel: agent.roleLevel ?? "",
    model: agentModel(agent),
    reasoningEffort: agentEffort(agent),
    instructions: agent.instructions ?? "",
  };
}

/** Only the fields the draft changes; an empty object means nothing to save. */
export function profileDraftPatch(saved: AgentProfileDraft, draft: AgentProfileDraft): AgentProfilePatch {
  const name = draft.name.trim();
  const model = draft.model.trim();
  const instructions = draft.instructions.trim();
  return {
    ...(name !== saved.name.trim() ? { displayName: name } : {}),
    ...(draft.role && draft.role !== saved.role ? { defaultRole: draft.role } : {}),
    ...(draft.roleLevel !== saved.roleLevel ? { roleLevel: draft.roleLevel || null } : {}),
    ...(model !== saved.model.trim() || draft.reasoningEffort !== saved.reasoningEffort
      ? { modelPolicy: modelPolicyFor(model, draft.reasoningEffort) } : {}),
    ...(instructions !== saved.instructions.trim() ? { instructions } : {}),
  };
}

export function profileDraftDirty(saved: AgentProfileDraft, draft: AgentProfileDraft): boolean {
  return Object.keys(profileDraftPatch(saved, draft)).length > 0;
}
