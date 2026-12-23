"use client";
import { useMemo, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { assignSkill, revokeSkill, revokeSkillAssignment } from "../api";
import type { AgentTeam, SkillAssignment, UserAgent, SkillDetail } from "../types";
import { USER_AGENT_RECORD_QUERY_KEY } from "../hooks/useUserAgents";
import { SKILLS_QUERY_KEY } from "../hooks/useSkills";
import { buildSkillAccessModel } from "../lib/skillAccess";
import { AgentRoleMeta } from "./RoleLevelBadge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Drawer } from "@/components/ui/Drawer";
import { useOptionalDialogs } from "@/components/ui/DialogProvider";
import { useTranslation } from "react-i18next";
import { RosterAgentMark, RosterTeamMark } from "./roster/RosterOption";

function TargetRow({
  checked,
  disabled,
  onToggle,
  label,
  meta,
  mark,
}: {
  checked: boolean;
  disabled: boolean;
  onToggle: () => void;
  label: string;
  meta?: ReactNode;
  /** The target's visual badge — an agent's or team's face. */
  mark?: ReactNode;
}) {
  return (
    <label className="skill-target" data-selected={checked ? "true" : undefined}>
      <Checkbox checked={checked} disabled={disabled} onCheckedChange={onToggle} />
      {mark}
      <span className="skill-target-name">{label}</span>
      {meta ? <span className="skill-target-meta meta-text flex-none">{meta}</span> : null}
    </label>
  );
}

export function ShareSkillDrawer({
  skill,
  agents,
  teams,
  targetsLoading,
  targetsLoadFailed,
  onRetryTargets,
  userId,
  layer = 0,
  onClose,
}: {
  skill: SkillDetail;
  agents: UserAgent[];
  teams: AgentTeam[];
  targetsLoading?: boolean;
  targetsLoadFailed?: boolean;
  onRetryTargets?: () => void;
  userId?: string;
  layer?: number;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const dialogs = useOptionalDialogs();
  const errorText = (value: unknown) => {
    const code = value && typeof value === "object" && "code" in value && typeof value.code === "string"
      ? value.code
      : value instanceof Error ? value.message : "unknown";
    return code === "unknown" ? t("skills.access_update_failed")
      : t(`skills.errors.${code}`, { defaultValue: t("skills.access_update_failed") });
  };
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmingOverrideId, setConfirmingOverrideId] = useState<string | null>(null);
  const targetTypes = {
    user: { targetType: "user" as const },
    team: { targetType: "team" as const },
    agent: { targetType: "agent" as const },
  };

  const access = useMemo(
    () => buildSkillAccessModel(skill, agents, teams, userId),
    [skill, agents, teams, userId],
  );
  const candidates = access.candidateAgents;
  const teamCandidates = access.candidateTeams;
  const scopeTarget = access.scopeTarget;
  const hasAllAgentsScope = access.hasAllAgentsAutoScope;

  const allCandidateAgentKeys = useMemo(
    () => candidates.map((agent) => `agent:${agent.id}`),
    [candidates],
  );
  const allCandidateAgentsSelected = allCandidateAgentKeys.length > 0
    && allCandidateAgentKeys.every((key) => selected.includes(key));
  function toggleAllCandidateAgents() {
    setSelected((current) => {
      if (allCandidateAgentsSelected) {
        const remove = new Set(allCandidateAgentKeys);
        return current.filter((key) => !remove.has(key));
      }
      const next = new Set(current);
      for (const key of allCandidateAgentKeys) next.add(key);
      return [...next];
    });
  }
  function toggle(id: string) {
    setSelected((value) =>
      value.includes(id) ? value.filter((item) => item !== id) : [...value, id],
    );
  }
  async function refresh() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: [SKILLS_QUERY_KEY] }),
      queryClient.invalidateQueries({ queryKey: [USER_AGENT_RECORD_QUERY_KEY] }),
    ]);
  }
  async function submit() {
    if (!selected.length) return;
    setBusy(true);
    setError(null);
    try {
      const results = await Promise.allSettled(selected.map((target) => {
        const separator = target.indexOf(":");
        const targetType = target.slice(0, separator) as "user" | "team" | "agent";
        const targetId = target.slice(separator + 1);
        return assignSkill(skill.id, { ...targetTypes[targetType], targetId, mode: "optional", pin: "stable", invocation: "implicit" });
      }));
      setSelected(selected.filter((_, index) => results[index]?.status === "rejected"));
      await refresh();
      const failure = results.find((result) => result.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
      onClose();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  }
  async function revoke(assignmentId: string) {
    setBusy(true);
    setError(null);
    try {
      await revokeSkillAssignment(skill.id, assignmentId);
      await refresh();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }
  async function revokeLegacy(agentId: string) {
    setBusy(true);
    setError(null);
    try {
      await revokeSkill(skill.id, agentId);
      await refresh();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }
  async function enableAutomaticAccess(assignment: SkillAssignment) {
    setBusy(true);
    setError(null);
    try {
      await assignSkill(skill.id, {
        targetType: assignment.targetType,
        targetId: assignment.targetId,
        mode: assignment.mode === "suggested" ? "optional" : assignment.mode,
        pin: assignment.pin,
        invocation: "implicit",
      });
      setConfirmingOverrideId(null);
      await refresh();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }
  async function removeManualOverride(assignment: SkillAssignment, targetLabel: string) {
    // Always warn about potentially restoring inherited automatic authorization,
    // because a broader org/team/user rule may not be visible to this caller.
    if (dialogs) {
      const confirmed = await dialogs.confirm({
        title: t("skills.remove_override_confirm_title", { name: targetLabel }),
        message: t("skills.remove_override_restore_inherited"),
        confirmLabel: t("skills.remove_override"),
        cancelLabel: t("skills.cancel"),
        tone: "danger",
      });
      if (!confirmed) return;
      await revoke(assignment.id);
      return;
    }
    if (confirmingOverrideId !== assignment.id) {
      setConfirmingOverrideId(assignment.id);
      return;
    }
    setConfirmingOverrideId(null);
    await revoke(assignment.id);
  }
  function resolveTargetDisplay(assignment: SkillAssignment) {
    const agent = assignment.targetType === "agent" ? access.ownAgentById.get(assignment.targetId) : undefined;
    const team = assignment.targetType === "team" ? access.ownTeamById.get(assignment.targetId) : undefined;
    const label = assignment.targetType === "user" && assignment.targetId === userId
      ? t("skills.all_current_future_agents")
      : assignment.targetType === "org"
        ? t("skills.org_scope_label")
        : agent?.displayName ?? team?.name ?? assignment.targetId;
    return { agent, team, label };
  }

  const hasOwnAutomaticTargets = access.ownAutomaticAssignments.length > 0 || access.legacyGrantedAgents.length > 0;
  const hasOtherTargets = access.otherAutomaticAssignments.length > 0 || access.otherManualOverrides.length > 0;
  const emptyCandidatesNote = access.enabledOwnAgents.length === 0
    ? t("skills.no_enabled_agents_hint")
    : access.allEnabledAgentsAutoGranted
      ? t("skills.all_agents_granted")
      : t("skills.no_additional_agent_candidates");

  return (
    <Drawer
      open
      onClose={onClose}
      titleVariant="record"
      title={skill.displayName}
      layer={layer}
      closeLabel={t("skills.close")}
      bodyClassName="skill-drawer adm-form"
      footer={
        <>
          {!selected.length ? (
            <p className="skill-muted skill-share-hint adm-form-actions-leading">
              {t("skills.select_target_required")}
            </p>
          ) : null}
          <Button size="cta" variant="ghost" onClick={onClose}>
            {t("skills.cancel")}
          </Button>
          <Button
            size="cta"
            disabled={busy || !selected.length}
            onClick={() => void submit()}
          >
            {busy
              ? t("skills.sharing")
              : selected.length
                ? t("skills.share_with_count", { count: selected.length })
                : t("skills.share")}
          </Button>
        </>
      }
    >
        <p className="skill-muted">
          {t("skills.share_delivery_note")}
        </p>
        {/* Scope, teams, and agents are one kind of choice — a target to
            toggle — so they share one quiet checklist row instead of outline
            chips for two of them and bordered cards for the third. Targets
            that already hold the skill or have a manual-only override leave
            the picker; automatic grants sit under My authorized targets and
            manual-only exceptions sit in their own section below. */}
        {scopeTarget ? (
          <section>
            <h3>{t("skills.user_scope")}</h3>
            <div className="skill-target-list">
              <TargetRow
                checked={selected.includes(scopeTarget)}
                disabled={busy}
                onToggle={() => toggle(scopeTarget)}
                label={t("skills.all_current_future_agents")}
              />
            </div>
          </section>
        ) : null}
        {teamCandidates.length ? (
          <section>
            <h3>{t("skills.teams")}</h3>
            <div className="skill-target-list">
              {teamCandidates.map((team) => (
                <TargetRow
                  key={team.id}
                  checked={selected.includes(`team:${team.id}`)}
                  disabled={busy}
                  onToggle={() => toggle(`team:${team.id}`)}
                  label={team.name}
                  mark={<RosterTeamMark team={team} />}
                  meta={t("skills.member_count", { count: team.memberAgentIds.length })}
                />
              ))}
            </div>
          </section>
        ) : null}
        <section>
          <div className="skill-drawer-section-head">
            <h3>{t("skills.agents")}</h3>
            {candidates.length > 1 ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={toggleAllCandidateAgents}
              >
                {allCandidateAgentsSelected
                  ? t("skills.deselect_all_agents")
                  : t("skills.select_all_agents")}
              </Button>
            ) : null}
          </div>
          {hasAllAgentsScope ? (
            <p className="skill-muted skill-drawer-inherited-note">
              {t("skills.all_agents_granted_note")}
            </p>
          ) : null}
          {candidates.length ? (
            <div className="skill-target-list">
              {candidates.map((agent) => (
                <TargetRow
                  key={agent.id}
                  checked={selected.includes(`agent:${agent.id}`)}
                  disabled={busy}
                  onToggle={() => toggle(`agent:${agent.id}`)}
                  label={agent.displayName}
                  mark={<RosterAgentMark agent={agent} />}
                  meta={agent.defaultRole || agent.roleLevel ? <AgentRoleMeta identity={agent} className="" /> : undefined}
                />
              ))}
            </div>
          ) : !targetsLoading && !targetsLoadFailed ? (
            <p className="skill-muted">
              {emptyCandidatesNote}
            </p>
          ) : null}
        </section>
        {targetsLoading ? <p className="skill-muted" role="status" aria-busy="true">{t("admin.loading")}</p> : null}
        {targetsLoadFailed ? <div role="alert">
          <p>{t("workspace.load_failed")}</p>
          <Button type="button" variant="outline" size="sm" onClick={onRetryTargets}>{t("workspace.retry")}</Button>
        </div> : null}
        {hasOwnAutomaticTargets ? (
          <section>
            <h3>{t("skills.my_granted")}</h3>
            <div className="skill-grant-list">
              {access.ownAutomaticAssignments.map((assignment) => {
                const { agent, team, label } = resolveTargetDisplay(assignment);
                const agentState = assignment.targetType === "agent"
                  ? access.agentStateById.get(assignment.targetId)
                  : undefined;
                const revokeLabel = agentState?.hasOverlappingSources
                  ? t("skills.remove_direct_assignment")
                  : t("skills.revoke");
                return (
                  <div key={assignment.id}>
                    <span className="skill-grant-target flex items-center gap-(--sp-3) min-w-0">
                      {agent ? <RosterAgentMark agent={agent} /> : team ? <RosterTeamMark team={team} /> : null}
                      <span translate={agent || team ? "no" : undefined}>{label}</span>
                    </span>
                    <Button
                      variant="ghost"
                      size="sm"
                      danger
                      disabled={busy}
                      onClick={() => void revoke(assignment.id)}
                    >
                      {revokeLabel}
                    </Button>
                  </div>
                );
              })}
              {access.legacyGrantedAgents.map((agent) => {
                const agentState = access.agentStateById.get(agent.id);
                const revokeLabel = agentState?.hasOverlappingSources
                  ? t("skills.remove_legacy_grant")
                  : t("skills.revoke");
                return (
                  <div key={`legacy:${agent.id}`}>
                    <span className="skill-grant-target flex items-center gap-(--sp-3) min-w-0">
                      <RosterAgentMark agent={agent} />
                      <span translate="no">{agent.displayName}</span>
                      <Badge variant="neutral" size="compact">{t("skills.legacy_grant_badge")}</Badge>
                    </span>
                    <Button
                      variant="ghost"
                      size="sm"
                      danger
                      disabled={busy}
                      onClick={() => void revokeLegacy(agent.id)}
                    >
                      {revokeLabel}
                    </Button>
                  </div>
                );
              })}
            </div>
          </section>
        ) : null}
        {access.ownManualOverrides.length ? (
          <section>
            <h3>{t("skills.manual_only_rules")}</h3>
            <div className="skill-grant-list">
              {access.ownManualOverrides.map((assignment) => {
                const { agent, team, label } = resolveTargetDisplay(assignment);
                const inlineConfirm = confirmingOverrideId === assignment.id;
                return (
                  <div key={assignment.id} className="skill-override-row">
                    <span className="skill-grant-target flex items-center gap-(--sp-3) min-w-0">
                      {agent ? <RosterAgentMark agent={agent} /> : team ? <RosterTeamMark team={team} /> : null}
                      <span translate={agent || team ? "no" : undefined}>{label}</span>
                      <Badge variant="neutral" size="compact">{t("skills.manual_only_badge")}</Badge>
                    </span>
                    <span className="skill-grant-actions">
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        onClick={() => void enableAutomaticAccess(assignment)}
                      >
                        {t("skills.enable_auto_access")}
                      </Button>
                      {inlineConfirm ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          onClick={() => setConfirmingOverrideId(null)}
                        >
                          {t("skills.cancel")}
                        </Button>
                      ) : null}
                      <Button
                        variant="ghost"
                        size="sm"
                        danger
                        disabled={busy}
                        onClick={() => void removeManualOverride(assignment, label)}
                      >
                        {t("skills.remove_override")}
                      </Button>
                    </span>
                    {inlineConfirm ? (
                      <p className="skill-muted skill-override-confirm-note" role="alert">
                        {t("skills.remove_override_restore_inherited")}
                      </p>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </section>
        ) : null}
        {hasOtherTargets ? (
          <section>
            <h3>{t("skills.other_users_granted")}</h3>
            <div className="skill-grant-list">
              {access.otherAutomaticAssignments.map((assignment) => (
                <div key={assignment.id}>
                  <span className="skill-grant-target flex items-center gap-(--sp-3) min-w-0">
                    <span className="skill-grant-scope meta-text flex-none">{t(`skills.assignment_scope.${assignment.targetType}`, { defaultValue: assignment.targetType })}</span>
                    <span className="skill-code" translate="no">{assignment.targetId}</span>
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    danger
                    disabled={busy}
                    onClick={() => void revoke(assignment.id)}
                  >
                    {t("skills.revoke")}
                  </Button>
                </div>
              ))}
              {access.otherManualOverrides.map((assignment) => {
                const inlineConfirm = confirmingOverrideId === assignment.id;
                return (
                  <div key={assignment.id} className="skill-override-row">
                    <span className="skill-grant-target flex items-center gap-(--sp-3) min-w-0">
                      <span className="skill-grant-scope meta-text flex-none">{t(`skills.assignment_scope.${assignment.targetType}`, { defaultValue: assignment.targetType })}</span>
                      <span className="skill-code" translate="no">{assignment.targetId}</span>
                      <Badge variant="neutral" size="compact">{t("skills.manual_only_badge")}</Badge>
                    </span>
                    <span className="skill-grant-actions">
                      {inlineConfirm ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          onClick={() => setConfirmingOverrideId(null)}
                        >
                          {t("skills.cancel")}
                        </Button>
                      ) : null}
                      <Button
                        variant="ghost"
                        size="sm"
                        danger
                        disabled={busy}
                        onClick={() => void removeManualOverride(assignment, assignment.targetId)}
                      >
                        {t("skills.remove_override")}
                      </Button>
                    </span>
                    {inlineConfirm ? (
                      <p className="skill-muted skill-override-confirm-note" role="alert">
                        {t("skills.remove_override_restore_inherited")}
                      </p>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </section>
        ) : null}
        {error ? (
          <p className="skill-error" role="alert">
            {error}
          </p>
        ) : null}
    </Drawer>
  );
}
