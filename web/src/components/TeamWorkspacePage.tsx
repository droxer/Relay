"use client";

import "../styles/features/workspace-profile.css";
import "../styles/features/teams.css";


import type { TeamMemberConfig, TeamMemberConfigPatch } from "../types";
import { DetailSkeleton } from "./DetailSkeleton";

import { useMemo, useRef, useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { timestampTitle } from "../lib/workspaceFormat";
import { deleteTeamProfileImage, selectTeamProfilePreset, updateTeamProfileImage } from "../api";
import { useTeamMemberChoices, useUserAgents } from "../hooks/useUserAgents";
import { useComputerOptions } from "../hooks/useComputerOptions";
import { useUpdateTeamMutation, useUpdateTeamMemberConfigMutation, useDeleteTeamMutation } from "../hooks/mutations/useTeamMutations";
import { teamRecordKey, TEAMS_QUERY_KEY } from "../hooks/useTeams";
import { useUnsavedChangesGuard } from "../hooks/useUnsavedChangesGuard";
import { useUrlSearchState } from "../hooks/useUrlSearchState";
import { useWorkspaceActivity } from "../hooks/useWorkspaceActivity";
import { teamAvailability } from "../lib/taskAssignment";
import { teamContractChanged, teamMutationInput } from "../lib/teamForm";
import type { AgentTeam, AgentTeamsResponse } from "../types";
import {
  ActionApprove,
  ActionCopy,
  ActionEdit,
  AdminDelete,
  ICON,
} from "./icons";
import { PageHeader } from "./PageHeader";
import { IdentityMark } from "./IdentityMark";
import { TeamMemberPicker, type TeamMembership } from "./TeamMemberPicker";
import { agentsForTeamComputer, membersOffComputer, teamComputerId } from "../lib/teamComputer";
import { TeamMemberCard } from "./TeamMemberCard";
import { ProfileImage } from "./ProfileImage";
import { ProfileImagePicker } from "./ProfileImagePicker";
import { ActivitiesSkeleton, WorkspaceActivities, WorkspaceError } from "./workspace/WorkspacePrimitives";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { RecordFact } from "./workspace/RecordBand";
import { RecordLayout } from "./workspace/RecordLayout";
import { StatusPill, TonePill } from "./StatusPill";
import { truncateId } from "../lib/adminHelpers";
import { formatRelativeTime } from "./admin/helpers";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { useDialogs } from "@/components/ui/DialogProvider";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { TeamWorkflowPreview } from "./workflow/TeamWorkflowPreview";
import { TeamWorkflowLibrary } from "./workflow/TeamWorkflowLibrary";
import type { WorkflowAgent } from "./workflow/WorkflowEditor";
import { isWorkflowTeam } from "../lib/workflowTeamDraft";
import { defaultWorkflowId, predefinedStyle, teamWorkflowPreviews } from "../lib/workflowSelection";

type TeamPageTab = "profile" | "activities";

const TEAM_PAGE_TABS: readonly TeamPageTab[] = ["profile", "activities"];

function parseTeamTab(value: string | null): TeamPageTab {
  return TEAM_PAGE_TABS.includes(value as TeamPageTab) ? value as TeamPageTab : "profile";
}

function TeamProfile({
  team,
  userId,
  computerId,
  members,
  workflowAgents,
  onDeleted,
}: {
  team: AgentTeam;
  userId?: string;
  computerId: string;
  members: AgentTeam["members"];
  workflowAgents: readonly WorkflowAgent[];
  onDeleted: () => void;
}) {
  const { t } = useTranslation();
  const { confirm } = useDialogs();
  const queryClient = useQueryClient();
  const updateTeamMutation = useUpdateTeamMutation();
  const updateTeamMemberConfigMutation = useUpdateTeamMemberConfigMutation();
  const deleteTeamMutation = useDeleteTeamMutation();
  const workflow = isWorkflowTeam(team);
  const [editing, setEditing] = useState(false);
  const roster = useTeamMemberChoices(team, editing && Boolean(userId));
  const agents = useMemo(() => roster.data?.agents ?? [], [roster.data]);
  const editingComputer = roster.data?.computerId ?? computerId;
  const [nameDraft, setNameDraft] = useState(team.name);
  const [memberIds, setMemberIds] = useState<string[]>(team.memberAgentIds);
  const [memberConfigs, setMemberConfigs] = useState<Record<string, TeamMemberConfig>>(team.memberConfigs ?? {});
  const [acceptanceCriteria, setAcceptanceCriteria] = useState<string[]>(team.acceptanceCriteria ?? []);
  const [leadId, setLeadId] = useState(team.leadAgentId ?? "");
  const workflowId = defaultWorkflowId(team);
  const style = predefinedStyle(workflowId);
  const [imageSaving, setImageSaving] = useState(false);
  // The one member card open for inline edit; the others lock until it closes.
  const [cardEditingId, setCardEditingId] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<"members" | "off_computer" | null>(null);
  const membersRef = useRef<HTMLFieldSetElement>(null);
  // The team lives on one computer, so a roster edit only offers the agents
  // placed there (plus current members, so a legacy split roster can be
  // trimmed rather than hidden).
  const computerAgents = useMemo(
    () => agentsForTeamComputer(agents, editingComputer, memberIds),
    [agents, editingComputer, memberIds],
  );
  const busy = updateTeamMutation.isPending || updateTeamMemberConfigMutation.isPending || deleteTeamMutation.isPending
    || imageSaving;
  const draftDirty = teamContractChanged(
    { memberConfigs, acceptanceCriteria },
    team,
    memberIds,
  )
    || leadId !== (team.leadAgentId ?? "")
    || memberIds.length !== team.memberAgentIds.length
    || memberIds.some((id) => !team.memberAgentIds.includes(id));
  const confirmDiscardChanges = useUnsavedChangesGuard(
    ((editing && draftDirty) || cardEditingId !== null) && !busy,
  );

  function applyTeamUpdate(updated: AgentTeam) {
    queryClient.setQueryData(teamRecordKey(userId, updated.id), { team: updated });
    queryClient.setQueriesData<AgentTeamsResponse>(
      { queryKey: [TEAMS_QUERY_KEY] },
      (current) => current
        ? { ...current, teams: current.teams.map((item) => {
          if (item.id !== updated.id) return item;
          return current.view === "summary"
            ? { ...item, profileImageUrl: updated.profileImageUrl, updatedAt: updated.updatedAt, version: updated.version }
            : updated;
        }) }
        : current,
    );
  }

  async function uploadImage(dataUrl: string) {
    setImageSaving(true);
    try {
      const result = await updateTeamProfileImage(team.id, dataUrl);
      applyTeamUpdate(result.team);
    } finally {
      setImageSaving(false);
    }
  }

  async function selectImagePreset(presetUrl: string) {
    setImageSaving(true);
    try {
      const result = await selectTeamProfilePreset(team.id, presetUrl);
      applyTeamUpdate(result.team);
    } finally {
      setImageSaving(false);
    }
  }

  async function removeImage() {
    setImageSaving(true);
    try {
      const result = await deleteTeamProfileImage(team.id);
      applyTeamUpdate(result.team);
    } finally {
      setImageSaving(false);
    }
  }

  function resetDraft() {
    setNameDraft(team.name);
    setMemberIds(team.memberAgentIds);
    setLeadId(team.leadAgentId ?? "");
    setMemberConfigs(team.memberConfigs ?? {});
    setAcceptanceCriteria(team.acceptanceCriteria ?? []);
    setValidationError(null);
  }

  async function startEditing() {
    // The canonical default write promotes a legacy definition atomically,
    // preserving its identity and existing Runs before roster editing.
    if (workflow) {
      try { await updateTeamMutation.mutateAsync({ teamId: team.id, input: { defaultWorkflowId: workflowId } }); }
      catch { return; }
    }
    resetDraft();
    setEditing(true);
  }

  async function cancelEditing() {
    if (!(await confirmDiscardChanges())) return;
    resetDraft();
    setEditing(false);
  }

  function changeMembership(next: TeamMembership) {
    setValidationError(null);
    setMemberIds(next.memberIds);
    setLeadId(next.leadId);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (memberIds.length === 0) {
      setValidationError("members");
      membersRef.current?.focus();
      return;
    }
    const offComputer = membersOffComputer(agents, editingComputer, memberIds);
    const rosterChanged = memberIds.length !== team.memberAgentIds.length
      || memberIds.some((id) => !team.memberAgentIds.includes(id));
    if (rosterChanged && offComputer.length > 0) {
      setValidationError("off_computer");
      membersRef.current?.focus();
      return;
    }
    setValidationError(null);
    try {
      await updateTeamMutation.mutateAsync({
        teamId: team.id,
        input: teamMutationInput({
          name: nameDraft.trim() || team.name,
          memberAgentIds: memberIds,
          // Pins a team saved before teams carried a computer, once its
          // whole roster is on one.
          ...(offComputer.length === 0 && editingComputer ? { computerId: editingComputer } : {}),
          memberConfigs, acceptanceCriteria,
          leadAgentId: leadId,
          defaultWorkflowId: workflowId,
          enabled: team.enabled,
        }),
      });
      setEditing(false);
    } catch {
      // The shared mutation handler announces the error and leaves the form editable.
    }
  }

  async function saveMemberConfig(agentId: string, fields: TeamMemberConfigPatch): Promise<boolean> {
    try {
      await updateTeamMemberConfigMutation.mutateAsync({ team, agentId, fields });
      return true;
    } catch {
      // The shared mutation handler announces the error; the card stays open.
      return false;
    }
  }

  async function remove() {
    if (!(await confirm({
      title: t("teams.delete_title", { name: team.name }),
      message: t("teams.delete_message", { name: team.name }),
      confirmLabel: t("teams.delete"),
      tone: "danger",
    }))) return;
    try {
      await deleteTeamMutation.mutateAsync(team.id);
      onDeleted();
    } catch {
      // The shared mutation handler announces the error and keeps the profile open.
    }
  }

  return (
    <div className="workspace-profile">
      {/* Unified dossier layout matching AgentProfilePanel: identity header on
          top, single document column beneath, and the persistent RecordLayout
          properties aside on the right across both Profile and Activities tabs. */}
      <div className="workspace-profile-panel workspace-profile-dossier agent-dossier">
        <div className="agent-dossier-identity">
          <div className="agent-dossier-portrait">
            <ProfileImagePicker
              imageUrl={team.profileImageUrl}
              name={team.name}
              fallback={<IdentityMark kind="team" />}
              editable
              disabled={busy}
              onUpload={uploadImage}
              onRemove={removeImage}
              presets={{ kind: "teams", onSelect: selectImagePreset }}
            />
          </div>
          <div className="agent-dossier-identity-copy flex flex-col gap-(--sp-1) min-w-0">
            <p className="primary-name m-0">{team.name}</p>
            <p className="agent-dossier-meta">
              {t("teams.members")}: <span className="tnum">{team.members.length}</span>
              {team.members.length > 0 ? ` · ${team.members.map((m) => m.displayName).join(", ")}` : ""}
            </p>
          </div>
        </div>
        <div className="workspace-dossier-doc">
          <form className="team-profile-inline-form adm-form" onSubmit={(event) => void save(event)}>
            <section aria-labelledby="team-profile-members">
              <div className="team-profile-section-head">
                <h2 id="team-profile-members" className="workspace-dossier-section-title section-caption">
                  {t("teams.members")}
                  {/* Count rides the label it counts. Parked on the far right
                      beside the pencil it was a numeral with no subject. */}
                  <span className="tnum">{editing ? memberIds.length : team.members.length}</span>
                </h2>
                <span className="team-profile-section-head-side inline-cluster meta-text">
                  {!editing && cardEditingId === null ? (
                    <Button type="button" variant="outline" size="dense" onClick={() => void startEditing()} disabled={busy}>
                      <ActionEdit size={ICON.sm} aria-hidden="true" />
                      {t("teams.edit")}
                    </Button>
                  ) : null}
                </span>
              </div>
              {editing ? (
                <>
                <Field label={t("teams.name")}>
                  <Input
                    name="team-name"
                    type="text"
                    autoComplete="off"
                    required
                    value={nameDraft}
                    onChange={(event) => setNameDraft(event.target.value)}
                    disabled={busy}
                  />
                </Field>
                {!roster.isSuccess && roster.error ? <div role="alert">
                  <p>{roster.error.message}</p>
                  <Button type="button" variant="outline" size="dense" onClick={() => void roster.refetch()}>{t("workspace.retry")}</Button>
                </div> : null}
                {!roster.isSuccess && !roster.error ? <DetailSkeleton variant="section" label={t("workspace.loading")} /> : null}
                <TeamMemberPicker
                  ref={membersRef}
                  agents={computerAgents}
                  memberConfigs={memberConfigs}
                  value={{ memberIds, leadId }}
                  onChange={changeMembership}
                  disabled={busy || !roster.isSuccess}
                  legendHidden
                  emptyHint={t("teams.computer_no_agents")}
                  error={validationError === "members"
                    ? t("teams.members_required")
                    : validationError === "off_computer"
                    ? t("teams.members_off_computer")
                    : undefined}
                  errorId="team-profile-members-error"
                />
                </>
              ) : (
                <div className="team-work-members team-profile-member-cards">
                  {members.map((member) => (
                    <TeamMemberCard
                      key={member.id}
                      member={member}
                      config={team.memberConfigs?.[member.id] ?? {}}
                      lead={member.id === team.leadAgentId}
                      canEdit={!workflow && !busy && (cardEditingId === null || cardEditingId === member.id)}
                      saving={updateTeamMemberConfigMutation.isPending && cardEditingId === member.id}
                      onEditingChange={(open) => setCardEditingId(open ? member.id : null)}
                      onSave={(next) => saveMemberConfig(member.id, next)}
                    />
                  ))}
                </div>
              )}
            </section>

            {editing ? (
              <>
                {!style ? <section className="collab-style-section grid gap-(--sp-3) min-w-0" aria-labelledby="team-profile-style">
                  <h2 id="team-profile-style" className="workspace-dossier-section-title section-caption">{t("workflow.default_workflow")}</h2>
                  <TeamWorkflowPreview team={team} workflowId={workflowId} members={memberIds.map((id) => ({
                    id, role: memberConfigs[id]?.role ?? agents.find((a) => a.id === id)?.defaultRole,
                    onRequest: memberConfigs[id]?.participation === "on_request",
                  }))} leadId={leadId} approval={team.humanApproval === true} nameOf={(id) => agents.find((a) => a.id === id)?.displayName ?? id}
                    imageOf={(id) => agents.find((a) => a.id === id)?.profileImageUrl} />
                </section> : null}
                <Field label={t("team_work.criteria")} hint={t("team_work.one_per_line")}>
                  <Textarea
                    rows={3}
                    value={acceptanceCriteria.join("\n")}
                    disabled={busy}
                    onChange={(event) => setAcceptanceCriteria(event.target.value.split("\n"))}
                  />
                </Field>
                <div className="team-profile-inline-actions">
                  {/* Delete sits on the far side of the spacer from Save, so
                      the two never share a click target's neighbourhood. */}
                  <Button type="button" variant="ghost" className="team-profile-delete" onClick={() => void remove()} loading={deleteTeamMutation.isPending} loadingLabel={t("teams.deleting")} disabled={updateTeamMutation.isPending || imageSaving}>
                    <AdminDelete size={ICON.sm} aria-hidden="true" />
                    {t("teams.delete")}
                  </Button>
                  <span className="team-profile-inline-actions-spacer" />
                  <Button type="button" variant="ghost" onClick={() => void cancelEditing()} disabled={busy}>
                    {t("dialog.cancel")}
                  </Button>
                  <Button type="submit" loading={updateTeamMutation.isPending} loadingLabel={t("admin.saving")} disabled={deleteTeamMutation.isPending || imageSaving}>
                    {t("teams.save")}
                  </Button>
                </div>
              </>
            ) : !style ? <section className="collab-style-section grid gap-(--sp-3) min-w-0" aria-labelledby="team-profile-style">
              {/* Same section grammar as Members: the style is part of the
                  team's document, not a loose form field under it. */}
              <h2 id="team-profile-style" className="workspace-dossier-section-title section-caption">{t("workflow.default_workflow")}</h2>
              <TeamWorkflowPreview team={team} workflowId={defaultWorkflowId(team)} members={team.members.map((member) => ({
                id: member.id, role: team.memberConfigs?.[member.id]?.role ?? member.defaultRole,
                onRequest: team.memberConfigs?.[member.id]?.participation === "on_request",
              }))} leadId={team.leadAgentId ?? undefined} approval={team.humanApproval === true}
                nameOf={(id) => team.members.find((member) => member.id === id)?.displayName ?? t("project.member_unavailable")}
                imageOf={(id) => team.members.find((member) => member.id === id)?.profileImageUrl} />
            </section> : null}
          </form>
          {!editing ? <TeamWorkflowLibrary team={team} agents={workflowAgents} userId={userId} /> : null}
        </div>
      </div>
    </div>
  );
}

export function TeamWorkspacePage({
  team,
  userId,
  onOpenThread,
  onDeleted,
}: {
  team: AgentTeam;
  userId?: string;
  onOpenThread: (sessionId: string) => void;
  onDeleted: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [copiedId, setCopiedId] = useState(false);
  async function handleCopyId() {
    try {
      await navigator.clipboard?.writeText(team.id);
      setCopiedId(true);
      window.setTimeout(() => setCopiedId(false), 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts; ID stays selectable.
    }
  }
  const [pageTab, setPageTab] = useUrlSearchState("tab", "profile" as TeamPageTab, parseTeamTab, (value) => value === "profile" ? null : value, "push");
  const briefQuery = useWorkspaceActivity({ teamId: team.id }, pageTab === "activities");
  const threadCount = briefQuery.data?.sessions.length ?? 0;
  const legacyMemberRouting = team.members.some(member => member.placements === undefined);
  const outsideWorkflowAgents = pageTab === "profile" && teamWorkflowPreviews(team).some(workflow =>
    workflow.workflowSteps.some(step => !team.memberAgentIds.includes(step.agentId)));
  const { agents } = useUserAgents(userId, false, legacyMemberRouting || outsideWorkflowAgents);
  const members = team.members.map(member => {
    if (member.placements !== undefined) return { ...member, placements: member.placements };
    const agent = agents.find(item => item.id === member.id);
    return { ...member, placements: agent?.placements ?? [], computerId: agent?.computerId ?? member.computerId };
  });
  const computerId = teamComputerId(team, members);
  const { options: computers } = useComputerOptions(team.ownerUserId, true);
  const computer = computers.find(option => option.computerId === computerId);
  const computerLabel = computer?.label || members.flatMap(member => member.placements)
    .find(placement => placement.computerId === computerId && placement.desiredState !== "removed")
    ?.nodeDisplayName || computerId;
  /* The record's properties, one list for both tabs: in the identity rail on
     Profile, in the record's right column on Activity. Availability leads —
     it is the fact you came to check; the id is a reference coordinate and
     trails. */
  const teamFacts: RecordFact[] = [
    {
      key: "availability",
      label: t("admin.v2.agent_availability_label"),
      value: !team.enabled
        ? <TonePill tone="neutral" label={t("teams.disabled")} />
        : <StatusPill value={teamAvailability(team)} />,
    },
    {
      key: "computer",
      label: t("teams.computer"),
      value: computerLabel ? (
        <span className="record-band-inline inline-flex items-center gap-(--sp-2) min-w-0" title={computerLabel}>
          <span className="truncate" translate="no">{computerLabel}</span>
        </span>
      ) : <span className="record-band-value--empty">—</span>,
    },
    {
      key: "created",
      label: t("workspace.band_created"),
      value: <time dateTime={team.createdAt} title={timestampTitle(team.createdAt, i18n.language)}>{formatRelativeTime(team.createdAt, t)}</time>,
    },
    {
      key: "updated",
      label: t("workspace.band_updated"),
      value: <time dateTime={team.updatedAt} title={timestampTitle(team.updatedAt, i18n.language)}>{formatRelativeTime(team.updatedAt, t)}</time>,
    },
    {
      key: "id",
      label: t("workspace.band_team_id"),
      value: (
        <span className="record-band-id-row inline-flex items-center gap-(--sp-2) min-w-0">
          <span className="record-band-id-text min-w-0 truncate">{truncateId(team.id)}</span>
          <button
            type="button"
            className="record-band-copy"
            data-copied={copiedId ? "true" : undefined}
            aria-label={copiedId ? t("admin.copied") : t("admin.copy")}
            title={copiedId ? t("admin.copied") : t("admin.copy")}
            onClick={() => void handleCopyId()}
          >
            {copiedId ? (
              <ActionApprove size={ICON.xs} aria-hidden="true" />
            ) : (
              <ActionCopy size={ICON.xs} aria-hidden="true" />
            )}
          </button>
        </span>
      ),
      technical: true,
      title: team.id,
    },
  ];

  const error = briefQuery.error instanceof Error ? briefQuery.error.message : briefQuery.error ? String(briefQuery.error) : "";
  return (
    <Tabs
      render={<section />}
      className="workspace-page team-workspace-page"
      aria-label={t("teams.profile_title", { name: team.name })}
      value={pageTab}
      onValueChange={(value) => setPageTab(value as TeamPageTab)}
    >
      <PageHeader
        title={(
          <span className="workspace-header-title">
            <span className="workspace-header-mark" aria-hidden="true">
              <ProfileImage
                src={team.profileImageUrl}
                alt=""
                fallback={<IdentityMark kind="team" />}
              />
            </span>
            {team.name}
          </span>
        )}
        topbarTitle={team.name}
        titleVariant="record"
        titleAs="h2"
        layout="stacked"
        toolbar={(
          <TabsList className="workspace-page-tabs" stripKey={pageTab} aria-label={t("teams.sections")}>
            {TEAM_PAGE_TABS.map((tab) => (
              <TabsTrigger
                key={tab}
                value={tab}
                className={`workspace-page-tab${pageTab === tab ? " is-active" : ""}`}
              >
                {tab === "profile" ? t("workspace.tab_profile") : t("workspace.tab_activities")}
                {tab === "activities" && threadCount > 0 ? (
                  <span className="workspace-page-tab-count tnum meta-text">{threadCount}{briefQuery.hasOlder ? "+" : ""}</span>
                ) : null}
              </TabsTrigger>
            ))}
          </TabsList>
        )}
      />

      {/* One persistent properties rail across both tabs so the layout never
          jumps between Profile and Activities. */}
      <RecordLayout facts={teamFacts} label={t("workspace.band_team_label")}>
      <div className="workspace-body">
        <TabsContent value="profile">
          <TeamProfile team={team} userId={userId} computerId={computerId} members={members}
            workflowAgents={outsideWorkflowAgents && agents.length ? agents : team.members} onDeleted={onDeleted} />
        </TabsContent>
        <TabsContent value="activities">
          {briefQuery.isLoading && !briefQuery.data ? (
            <ActivitiesSkeleton />
          ) : error || !briefQuery.data ? (
            <WorkspaceError
              message={error || t("workspace.load_failed")}
              onRetry={() => void briefQuery.refetch()}
            />
          ) : (
            <WorkspaceActivities
              brief={briefQuery.data}
              threadPagination={briefQuery}
              emptyMark={<IdentityMark kind="team" variant="bare" size={ICON.lg} />}
              onOpenThread={onOpenThread}
              agents={team.members}
            />
          )}
        </TabsContent>
      </div>
      </RecordLayout>
    </Tabs>
  );
}
