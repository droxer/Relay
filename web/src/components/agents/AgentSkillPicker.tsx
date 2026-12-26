"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { agentSkillOptions } from "../../api-client/skills";
import { SKILLS_QUERY_KEY, useSkills } from "../../hooks/useSkills";
import type { useAgentSkillDraft } from "../../hooks/useAgentSkillDraft";
import type { UserAgent } from "../../types";
import { Field } from "../ui/field";
import { Input } from "../ui/input";
import { Button } from "../ui/button";

export function AgentSkillPicker({ agent, installed = agent?.skills, draft, disabled }: {
  agent?: UserAgent;
  installed?: UserAgent["skills"];
  draft: ReturnType<typeof useAgentSkillDraft>;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const [search, setSearch] = useState("");
  const catalog = useSkills();
  const rules = useQuery({
    queryKey: [SKILLS_QUERY_KEY, "agent-options", agent?.id ?? null],
    queryFn: ({ signal }) => agentSkillOptions(agent?.id, signal),
  });
  const options = rules.data?.options ?? {};
  const rows = (catalog.data?.skills ?? []).map(skill => {
    const rule = options[skill.id];
    const changed = draft.changes.has(skill.id);
    const checked = changed ? draft.changes.get(skill.id) === null : Boolean(rule?.automatic);
    const locked = rule && !rule.assignmentId;
    const source = locked ? t(`skills.profile_${rule.source}`) : "";
    return {
      id: skill.id, name: skill.displayName || skill.name, slug: skill.slug,
      checked, source: rule && !rule.automatic ? `${source} · ${t("skills.profile_manual")}` : source,
      toggle: locked && !changed ? undefined : () => draft.toggle(skill.id, rule?.assignmentId),
    };
  });
  const selected = rows.filter(row => row.checked).length;
  const localNames = new Set<string>();
  for (const skill of installed ?? []) {
    if (skill.source === "catalog") continue;
    const name = [skill.namespace, skill.name].filter(Boolean).join("/");
    if (localNames.has(name)) continue;
    localNames.add(name);
    rows.push({ id: "local:" + name, name, slug: name, source: t("skills.agent_installed_group"), checked: true, toggle: undefined });
  }
  const query = search.trim().toLowerCase();
  const matches = rows.filter(row => `${row.name} ${row.slug}`.toLowerCase().includes(query));

  return (
    <Field wrapper="div" className="col-span-full" label="Skills"
      optional={t("skills.profile_count", { count: selected })}>
      {catalog.isError || rules.isError ? (
        <Button type="button" variant="outline" onClick={() => { void catalog.refetch(); void rules.refetch(); }}>
          {t("skills.profile_reload")}
        </Button>
      ) : catalog.isPending || rules.isPending ? <span>{t("admin.loading")}</span> : (
        <>
          <Input type="search" value={search} placeholder={t("skills.profile_search")}
            aria-label={t("skills.profile_search")} onChange={event => setSearch(event.target.value)}
            onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }} />
          <div className="max-h-52 overflow-y-auto rounded-md border p-2 text-sm">
            {matches.length === 0 && <span className="muted-meta">{t("skills.profile_empty")}</span>}
            {matches.map(row => (
              <label key={row.id} className="flex min-h-11 items-center gap-2 wrap-anywhere">
                <input type="checkbox" checked={row.checked} disabled={disabled || !row.toggle} onChange={row.toggle} />
                <span className="min-w-0 flex-1" translate="no">{row.name}
                  {row.slug && row.slug !== row.name && <small className="muted-meta block">{row.slug}</small>}
                </span>
                {row.source && <small className="muted-meta">{row.source}</small>}
              </label>
            ))}
          </div>
        </>
      )}
    </Field>
  );
}
