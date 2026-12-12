"use client";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  createSkill,
  deleteSkill,
  importSkill,
  promoteSkillRevision,
  reimportSkill,
  reviseSkill,
  updateSkill,
} from "../api";
import { RelayApiError } from "../api-client/client";
import { useOlderSkillRevisions, useSkill, useSkills, SKILLS_QUERY_KEY } from "../hooks/useSkills";
import { useUserAgents } from "../hooks/useUserAgents";
import { useTeams } from "../hooks/useTeams";
import type { CurrentUser, SkillFileInput, SkillRecord, SkillRepositoryImportResult, SkillSource, SkillsResponse, SkillVisibility } from "../types";
import { ActionAdd, DisclosureChevron, ICON, ViewGrid, ViewList } from "./icons";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ChoiceGroup } from "@/components/ui/choice-group";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { PageHeader } from "./PageHeader";
import { MobileTopbarBack, PHONE_QUERY } from "./MobileTopbarSlot";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { SearchInput } from "@/components/ui/search-input";
import { RelayEmptyState } from "./RelayEmptyState";
import { compactDate } from "../lib/workspaceFormat";
import { filterSkillGroups, groupSkills, searchSkillGroups } from "../lib/skillGroups";
import { readSkillsLayout, writeSkillsLayout, type SkillsLayout } from "../lib/appStorage";
import { SkillsCardExplorer } from "./SkillsCardExplorer";
import { ShareSkillDrawer } from "./ShareSkillDrawer";
import { SkillPreviewDrawer } from "./SkillPreviewDrawer";
import { SkillImportProgress } from "./SkillImportProgress";
import { Drawer } from "@/components/ui/Drawer";
import { useDialogs } from "@/components/ui/DialogProvider";
import { useTranslation } from "react-i18next";
import { useKeyChange } from "../hooks/useKeyChange";
import { ListSkeleton } from "./ListSkeleton";
import { DetailSkeleton } from "./DetailSkeleton";
import { ListRailResizeHandle } from "@/components/ListRailResize";

type CreateMode = "upload" | "github";
const SOURCE_LABELS: Record<CreateMode, string> = {
  upload: "skills.upload_bundle",
  github: "skills.github",
};
interface SkillDraft {
  name: string; namespace: string;
  visibility: SkillVisibility; files: SkillFileInput[];
  url: string; ref: string; subpath: string;
}
const EMPTY_DRAFT: SkillDraft = {
  name: "", namespace: "",
  visibility: "private", files: [], url: "", ref: "HEAD", subpath: "",
};
function encodeBytes(bytes: Uint8Array) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return btoa(binary);
}
async function encodeFiles(list: FileList): Promise<SkillFileInput[]> {
  const files = [...list];
  if (files.length > 300) throw new Error("too-many-files");
  if (files.some((file) => file.size > 1024 * 1024)) throw new Error("file-too-large");
  if (files.reduce((bytes, file) => bytes + file.size, 0) > 4 * 1024 * 1024)
    throw new Error("revision-too-large");
  const paths = files.map((file) => file.webkitRelativePath
    ? file.webkitRelativePath.split("/").slice(1).join("/") : file.name);
  if (!paths.includes("SKILL.md")) throw new Error("skill-md-required");
  return Promise.all(
    files.map(async (file, index) => ({
      // Directory pickers include the selected folder; bundle paths start inside it.
      path: paths[index]!,
      contentBase64: encodeBytes(new Uint8Array(await file.arrayBuffer().catch(() => {
        throw new Error("file-read-failed");
      }))),
    })),
  );
}

export function SkillsPage({ currentUser, skillId, onSelectSkill }: {
  currentUser: CurrentUser;
  /** The skill named in the URL; `null` lets the first one open on a wide screen. */
  skillId: string | null;
  onSelectSkill: (skillId: string | null) => void;
}) {
  const { t, i18n } = useTranslation();
  const { confirm } = useDialogs();
  const queryClient = useQueryClient();
  const drawerId = useId();
  const skillsQuery = useSkills();
  // Until the reader picks one, the list's first skill is the selection.
  /* A phone shows one pane at a time, as the agent and team rosters do: the
     library until a skill is picked, then that skill alone. Wider screens open
     on the first skill beside the list. */
  const phone = useMediaQuery(PHONE_QUERY);
  const [layout, setLayout] = useState<SkillsLayout>(() => readSkillsLayout());
  const isCardLayout = layout === "card";
  function changeLayout(next: SkillsLayout) {
    setLayout(next);
    writeSkillsLayout(next);
  }
  const selectedId = skillId ?? (isCardLayout || phone ? null : skillsQuery.data?.skills[0]?.id ?? null);
  const [query, setQuery] = useState("");
  const [visibilityFilter, setVisibilityFilter] = useState<SkillVisibility | "all">("all");
  const [sourceFilter, setSourceFilter] = useState<SkillSource | "all">("all");
  const [activeGroupKey, setActiveGroupKey] = useState<string | null>(null);
  const [groupExpansion, setGroupExpansion] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const skillGroups = useMemo(() => groupSkills(skillsQuery.data?.skills ?? []), [skillsQuery.data]);
  const selectedGroupKey = skillGroups.find((group) => group.skills.some((item) => item.id === selectedId))?.key;
  const searching = Boolean(query.trim());
  const selectionKey = selectedGroupKey ? `${selectedGroupKey}:${selectedId}` : null;
  useKeyChange(selectionKey, () => {
    if (selectedGroupKey && !searching) setGroupExpansion((current) => new Map(current).set(selectedGroupKey, true));
  }, { from: null });

  const detailQuery = useSkill(selectedId);
  const [mode, setMode] = useState<CreateMode | null>(null);
  const [sharing, setSharing] = useState(false);
  const [previewTarget, setPreviewTarget] = useState<{ skillId: string; fallbackTitle: string; initialPath: string } | null>(null);
  const [busy, setBusy] = useState(false);
  // Publish has the drawer's own busy state; a re-import runs from the
  // detail pane, so it needs its own flag to show progress there.
  const [publishing, setPublishing] = useState(false);
  const [reimporting, setReimporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [repositoryResult, setRepositoryResult] = useState<SkillRepositoryImportResult | null>(null);
  const uploadRequest = useRef({ draft: 0, revision: 0 });
  // Publication drafts must not overwrite the selected skill's metadata editor.
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const patchDraft = (patch: Partial<SkillDraft>) =>
    setDraft((current) => ({ ...current, ...patch }));
  const [displayName, setDisplayName] = useState("");
  const [description, setDescription] = useState("");
  const [visibility, setVisibility] = useState<SkillVisibility>("private");
  const [revisionFiles, setRevisionFiles] = useState<SkillFileInput[]>([]);
  const [revisionNote, setRevisionNote] = useState("");
  const skill = detailQuery.data;
  const loadShareTargets = sharing && Boolean(skill);
  const shareAgents = useUserAgents(currentUser.userId, false, loadShareTargets);
  const shareTeams = useTeams(currentUser.userId, false, loadShareTargets);
  const olderRevisions = useOlderSkillRevisions(selectedId, skill?.nextRevisionBefore);
  const canLoadOlderRevisions = Boolean(skill?.nextRevisionBefore)
    && (!olderRevisions.data || olderRevisions.hasNextPage);
  const errorText = (value: unknown) => {
    const code = value && typeof value === "object" && "code" in value && typeof value.code === "string"
      ? value.code
      : value instanceof Error ? value.message : "unknown";
    return t(`skills.errors.${code}`, { defaultValue: t("skills.errors.unknown") });
  };
  const owned = skill?.ownerUserId === currentUser.userId;
  useEffect(() => () => {
    uploadRequest.current.draft++;
    uploadRequest.current.revision++;
  }, []);
  useKeyChange(selectedId, () => {
    setRevisionFiles([]);
    setRevisionNote("");
    setPreviewTarget(null);
    setError(null);
  });
  useEffect(() => {
    uploadRequest.current.revision++;
  }, [selectedId]);
  async function readBundle(list: FileList, target: "draft" | "revision") {
    const request = ++uploadRequest.current[target];
    const setFiles = (files: SkillFileInput[]) => target === "draft"
      ? patchDraft({ files }) : setRevisionFiles(files);
    setFiles([]);
    setError(null);
    try {
      const files = await encodeFiles(list);
      if (request === uploadRequest.current[target]) setFiles(files);
    } catch (error) {
      if (request === uploadRequest.current[target]) setError(errorText(error));
    }
  }
  useKeyChange(skill, (next) => {
    if (!next) return;
    setDisplayName(next.displayName);
    setDescription(next.description);
    setVisibility(next.visibility);
  }, { from: undefined });
  async function refresh() {
    await queryClient.invalidateQueries({ queryKey: [SKILLS_QUERY_KEY] });
  }
  function openCreate() {
    setRepositoryResult(null);
    setDraft(EMPTY_DRAFT);
    setError(null);
    setMode("upload");
  }
  function resetCreate() {
    setRepositoryResult(null);
    uploadRequest.current.draft++;
    setMode(null);
    setDraft(EMPTY_DRAFT);
    setError(null);
  }
  async function publish() {
    setBusy(true);
    setPublishing(true);
    setError(null);
    try {
      const shared = {
        name: draft.name,
        ...(draft.namespace ? { namespace: draft.namespace } : {}),
        visibility: draft.visibility,
      };
      const created =
        mode === "github"
          ? await importSkill({ namespace: draft.namespace || undefined, visibility: draft.visibility, url: draft.url, ref: draft.ref, subpath: draft.subpath.trim() })
          : await createSkill({
              ...shared,
              source: "upload",
              files: draft.files,
            });
      if ("skills" in created) {
        setRepositoryResult(created);
        if (created.skills[0]) onSelectSkill(created.skills[0].id);
        await refresh();
      } else {
        resetCreate();
        onSelectSkill(created.id);
        await refresh();
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
      setPublishing(false);
    }
  }
  // Save waits for something to save, like every other settings form here
  // (the control panel's organization Save is disabled until its field is
  // dirty). Enabled at rest, it sat on the page as a live accent button beside
  // "Share" — a second primary with nothing to do.
  const metadataChanged = Boolean(skill) && (
    displayName !== skill?.displayName
    || description !== skill?.description
    || visibility !== skill?.visibility
  );
  async function saveMetadata() {
    if (!skill) return;
    setBusy(true);
    setError(null);
    try {
      await updateSkill(skill.id, { displayName, description, visibility });
      await refresh();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }
  async function addRevision() {
    if (!skill || !revisionFiles.length) return;
    setBusy(true);
    setError(null);
    try {
      await reviseSkill(skill.id, revisionFiles, revisionNote);
      setRevisionFiles([]);
      setRevisionNote("");
      await refresh();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }
  async function promoteRevision(revisionId: string) {
    if (!skill) return;
    setBusy(true);
    setError(null);
    try {
      await promoteSkillRevision(skill.id, revisionId);
      await refresh();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }
  async function remove() {
    if (!skill) return;
    const confirmed = await confirm({
      title: t("skills.delete_confirm", { name: skill.displayName }),
      confirmLabel: t("skills.delete_skill"),
      tone: "danger",
    });
    if (!confirmed) return;
    setBusy(true);
    try {
      await deleteSkill(skill.id);
      // Remove the cached roster entry before automatic selection can pick it again.
      await queryClient.cancelQueries({ queryKey: [SKILLS_QUERY_KEY], exact: true });
      queryClient.setQueryData<SkillsResponse>([SKILLS_QUERY_KEY], (current) => current
        ? { ...current, skills: current.skills.filter((item) => item.id !== skill.id) }
        : current);
      onSelectSkill(null);
      await refresh();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const skills = skillsQuery.data?.skills ?? [];
  const sourceLabelId = `${drawerId}-source`;
  const visibilityLabelId = `${drawerId}-visibility`;
  const editorVisibilityLabelId = `${drawerId}-editor-visibility`;
  const ungroupedLabel = t("skills.group_ungrouped");
  const visibleGroups = searchSkillGroups(skillGroups, query, ungroupedLabel);
  const cardVisibleGroups = filterSkillGroups(
    skillGroups,
    { query, visibility: visibilityFilter, source: sourceFilter },
    ungroupedLabel,
  );
  const drawerLayer = isCardLayout && Boolean(selectedId) ? 1 : 0;

  function openQuickPreview(item: SkillRecord) {
    setPreviewTarget({ skillId: item.id, fallbackTitle: item.displayName, initialPath: "SKILL.md" });
  }

  const headerActions = (
    <div className="skills-header-actions">
      <div className="view-toggle" role="group" aria-label={t("skills.view_label")}>
        <Button
          variant="ghost"
          type="button"
          className="view-toggle-btn"
          data-active={isCardLayout ? "true" : "false"}
          aria-pressed={isCardLayout}
          tooltip={t("skills.view_card")}
          onClick={() => changeLayout("card")}
        >
          <ViewGrid size={ICON.sm} aria-hidden="true" />
        </Button>
        <Button
          variant="ghost"
          type="button"
          className="view-toggle-btn"
          data-active={!isCardLayout ? "true" : "false"}
          aria-pressed={!isCardLayout}
          tooltip={t("skills.view_list")}
          onClick={() => changeLayout("list")}
        >
          <ViewList size={ICON.sm} aria-hidden="true" />
        </Button>
      </div>
      <Button
        variant="ghost"
        type="button"
        className="page-header-icon-action page-header-icon-action--primary"
        tooltip={t("skills.create_action")}
        onClick={openCreate}
      >
        <ActionAdd size={ICON.md} aria-hidden="true" />
      </Button>
    </div>
  );

  const skillDetailContent = skill ? (
    <>
      {!mode && error ? <Alert>{error}</Alert> : null}
      {skill.description ? <p className="skill-description">{skill.description}</p> : null}
      {/* One quiet meta line, not a stat band: three small counts do not
          earn display-size numerals between two hairlines. */}
      <p className="skill-meta tnum">
        {/* Where it came from and who can see it ride here, with the
            counts, rather than as a kicker over the name. */}
        <span>{t(`skills.source.${skill.source}`)}</span>
        <span>{t(`skills.visibility.${skill.visibility}`)}</span>
        <span title={t("skills.current_revision")}>v{skill.revisions[0]?.revision ?? 1}</span>
        <span>{t("skills.file_count", { count: skill.files.length })}</span>
        <span>{t("skills.granted_count", { count: skill.grantedAgentIds.length })}</span>
      </p>
      <section>
        <h3>{t("skills.bundle")}</h3>
        <ul className="skill-file-list">
          {skill.files.map((file) => (
            <li key={file.path}>
              <button
                type="button"
                className="skill-file-open"
                onClick={() => setPreviewTarget({ skillId: skill.id, fallbackTitle: skill.displayName, initialPath: file.path })}
              >
                <code>{file.path}</code>
              </button>
              <span>{t("skills.bytes", { count: file.bytes, value: file.bytes.toLocaleString(i18n.language) })}</span>
            </li>
          ))}
        </ul>
      </section>
      <section>
        <h3>{t("skills.revision_history")}</h3>
        {owned ? <p className="skill-muted">{t("skills.stable_delivery_note")}</p> : null}
        <ol className="skill-revisions">
          {[...skill.revisions, ...(olderRevisions.data?.pages.flatMap(page => page.revisions) ?? [])].map((revision) => (
            <li key={revision.id}>
              <strong>v{revision.revision}</strong>
              <span>{revision.note || t("skills.published_bundle")}</span>
              {/* The shared instant format ("Sep 23, 01:30 AM"), not a raw
                  numeric date: every other timestamp in the app reads
                  this way, and a bundle can take several revisions a day. */}
              <time className="tnum" dateTime={revision.createdAt}>
                {compactDate(revision.createdAt, i18n.language)}
              </time>
              {revision.id === skill.stableRevisionId ? (
                <small className="skill-muted">{t("skills.stable_revision")}</small>
              ) : owned ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  aria-label={t("skills.promote_revision_label", { revision: revision.revision })}
                  onClick={() => void promoteRevision(revision.id)}
                >
                  {t("skills.promote_revision")}
                </Button>
              ) : null}
            </li>
          ))}
        </ol>
        {olderRevisions.isError ? (
          <Alert>{t("skills.revision_history_load_failed")}</Alert>
        ) : null}
        {canLoadOlderRevisions ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            loading={olderRevisions.isFetching}
            onClick={() => void olderRevisions.fetchNextPage({ cancelRefetch: false })}
          >
            {t("skills.load_older_revisions")}
          </Button>
        ) : null}
      </section>
      {owned ? (
        <section className="skill-owner-tools">
          <h3>{t("skills.manage")}</h3>
          <div className="skill-metadata-fields">
            <Field label={t("skills.display_name")} required>
              <Input
                required
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
              />
            </Field>
            <Field
              className="skill-visibility-field"
              label={t("skills.visibility_label")}
              labelId={editorVisibilityLabelId}
              wrapper="div"
              hint={t(`skills.visibility_hints.${visibility}`)}
            >
              <div
                className="adm-profile-segment"
                role="group"
                aria-labelledby={editorVisibilityLabelId}
              >
                {(["private", "public"] as const).map((option) => (
                  <button
                    key={option}
                    type="button"
                    className="adm-profile-segment-btn"
                    data-active={visibility === option ? "true" : "false"}
                    aria-pressed={visibility === option}
                    onClick={() => setVisibility(option)}
                  >
                    {t(`skills.visibility.${option}`)}
                  </button>
                ))}
              </div>
            </Field>
            <Field className="skill-description-field" label={t("skills.description")} required>
              <Textarea
                required
                rows={2}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </Field>
          </div>
          {skill.source === "git" ? null : (
            <div className="skill-revision-fields">
              <Field
                label={t("skills.new_bundle")}
                optional={t("skills.optional")}
                hint={
                  revisionFiles.length
                    ? t("skills.files_ready", { count: revisionFiles.length })
                    : t("skills.select_directory")
                }
              >
                <input
                  key={skill.id}
                  type="file"
                  disabled={busy}
                  className="skill-file-input"
                  data-filled={revisionFiles.length ? "true" : undefined}
                  multiple
                  {...({ webkitdirectory: "" } as object)}
                  onChange={(e) =>
                    e.target.files &&
                    void readBundle(e.target.files, "revision")
                  }
                />
              </Field>
              <Field label={t("skills.revision_note")} optional={t("skills.optional")}>
                <Input
                  value={revisionNote}
                  onChange={(e) => setRevisionNote(e.target.value)}
                />
              </Field>
            </div>
          )}
          {/* Fields above, actions in one row below — the shape every
              other form in the app has. These used to be four stretched
              full-width buttons interleaved with the fields, so a
              920px-wide primary bar sat between two inputs. */}
          <footer className="skill-owner-actions">
            <Button
              variant="ghost"
              danger
              className="skill-owner-actions-leading"
              disabled={busy}
              onClick={() => void remove()}
            >
              {t("skills.delete_skill")}
            </Button>
            {skill.source === "git" ? (
              <Button
                variant="outline"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  setReimporting(true);
                  try {
                    await reimportSkill(skill.id);
                    await refresh();
                  } finally {
                    setBusy(false);
                    setReimporting(false);
                  }
                }}
              >
                {t("skills.reimport")}
              </Button>
            ) : (
              <Button
                variant="outline"
                disabled={busy || !revisionFiles.length}
                onClick={() => void addRevision()}
              >
                {t("skills.publish_revision")}
              </Button>
            )}
            <Button
              disabled={busy || !metadataChanged || !displayName.trim() || !description.trim()}
              onClick={() => void saveMetadata()}
            >
              {t("skills.save_details")}
            </Button>
          </footer>
          {reimporting ? <SkillImportProgress kind="reimport" /> : null}
        </section>
      ) : null}
    </>
  ) : null;

  /* The landing frame is the roster frame every other rail route uses: a
     <PageHeader> over the list inside the rail, not a full-width banner above
     both columns, and the shared zero-data surface instead of a local dashed
     card. The create affordance is the ghost plus the projects, threads and
     agents rails all carry. */
  return (
    // A section, not a <main>: this renders inside the shell's <main>, and a
    // nested second main landmark is one screen readers cannot disambiguate.
    <section
      className="skills-page"
      id="skills-panel"
      aria-label={t("skills.title")}
      data-layout={layout}
      data-view={skills.length ? "list" : "empty"}
      data-phone-pane={!isCardLayout && phone ? (selectedId ? "detail" : "list") : undefined}
    >
      {isCardLayout ? (
        <SkillsCardExplorer
          totalSkillsCount={skills.length}
          allGroups={skillGroups}
          visibleGroups={cardVisibleGroups}
          activeGroupKey={activeGroupKey}
          onActiveGroupChange={setActiveGroupKey}
          query={query}
          onQueryChange={setQuery}
          visibilityFilter={visibilityFilter}
          onVisibilityFilterChange={setVisibilityFilter}
          sourceFilter={sourceFilter}
          onSourceFilterChange={setSourceFilter}
          selectedSkillId={selectedId}
          onSelectSkill={(id) => onSelectSkill(id)}
          onQuickPreview={openQuickPreview}
          onOpenCreate={openCreate}
          onRetryLoad={() => void skillsQuery.refetch()}
          isLoading={skillsQuery.isLoading}
          loadError={skillsQuery.error ? errorText(skillsQuery.error) : null}
          ungroupedLabel={ungroupedLabel}
          headerActions={headerActions}
        />
      ) : (
      <>
      <nav className="skills-list" aria-label={t("skills.library_label")}>
        {/* The library rail heads the page the way the agent and team
            rosters head theirs — title and count, with the record pane
            beside it. The skill detail's eyebrow below is record metadata
            (source · visibility), not surface identity. */}
        <PageHeader
          title={t("skills.title")}
          count={t("skills.count", { count: skills.length })}
          titleAs="h2"
          titleVariant="title"
          topbarActions={phone && selectedId ? "inactive" : true}
          actions={headerActions}
        />

        {/* The shared filter band every list rail carries (inputs.css). The
            library rail shipped without one, so it was the only roster of the
            four that could not be searched — and the only one whose header sat
            straight on its list. */}
        <div className="list-filter-bar">
          <SearchInput
            className="list-filter-search"
            iconSize={ICON.sm}
            label={t("skills.search_label")}
            name="skills-query"
            value={query}
            placeholder={t("skills.search_placeholder")}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>

        {skillsQuery.isLoading ? (
          <ListSkeleton label={t("skills.loading")} />
        ) : skillsQuery.error ? (
          <RelayEmptyState feature="skills"
            title={t("skills.load_failed")}
            body={errorText(skillsQuery.error)}
            actions={
              <Button type="button" variant="outline" onClick={() => void skillsQuery.refetch()}>
                {t("skills.try_again")}
              </Button>
            }
          />
        ) : !visibleGroups.length ? (
          /* Same split the agent and team rosters make: a library with nothing
             in it offers the create action, a library filtered down to nothing
             does not — the fix there is to change the search, not to publish. */
          <RelayEmptyState feature="skills"
            title={skills.length ? t("skills.empty_filtered_title") : t("skills.empty_title")}
            body={skills.length ? t("skills.empty_filtered_body") : t("skills.empty_body")}
            actions={
              skills.length ? undefined : (
                <Button type="button" variant="outline" onClick={openCreate}>
                  {t("skills.create_action")}
                </Button>
              )
            }
          />
        ) : (
          <div className="skills-roster-groups">
            {visibleGroups.map((group) => {
              const label = group.label ?? ungroupedLabel;
              const expanded = searching || (groupExpansion.get(group.key) ?? skillGroups.length === 1);
              const listId = `${drawerId}-group-${group.key}`;
              const groupLabel = (
                <>
                  <span className="skills-roster-group-name" translate={group.label ? "no" : undefined} title={label}>{label}</span>
                  {group.qualifier ? (
                    <span className="skills-roster-group-repo" translate="no" title={group.qualifier}>{group.qualifier}</span>
                  ) : null}
                  <span className="skills-roster-group-count tnum">{group.skills.length}</span>
                </>
              );
              return (
                <div key={group.key} className="skills-roster-group">
                  <h3 className="skills-roster-group-heading" data-current={group.key === selectedGroupKey || undefined}>
                    {searching ? (
                      <span className="skills-roster-group-label">{groupLabel}</span>
                    ) : (
                      <button
                        type="button"
                        className="skills-roster-group-label"
                        aria-expanded={expanded}
                        aria-controls={listId}
                        onClick={() => setGroupExpansion((current) => new Map(current).set(group.key, !expanded))}
                      >
                        <DisclosureChevron className="skills-roster-group-chevron" size={ICON.xs} aria-hidden="true" />
                        {groupLabel}
                      </button>
                    )}
                  </h3>
                  <ul
                    id={listId}
                    className="skills-roster-list"
                    data-density="compact"
                    aria-label={group.qualifier ? `${label} · ${group.qualifier}` : label}
                    hidden={!expanded}
                  >
                    {expanded && group.skills.map((item) => (
                      <li
                        key={item.id}
                        className="skills-roster-row rail-row"
                        data-selected={selectedId === item.id ? "true" : "false"}
                      >
                        <Button
                          variant="ghost"
                          type="button"
                          className="skills-roster-row-select"
                          aria-current={selectedId === item.id ? "page" : undefined}
                          onClick={() => onSelectSkill(item.id)}
                        >
                          <span className="skills-roster-row-name">{item.displayName}</span>
                          <span className="skills-roster-row-meta">
                            {t(`skills.visibility.${item.visibility}`)} · {t("skills.granted_count", { count: item.grantedAgentCount ?? 0 })}
                          </span>
                        </Button>
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </div>
        )}
        <ListRailResizeHandle />
      </nav>
      <section className="skill-detail">
        {phone && selectedId ? (
          <MobileTopbarBack label={t("skills.title")} onBack={() => onSelectSkill(null)} fallback={null} />
        ) : null}
        {detailQuery.isLoading ? (
          <DetailSkeleton label={t("skills.loading_detail")} />
        ) : detailQuery.error ? (
          <p className="route-loading" role="alert">
            {/* A skill is addressable now, so a stale link lands here: say it
                is gone rather than reporting a failed import. */}
            {detailQuery.error instanceof RelayApiError && detailQuery.error.status === 404
              ? t("skills.not_found")
              : errorText(detailQuery.error)}
          </p>
        ) : skill ? (
          <>
            {/* One header vocabulary for the whole route: the record variant a
                detail pane under a roster takes, demoted to h2 so the rail's
                title stays the page's only h1. */}
            <PageHeader
              title={skill.displayName}
              topbarTitle={skill.displayName}
              /* The slug rides beside the name rather than under it: a third
                 line made this the one header in the surface that could not
                 sit on the shared header step (section-rail.css). */
              count={<span className="skill-code">{skill.slug}</span>}
              titleVariant="record"
              titleAs="h2"
              actions={
                <Button type="button" variant="outline" onClick={() => setSharing(true)}>
                  {t("skills.share")}
                </Button>
              }
            />
            <div className="skill-detail-body">
              {skillDetailContent}
            </div>
          </>
        ) : null}
      </section>
      </>
      )}
      {isCardLayout && selectedId ? (
        <Drawer
          open
          onClose={() => onSelectSkill(null)}
          title={skill?.displayName ?? t("skills.loading_detail")}
          titleVariant="record"
          subtitle={skill?.slug}
          subtitleMono
          width="detail"
          closeLabel={t("skills.close")}
          bodyClassName="skill-detail-drawer-body"
          footer={
            skill ? (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => setPreviewTarget({ skillId: skill.id, fallbackTitle: skill.displayName, initialPath: "SKILL.md" })}
                >
                  {t("skills.preview_skill_md")}
                </Button>
                <Button type="button" variant="outline" onClick={() => setSharing(true)}>
                  {t("skills.share")}
                </Button>
              </>
            ) : undefined
          }
        >
          {detailQuery.isLoading ? (
            <DetailSkeleton label={t("skills.loading_detail")} />
          ) : detailQuery.error ? (
            <p className="route-loading" role="alert">
              {detailQuery.error instanceof RelayApiError && detailQuery.error.status === 404
                ? t("skills.not_found")
                : errorText(detailQuery.error)}
            </p>
          ) : skill ? (
            <div className="skill-detail-body skill-detail-body--drawer">
              {skillDetailContent}
            </div>
          ) : null}
        </Drawer>
      ) : null}
      {mode ? (
        <Drawer
          open
          onClose={() => { if (!busy) resetCreate(); }}
          title={t("skills.publish_title")}
          subtitle={t("skills.publish_subtitle")}
          width="form"
          closeLabel={t("skills.close")}
          bodyClassName="skill-drawer"
          footer={
            repositoryResult ? (
              <Button size="cta" onClick={resetCreate} disabled={busy}>{t("skills.close")}</Button>
            ) : (
              <>
                <Button size="cta" variant="ghost" disabled={busy} onClick={resetCreate}>
                  {t("skills.cancel")}
                </Button>
                <Button
                  size="cta"
                  disabled={
                    busy ||
                    (mode === "upload" && !draft.name.trim()) ||
                    (mode === "upload" && !draft.files.length) ||
                    (mode === "github" && !draft.url)
                  }
                  onClick={() => void publish()}
                >
                  {busy ? t("skills.publishing") : t("skills.publish")}
                </Button>
              </>
            )
          }
        >
            {repositoryResult ? (
              <div className="skill-import-results">
                <p role="status">{t("skills.imported_count", { count: repositoryResult.skills.length })}</p>
                <ul className="skill-file-list">
                  {repositoryResult.skills.map((item) => <li key={item.id}>{item.displayName}</li>)}
                </ul>
                {repositoryResult.failed.length ? (
                  <>
                    <h3>{t("skills.import_failed_count", { count: repositoryResult.failed.length })}</h3>
                    <ul className="skill-file-list">
                      {repositoryResult.failed.map((item) => (
                        <li key={item.subpath}>
                          <code>{item.subpath || "/"}</code>
                          <span>{t(`skills.errors.${item.code}`, { defaultValue: t("skills.errors.unknown") })}</span>
                        </li>
                      ))}
                    </ul>
                  </>
                ) : null}
              </div>
            ) : <>
            <Field
              label={t("skills.source_label")}
              labelId={sourceLabelId}
              wrapper="div"
              hint={t(`skills.source_hints.${mode}`)}
            >
              <ChoiceGroup<"upload" | "github">
                name="skill-source"
                aria-labelledby={sourceLabelId}
                value={mode}
                disabled={busy}
                onValueChange={(option) => {
                  uploadRequest.current.draft++;
                  patchDraft({ files: [] });
                  setError(null);
                  setMode(option);
                }}
                options={(["upload", "github"] as const).map((option) => ({
                  value: option,
                  label: t(SOURCE_LABELS[option]),
                }))}
              />
            </Field>
            {mode === "upload" ? <Field label={t("skills.skill_name")} required hint={t("skills.skill_name_hint")}>
              <Input
                data-modal-initial-focus
                required
                autoComplete="off"
                spellCheck={false}
                value={draft.name}
                onChange={(e) => patchDraft({ name: e.target.value })}
                placeholder="release-notes"
              />
            </Field> : <p className="skill-muted">{t("skills.git_names_note")}</p>}
            <Field
              label={t("skills.namespace")}
              optional={t("skills.optional")}
              hint={t("skills.namespace_hint")}
            >
              <Input
                autoComplete="off"
                spellCheck={false}
                value={draft.namespace}
                onChange={(e) => patchDraft({ namespace: e.target.value })}
                placeholder="acme"
              />
            </Field>
            {mode === "upload" ? (
              <Field
                label={t("skills.bundle_directory")}
                required
                hint={
                  draft.files.length
                    ? t("skills.files_ready", { count: draft.files.length })
                    : t("skills.select_directory")
                }
              >
                <input
                  type="file"
                  disabled={busy}
                  className="skill-file-input"
                  data-filled={draft.files.length ? "true" : undefined}
                  required
                  multiple
                  {...({ webkitdirectory: "" } as object)}
                  onChange={(e) =>
                    e.target.files &&
                    void readBundle(e.target.files, "draft")
                  }
                />
              </Field>
            ) : (
              <>
                <Field label={t("skills.repository_url")} required>
                  <Input
                    required
                    autoComplete="off"
                    spellCheck={false}
                    value={draft.url}
                    onChange={(e) => patchDraft({ url: e.target.value })}
                    placeholder="https://github.com/org/repo"
                  />
                </Field>
                <div className="skill-field-row">
                  <Field label={t("skills.git_ref")} optional={t("skills.optional")}>
                    <Input
                      autoComplete="off"
                      spellCheck={false}
                      value={draft.ref}
                      onChange={(e) => patchDraft({ ref: e.target.value })}
                    />
                  </Field>
                  <Field label={t("skills.subpath")} optional={t("skills.optional")} hint={t("skills.subpath_hint")}>
                    <Input
                      autoComplete="off"
                      spellCheck={false}
                      value={draft.subpath}
                      onChange={(e) => patchDraft({ subpath: e.target.value })}
                      placeholder="skills/my-skill"
                    />
                  </Field>
                </div>
              </>
            )}
            <Field
              label={t("skills.visibility_label")}
              labelId={visibilityLabelId}
              wrapper="div"
              hint={t(`skills.visibility_hints.${draft.visibility}`)}
            >
              <ChoiceGroup<SkillVisibility>
                name="skill-visibility"
                aria-labelledby={visibilityLabelId}
                value={draft.visibility}
                disabled={busy}
                onValueChange={(option) => patchDraft({ visibility: option })}
                options={(["private", "public"] as const).map((option) => ({
                  value: option,
                  label: t(`skills.visibility.${option}`),
                }))}
              />
            </Field>
            {publishing ? <SkillImportProgress kind={mode} /> : null}
            {error ? <Alert>{error}</Alert> : null}
            </>}
        </Drawer>
      ) : null}
      {previewTarget ? (
        <SkillPreviewDrawer
          skillId={previewTarget.skillId}
          fallbackTitle={previewTarget.fallbackTitle}
          channel="latest"
          initialPath={previewTarget.initialPath}
          layer={drawerLayer}
          onClose={() => setPreviewTarget(null)}
        />
      ) : null}
      {sharing && skill ? (
        <ShareSkillDrawer
          skill={skill}
          agents={shareAgents.agents}
          teams={shareTeams.teams}
          targetsLoading={(shareAgents.isFetching && !shareAgents.isSuccess) || (shareTeams.isFetching && !shareTeams.isSuccess)}
          targetsLoadFailed={Boolean(shareAgents.error || shareTeams.error)}
          onRetryTargets={() => {
            if (shareAgents.error) void shareAgents.refetch();
            if (shareTeams.error) void shareTeams.refetch();
          }}
          userId={currentUser.userId}
          layer={drawerLayer}
          onClose={() => setSharing(false)}
        />
      ) : null}
    </section>
  );
}
