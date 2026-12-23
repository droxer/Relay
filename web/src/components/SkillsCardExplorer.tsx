"use client";

import type { ReactNode } from "react";
import "../styles/skills-cards.css";
import { useTranslation } from "react-i18next";
import type { SkillRecord, SkillSource, SkillVisibility } from "../domain-types/skills";
import {
  grantedAgentCountFor,
  isSkillGrantedToViewer,
  subNamespaceOf,
  type SkillGrantFilter,
  type SkillGroup,
  type SkillGroupKind,
} from "../lib/skillGroups";
import { compactDate } from "../lib/workspaceFormat";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SearchInput } from "@/components/ui/search-input";
import {
  ActionApprove,
  ActionPrompt,
  AdminBatchInvite,
  ArtifactSummary,
  BreadcrumbSeparator,
  FilterAssignment,
  FilterSource,
  ICON,
  NavBack,
  NavSkills,
  RowOpen,
  WorkspaceFolder,
} from "./icons";
import { PageHeader } from "./PageHeader";
import { RelayEmptyState } from "./RelayEmptyState";
import { ListSkeleton } from "./ListSkeleton";

const GROUP_PREVIEW_LIMIT = 4;

type VisibilityFilter = SkillVisibility | "all";
type SourceFilter = SkillSource | "all";

function GroupKindIcon({ kind }: { kind: SkillGroupKind }) {
  if (kind === "git") return <FilterSource size={ICON.sm} className="skills-group-card-icon" aria-hidden="true" />;
  if (kind === "namespace") return <WorkspaceFolder size={ICON.sm} className="skills-group-card-icon" aria-hidden="true" />;
  return <NavSkills size={ICON.sm} className="skills-group-card-icon" aria-hidden="true" />;
}

interface SubSkillCardProps {
  skill: SkillRecord;
  selected: boolean;
  language: string;
  onSelect: (skillId: string) => void;
  onQuickPreview: (skill: SkillRecord) => void;
  onQuickAuthorize: (skill: SkillRecord) => void;
}

function SubSkillCard({
  skill,
  selected,
  language,
  onSelect,
  onQuickPreview,
  onQuickAuthorize,
}: SubSkillCardProps) {
  const { t } = useTranslation();
  const subNamespace = subNamespaceOf(skill);
  const identifier = skill.source === "git" && skill.sourceRef?.subpath
    ? skill.sourceRef.subpath
    : skill.slug;
  const granted = isSkillGrantedToViewer(skill);
  const grantBadgeLabel = skill.grantedToAllAgents
    ? t("skills.granted_all_short")
    : t("skills.granted_agents_short", { count: grantedAgentCountFor(skill) });

  return (
    <article
      className="skills-sub-card"
      data-selected={selected ? "true" : undefined}
      data-granted={granted ? "true" : undefined}
    >
      <button
        type="button"
        className="skills-sub-card-open"
        aria-current={selected ? "page" : undefined}
        onClick={() => onSelect(skill.id)}
      >
        <div className="skills-sub-card-head">
          <h4 className="skills-sub-card-title">{skill.displayName}</h4>
          <div className="skills-sub-card-badges inline-flex items-center gap-(--sp-1) flex-none">
            {granted ? (
              <Badge variant="success" size="compact" className="skills-sub-card-grant-badge">
                <ActionApprove size={ICON.xs} aria-hidden="true" />
                {grantBadgeLabel}
              </Badge>
            ) : null}
            <Badge variant="neutral" size="compact" className="skills-sub-card-visibility">
              {t(`skills.visibility.${skill.visibility}`)}
            </Badge>
          </div>
        </div>

        <div className="skills-sub-card-id-row inline-cluster min-w-0">
          <span className="skills-sub-card-slug" translate="no" title={identifier}>
            {identifier}
          </span>
          {subNamespace ? (
            <span className="skills-sub-card-subns" translate="no" title={subNamespace}>
              {subNamespace}
            </span>
          ) : null}
        </div>

        <p className={skill.description ? "skills-sub-card-desc" : "skills-sub-card-desc skills-sub-card-desc--empty"}>
          {skill.description || t("skills.no_description")}
        </p>
      </button>

      <footer className="skills-sub-card-footer">
        <span className="skills-sub-card-meta tnum">
          <span>{t(`skills.source.${skill.source}`)}</span>
          <span aria-hidden="true">·</span>
          <span className="skills-grant-status" data-granted={granted ? "true" : "false"}>
            {granted ? grantBadgeLabel : t("skills.not_granted")}
          </span>
          <span aria-hidden="true">·</span>
          <time dateTime={skill.updatedAt}>{compactDate(skill.updatedAt, language)}</time>
        </span>

        <div className="skills-sub-card-actions inline-flex items-center gap-(--sp-1) flex-none">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="skills-sub-card-authorize"
            data-granted={granted ? "true" : "false"}
            aria-label={t("skills.authorize_for", { name: skill.displayName })}
            onClick={() => onQuickAuthorize(skill)}
          >
            {granted
              ? <FilterAssignment size={ICON.xs} aria-hidden="true" />
              : <AdminBatchInvite size={ICON.xs} aria-hidden="true" />}
            <span>{granted ? t("skills.manage_access_short") : t("skills.authorize_short")}</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="skills-sub-card-action"
            tooltip={t("skills.preview_skill_md")}
            aria-label={t("skills.preview_skill_md_for", { name: skill.displayName })}
            onClick={() => onQuickPreview(skill)}
          >
            <ArtifactSummary size={ICON.sm} aria-hidden="true" />
          </Button>
        </div>
      </footer>
    </article>
  );
}

interface SkillGroupCardProps {
  group: SkillGroup;
  ungroupedLabel: string;
  selectedSkillId: string | null;
  language: string;
  onOpenGroup: (groupKey: string) => void;
  onSelectSkill: (skillId: string) => void;
}

function SkillGroupCard({
  group,
  ungroupedLabel,
  selectedSkillId,
  language,
  onOpenGroup,
  onSelectSkill,
}: SkillGroupCardProps) {
  const { t } = useTranslation();
  const label = group.label ?? ungroupedLabel;
  const hasSelected = group.skills.some((item) => item.id === selectedSkillId);
  const previewSkills = group.skills.slice(0, GROUP_PREVIEW_LIMIT);
  const remainingCount = group.skills.length - previewSkills.length;
  const subtitle = group.repoOwner
    ? `${group.repoOwner}/${group.label ?? ""}`
    : group.kind === "namespace"
      ? t("skills.group_kind.namespace")
      : t("skills.group_kind.ungrouped");

  const rollupParts: string[] = [];
  if (group.publicCount > 0) {
    rollupParts.push(t("skills.group_public_count", { count: group.publicCount }));
  }
  if (group.privateCount > 0) {
    rollupParts.push(t("skills.group_private_count", { count: group.privateCount }));
  }
  rollupParts.push(
    group.grantedSkillCount > 0
      ? t("skills.group_granted_count", { granted: group.grantedSkillCount, total: group.skills.length })
      : t("skills.not_granted"),
  );

  return (
    <article
      className="skills-group-card"
      data-current={hasSelected ? "true" : undefined}
    >
      <button
        type="button"
        className="skills-group-card-head"
        onClick={() => onOpenGroup(group.key)}
      >
        <span className="skills-group-card-title-wrap">
          <GroupKindIcon kind={group.kind} />
          <span className="skills-group-card-identity label-stack">
            <span
              className="skills-group-card-name"
              translate={group.label ? "no" : undefined}
              title={label}
            >
              {label}
            </span>
            <span
              className="skills-group-card-origin"
              translate={group.repoOwner ? "no" : undefined}
              title={subtitle}
            >
              {subtitle}
            </span>
          </span>
        </span>
        <span className="skills-group-card-count tnum">
          {t("skills.count", { count: group.skills.length })}
        </span>
      </button>

      <div className="skills-group-card-previews" aria-label={t("skills.subskills_preview_label", { group: label })}>
        {previewSkills.map((item) => {
          const itemGranted = isSkillGrantedToViewer(item);
          return (
            <button
              key={item.id}
              type="button"
              className="skills-group-preview-chip"
              data-selected={selectedSkillId === item.id ? "true" : undefined}
              data-granted={itemGranted ? "true" : undefined}
              onClick={() => onSelectSkill(item.id)}
              title={item.description ? `${item.displayName} — ${item.description}` : item.displayName}
            >
              <span className="skills-group-preview-name">{item.displayName}</span>
              {itemGranted ? (
                <ActionApprove size={ICON.xs} className="skills-group-preview-granted" aria-hidden="true" />
              ) : (
                <ActionPrompt size={ICON.xs} className="skills-group-preview-arrow" aria-hidden="true" />
              )}
            </button>
          );
        })}
        {remainingCount > 0 ? (
          <button
            type="button"
            className="skills-group-preview-chip skills-group-preview-chip--more"
            onClick={() => onOpenGroup(group.key)}
          >
            <span className="tnum">{t("skills.more_subskills", { count: remainingCount })}</span>
          </button>
        ) : null}
      </div>

      <button
        type="button"
        className="skills-group-card-foot"
        onClick={() => onOpenGroup(group.key)}
      >
        <span className="skills-group-card-meta truncate min-w-0 tnum">
          {rollupParts.join(" · ")}
          {group.latestUpdatedAt ? ` · ${compactDate(group.latestUpdatedAt, language)}` : ""}
        </span>
        <span className="skills-group-card-explore">
          {t("skills.explore_group")}
          <RowOpen size={ICON.xs} aria-hidden="true" />
        </span>
      </button>
    </article>
  );
}

export interface SkillsCardExplorerProps {
  totalSkillsCount: number;
  allGroups: SkillGroup[];
  visibleGroups: SkillGroup[];
  activeGroupKey: string | null;
  onActiveGroupChange: (groupKey: string | null) => void;
  query: string;
  onQueryChange: (value: string) => void;
  visibilityFilter: VisibilityFilter;
  onVisibilityFilterChange: (value: VisibilityFilter) => void;
  grantFilter: SkillGrantFilter;
  onGrantFilterChange: (value: SkillGrantFilter) => void;
  sourceFilter: SourceFilter;
  onSourceFilterChange: (value: SourceFilter) => void;
  selectedSkillId: string | null;
  onSelectSkill: (skillId: string) => void;
  onQuickPreview: (skill: SkillRecord) => void;
  onQuickAuthorize: (skill: SkillRecord) => void;
  onOpenCreate: () => void;
  onRetryLoad: () => void;
  isLoading: boolean;
  loadError: string | null;
  ungroupedLabel: string;
  headerActions: ReactNode;
}

export function SkillsCardExplorer({
  totalSkillsCount,
  allGroups,
  visibleGroups,
  activeGroupKey,
  onActiveGroupChange,
  query,
  onQueryChange,
  visibilityFilter,
  onVisibilityFilterChange,
  grantFilter,
  onGrantFilterChange,
  sourceFilter,
  onSourceFilterChange,
  selectedSkillId,
  onSelectSkill,
  onQuickPreview,
  onQuickAuthorize,
  onOpenCreate,
  onRetryLoad,
  isLoading,
  loadError,
  ungroupedLabel,
  headerActions,
}: SkillsCardExplorerProps) {
  const { t, i18n } = useTranslation();
  const hasFilters = Boolean(query.trim()) || visibilityFilter !== "all" || grantFilter !== "all" || sourceFilter !== "all";
  const activeGroup = activeGroupKey
    ? visibleGroups.find((group) => group.key === activeGroupKey)
      ?? allGroups.find((group) => group.key === activeGroupKey)
      ?? null
    : null;
  // When there is only one group in the library, show its sub-skills directly
  // instead of forcing an extra click through a single group card.
  const showSingleGroupDirectly = !activeGroup && !hasFilters && visibleGroups.length === 1;
  const showGroupOverview = !activeGroup && !hasFilters && visibleGroups.length > 1;
  const visibleSkillCount = visibleGroups.reduce((sum, group) => sum + group.skills.length, 0);

  const availableSources = new Set<SkillSource>();
  for (const group of allGroups) {
    for (const item of group.skills) availableSources.add(item.source);
  }
  const sourceOptions: SourceFilter[] = [
    "all",
    ...(["git", "upload", "authored"] as const).filter((src) => availableSources.has(src)),
  ];

  function clearFilters() {
    onQueryChange("");
    onVisibilityFilterChange("all");
    onGrantFilterChange("all");
    onSourceFilterChange("all");
  }

  return (
    <div className="skills-cards-shell">
      <PageHeader
        title={t("skills.title")}
        count={totalSkillsCount ? t("skills.count", { count: totalSkillsCount }) : undefined}
        titleAs="h2"
        titleVariant="title"
        topbarActions
        actions={headerActions}
      />

      {totalSkillsCount > 0 && <div className="skills-cards-toolbar">
        <SearchInput
          className="list-filter-search skills-cards-search"
          iconSize={ICON.sm}
          label={t("skills.search_label")}
          name="skills-card-query"
          value={query}
          placeholder={
            activeGroup
              ? t("skills.search_in_group_placeholder", { group: activeGroup.label ?? ungroupedLabel })
              : t("skills.search_placeholder")
          }
          onChange={(event) => onQueryChange(event.target.value)}
        />

        <div className="skills-cards-filters inline-cluster flex-wrap min-w-0" role="group" aria-label={t("skills.filter_label")}>
          <div className="skills-filter-group" role="group" aria-label={t("skills.visibility_label")}>
            {(["all", "public", "private"] as const).map((option) => (
              <button
                key={option}
                type="button"
                className="skills-filter-chip"
                data-active={visibilityFilter === option ? "true" : "false"}
                aria-pressed={visibilityFilter === option}
                onClick={() => onVisibilityFilterChange(option)}
              >
                {option === "all" ? t("skills.filter_all") : t(`skills.visibility.${option}`)}
              </button>
            ))}
          </div>

          <div className="skills-filter-group" role="group" aria-label={t("skills.grant_filter_label")}>
            {(["all", "granted", "ungranted"] as const).map((option) => (
              <button
                key={option}
                type="button"
                className="skills-filter-chip"
                data-active={grantFilter === option ? "true" : "false"}
                aria-pressed={grantFilter === option}
                onClick={() => onGrantFilterChange(option)}
              >
                {option === "all"
                  ? t("skills.filter_all_grants")
                  : option === "granted"
                    ? t("skills.filter_granted")
                    : t("skills.filter_ungranted")}
              </button>
            ))}
          </div>

          {sourceOptions.length > 2 ? (
            <div className="skills-filter-group" role="group" aria-label={t("skills.source_label")}>
              {sourceOptions.map((option) => (
                <button
                  key={option}
                  type="button"
                  className="skills-filter-chip"
                  data-active={sourceFilter === option ? "true" : "false"}
                  aria-pressed={sourceFilter === option}
                  onClick={() => onSourceFilterChange(option)}
                >
                  {option === "all" ? t("skills.filter_all_sources") : t(`skills.source.${option}`)}
                </button>
              ))}
            </div>
          ) : null}

          {hasFilters ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="skills-filter-clear"
              onClick={clearFilters}
            >
              {t("skills.clear_filters")}
            </Button>
          ) : null}
        </div>
      </div>}

      <div className="skills-cards-scroll flex-1 min-h-0 overflow-y-auto">
        <div className="skills-cards-canvas">
          {isLoading ? (
            <ListSkeleton label={t("skills.loading")} />
          ) : loadError ? (
            <RelayEmptyState
              feature="skills"
              title={t("skills.load_failed")}
              body={loadError}
              actions={
                <Button type="button" variant="outline" onClick={onRetryLoad}>
                  {t("skills.try_again")}
                </Button>
              }
            />
          ) : activeGroup ? (
            <>
              <nav className="skills-cards-breadcrumb" aria-label={t("skills.group_breadcrumb_label")}>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="skills-cards-back"
                  onClick={() => onActiveGroupChange(null)}
                >
                  <NavBack size={ICON.sm} aria-hidden="true" />
                  {t("skills.all_groups")}
                </Button>
                <BreadcrumbSeparator size={ICON.xs} className="skills-cards-crumb-sep" aria-hidden="true" />
                <span className="skills-cards-crumb-current">
                  <GroupKindIcon kind={activeGroup.kind} />
                  <span translate={activeGroup.label ? "no" : undefined}>
                    {activeGroup.label ?? ungroupedLabel}
                  </span>
                  {activeGroup.repoOwner ? (
                    <span className="skills-cards-crumb-origin muted-meta" translate="no">
                      {activeGroup.repoOwner}
                    </span>
                  ) : null}
                </span>
                <span className="skills-cards-crumb-count muted-meta tnum">
                  {t("skills.count", {
                    count: visibleGroups.find((g) => g.key === activeGroup.key)?.skills.length ?? 0,
                  })}
                </span>
              </nav>

              {(() => {
                const matchedGroup = visibleGroups.find((group) => group.key === activeGroup.key);
                if (!matchedGroup || !matchedGroup.skills.length) {
                  return (
                    <RelayEmptyState
                      feature="skills"
                      title={t("skills.empty_filtered_title")}
                      body={t("skills.empty_filtered_body")}
                      actions={
                        <Button type="button" variant="outline" onClick={clearFilters}>
                          {t("skills.clear_filters")}
                        </Button>
                      }
                    />
                  );
                }
                return (
                  <div className="skills-sub-grid" role="list" aria-label={matchedGroup.label ?? ungroupedLabel}>
                    {matchedGroup.skills.map((item) => (
                      <div key={item.id} role="listitem">
                        <SubSkillCard
                          skill={item}
                          selected={selectedSkillId === item.id}
                          language={i18n.language}
                          onSelect={onSelectSkill}
                          onQuickPreview={onQuickPreview}
                          onQuickAuthorize={onQuickAuthorize}
                        />
                      </div>
                    ))}
                  </div>
                );
              })()}
            </>
          ) : !visibleGroups.length ? (
            <RelayEmptyState
              feature="skills"
              title={totalSkillsCount ? t("skills.empty_filtered_title") : t("skills.empty_title")}
              body={totalSkillsCount ? t("skills.empty_filtered_body") : t("skills.empty_body")}
              actions={
                totalSkillsCount ? (
                  <Button type="button" variant="outline" onClick={clearFilters}>
                    {t("skills.clear_filters")}
                  </Button>
                ) : (
                  <Button type="button" variant="outline" onClick={onOpenCreate}>
                    {t("skills.create_action")}
                  </Button>
                )
              }
            />
          ) : showGroupOverview ? (
            <>
              <div className="skills-cards-summary-bar flex items-center justify-between gap-(--sp-3)">
                <span className="skills-cards-summary-text meta-text tnum">
                  {t("skills.groups_summary", {
                    groups: visibleGroups.length,
                    skills: visibleSkillCount,
                  })}
                </span>
              </div>
              <div className="skills-group-grid" role="list" aria-label={t("skills.groups_grid_label")}>
                {visibleGroups.map((group) => (
                  <div key={group.key} role="listitem">
                    <SkillGroupCard
                      group={group}
                      ungroupedLabel={ungroupedLabel}
                      selectedSkillId={selectedSkillId}
                      language={i18n.language}
                      onOpenGroup={onActiveGroupChange}
                      onSelectSkill={onSelectSkill}
                    />
                  </div>
                ))}
              </div>
            </>
          ) : (
            <div className="skills-card-sections flex flex-col gap-(--sp-6)">
              {visibleGroups.map((group) => {
                const label = group.label ?? ungroupedLabel;
                return (
                  <section key={group.key} className="skills-card-section flex flex-col gap-(--sp-3)" aria-label={label}>
                    <header className="skills-card-section-head">
                      <span className="skills-card-section-title">
                        <GroupKindIcon kind={group.kind} />
                        <span translate={group.label ? "no" : undefined}>{label}</span>
                        {group.repoOwner ? (
                          <span className="skills-card-section-origin muted-meta" translate="no">
                            {group.repoOwner}
                          </span>
                        ) : null}
                      </span>
                      <span className="skills-card-section-meta tnum">
                        {t("skills.count", { count: group.skills.length })}
                        {!showSingleGroupDirectly && visibleGroups.length > 1 ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="skills-card-section-open"
                            onClick={() => onActiveGroupChange(group.key)}
                          >
                            {t("skills.open_group")}
                            <RowOpen size={ICON.xs} aria-hidden="true" />
                          </Button>
                        ) : null}
                      </span>
                    </header>
                    <div className="skills-sub-grid" role="list" aria-label={label}>
                      {group.skills.map((item) => (
                        <div key={item.id} role="listitem">
                          <SubSkillCard
                            skill={item}
                            selected={selectedSkillId === item.id}
                            language={i18n.language}
                            onSelect={onSelectSkill}
                            onQuickPreview={onQuickPreview}
                            onQuickAuthorize={onQuickAuthorize}
                          />
                        </div>
                      ))}
                    </div>
                  </section>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
