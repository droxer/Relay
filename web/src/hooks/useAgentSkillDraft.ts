"use client";

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { changeAgentSkill } from "../api-client/skills";
import { SKILLS_QUERY_KEY } from "./useSkills";
import { USER_AGENTS_QUERY_KEY, USER_AGENT_RECORD_QUERY_KEY } from "./useUserAgents";

// null adds the default assignment. Removal always names the original rule.
type Changes = Map<string, string | null>;

export function useAgentSkillDraft(onDirtyChange?: (dirty: boolean) => void) {
  const client = useQueryClient();
  const [changes, setChanges] = useState<Changes>(new Map());

  function toggle(id: string, assignmentId?: string) {
    const next = new Map(changes);
    if (next.has(id)) next.delete(id);
    else next.set(id, assignmentId ?? null);
    setChanges(next);
    onDirtyChange?.(next.size > 0);
  }

  async function save(agentId: string) {
    if (!changes.size) return;
    const pending = new Map(changes);
    try {
      for (const [id, removeId] of changes) {
        await changeAgentSkill(agentId, id, removeId);
        pending.delete(id);
      }
    } finally {
      await Promise.all([
        [SKILLS_QUERY_KEY], [USER_AGENT_RECORD_QUERY_KEY, agentId], [USER_AGENTS_QUERY_KEY],
      ].map(queryKey => client.invalidateQueries({ queryKey })));
      setChanges(pending);
    }
  }

  return { changes, toggle, save, dirty: changes.size > 0, reset: () => setChanges(new Map()) };
}
