import type { SkillRecord, SkillSource, SkillVisibility } from "../domain-types/skills.js";

export type SkillGroupKind = "namespace" | "git" | "ungrouped";
export type SkillGrantFilter = "all" | "granted" | "ungranted";

export interface SkillGroup {
  key: string;
  label: string | null;
  qualifier: string | null;
  kind: SkillGroupKind;
  repoOwner: string | null;
  repoUrl: string | null;
  publicCount: number;
  privateCount: number;
  grantedSkillCount: number;
  totalGrantedAgents: number;
  latestUpdatedAt: string | null;
  skills: SkillRecord[];
}

export interface SkillGroupFilters {
  query?: string;
  visibility?: SkillVisibility | "all";
  source?: SkillSource | "all";
  grantStatus?: SkillGrantFilter;
}

export function grantedAgentCountFor(
  skill: Pick<SkillRecord, "grantedAgentCount" | "grantedAgentIds">,
): number {
  return skill.grantedAgentIds ? skill.grantedAgentIds.length : (skill.grantedAgentCount ?? 0);
}

export function isSkillGrantedToViewer(
  skill: Pick<SkillRecord, "grantedAgentCount" | "grantedAgentIds" | "grantedToAllAgents">,
): boolean {
  return Boolean(skill.grantedToAllAgents) || grantedAgentCountFor(skill) > 0;
}

function repositoryGroup(source: SkillRecord["sourceRef"]) {
  if (!source) return null;
  try {
    const url = new URL(source.url);
    const [owner, name] = url.pathname.split("/").filter(Boolean);
    const label = name?.replace(/\.git$/i, "");
    if (url.hostname.replace(/\.$/, "") === "github.com" && owner && label) {
      return {
        key: `git:${owner}/${label}`.toLowerCase(),
        label,
        owner,
        repoUrl: `https://github.com/${owner}/${label}`,
      };
    }
  } catch {
    // An old record with no usable repository still belongs in the library.
  }
  return null;
}

const byName = (left: string, right: string) =>
  left.localeCompare(right, undefined, { sensitivity: "base" });

function computeRollup(skills: readonly SkillRecord[]) {
  let publicCount = 0;
  let privateCount = 0;
  let grantedSkillCount = 0;
  let totalGrantedAgents = 0;
  let latestUpdatedAt: string | null = null;
  for (const skill of skills) {
    if (skill.visibility === "public") publicCount += 1;
    else privateCount += 1;
    if (isSkillGrantedToViewer(skill)) grantedSkillCount += 1;
    totalGrantedAgents += grantedAgentCountFor(skill);
    if (!latestUpdatedAt || skill.updatedAt > latestUpdatedAt) {
      latestUpdatedAt = skill.updatedAt;
    }
  }
  return { publicCount, privateCount, grantedSkillCount, totalGrantedAgents, latestUpdatedAt };
}

export function groupSkills(skills: readonly SkillRecord[]): SkillGroup[] {
  const groups = new Map<string, {
    key: string;
    label: string | null;
    kind: SkillGroupKind;
    owner: string | null;
    repoUrl: string | null;
    skills: SkillRecord[];
  }>();
  for (const skill of skills) {
    const [namespace] = skill.namespace?.split("/") ?? [];
    const repo = skill.source === "git" ? repositoryGroup(skill.sourceRef) : null;
    const descriptor = namespace
      ? { key: `namespace:${namespace}`, label: namespace, kind: "namespace" as const, owner: null, repoUrl: repo?.repoUrl ?? null }
      : repo
        ? { key: repo.key, label: repo.label, kind: "git" as const, owner: repo.owner, repoUrl: repo.repoUrl }
        : { key: "ungrouped", label: null, kind: "ungrouped" as const, owner: null, repoUrl: null };
    const group = groups.get(descriptor.key);
    if (group) {
      group.skills.push(skill);
      if (!group.repoUrl && descriptor.repoUrl) group.repoUrl = descriptor.repoUrl;
    } else {
      groups.set(descriptor.key, { ...descriptor, skills: [skill] });
    }
  }

  const labelCounts = new Map<string, number>();
  for (const { label } of groups.values()) {
    if (label === null) continue;
    const normalized = label.toLowerCase();
    labelCounts.set(normalized, (labelCounts.get(normalized) ?? 0) + 1);
  }

  return [...groups.values()]
    .map(({ owner, ...group }) => {
      const sortedSkills = group.skills.sort((left, right) => byName(left.displayName, right.displayName));
      return {
        ...group,
        repoOwner: owner,
        qualifier: group.label && (labelCounts.get(group.label.toLowerCase()) ?? 0) > 1 ? owner : null,
        ...computeRollup(sortedSkills),
        skills: sortedSkills,
      };
    })
    .sort((left, right) => {
      if (left.label === null) return 1;
      if (right.label === null) return -1;
      return byName(left.label, right.label)
        || byName(left.qualifier ?? "", right.qualifier ?? "")
        || left.key.localeCompare(right.key);
    });
}

function matchesSkillFilters(
  skill: SkillRecord,
  visibility: SkillVisibility | "all",
  source: SkillSource | "all",
  grantStatus: SkillGrantFilter,
): boolean {
  if (visibility !== "all" && skill.visibility !== visibility) return false;
  if (source !== "all" && skill.source !== source) return false;
  if (grantStatus === "granted" && !isSkillGrantedToViewer(skill)) return false;
  if (grantStatus === "ungranted" && isSkillGrantedToViewer(skill)) return false;
  return true;
}

export function filterSkillGroups(
  groups: SkillGroup[],
  filters: SkillGroupFilters,
  ungroupedLabel: string,
): SkillGroup[] {
  const needle = (filters.query ?? "").trim().toLowerCase();
  const visibility = filters.visibility ?? "all";
  const source = filters.source ?? "all";
  const grantStatus = filters.grantStatus ?? "all";
  if (!needle && visibility === "all" && source === "all" && grantStatus === "all") return groups;

  return groups.flatMap((group) => {
    const faceted = visibility === "all" && source === "all" && grantStatus === "all"
      ? group.skills
      : group.skills.filter((skill) => matchesSkillFilters(skill, visibility, source, grantStatus));
    if (!faceted.length) return [];

    if (!needle) {
      return [{ ...group, ...computeRollup(faceted), skills: faceted }];
    }

    const groupNameMatches = (group.label ?? ungroupedLabel).toLowerCase().includes(needle)
      || (group.repoOwner?.toLowerCase().includes(needle) ?? false);
    const matchingSkills = groupNameMatches
      ? faceted
      : faceted.filter((skill) => [
          skill.displayName, skill.name, skill.slug, skill.namespace, skill.description,
          skill.sourceRef?.url, skill.sourceRef?.subpath,
        ].some((part) => part?.toLowerCase().includes(needle)));
    return matchingSkills.length ? [{ ...group, ...computeRollup(matchingSkills), skills: matchingSkills }] : [];
  });
}

export function searchSkillGroups(groups: SkillGroup[], query: string, ungroupedLabel: string): SkillGroup[] {
  return filterSkillGroups(groups, { query }, ungroupedLabel);
}

/** Return the sub-namespace portion after the top-level group prefix, if any. */
export function subNamespaceOf(skill: Pick<SkillRecord, "namespace">): string | null {
  const parts = skill.namespace?.split("/").filter(Boolean) ?? [];
  return parts.length > 1 ? parts.slice(1).join("/") : null;
}
