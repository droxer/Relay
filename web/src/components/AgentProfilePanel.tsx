"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  ActionToggle,
  AdminDelete,
  ICON,
} from "./icons";
import {
  deleteAgentPlacement,
  deleteAgentProfileImage,
  selectAgentProfilePreset,
  deleteOwnUserAgent,
  deleteUserAgent,
  getControlPanelAgent,
  updateAgentProfileImage,
  updateUserAgent,
  updateOwnUserAgent,
} from "../api";
import type { AgentPlacement, ControlPanelDaemonNodeRecord, UserAgent } from "../types";
import { useDialogs } from "@/components/ui/DialogProvider";
import { Button } from "@/components/ui/button";
import { ADMIN_AGENTS_KEY } from "../lib/adminHelpers";
import { USER_AGENT_RECORD_QUERY_KEY, USER_AGENTS_QUERY_KEY } from "../hooks/useUserAgents";
import { TEAMS_QUERY_KEY } from "../hooks/useTeams";
import { formatRelativeTime } from "./admin/helpers";
import { IdentityMark } from "./IdentityMark";
import { AgentSkillPicker } from "./agents/AgentSkillPicker";
import { useAgentSkillDraft } from "../hooks/useAgentSkillDraft";
import { AgentProfileEditor } from "./AgentProfileEditor";
import { AgentDelegationSettings } from "./AgentDelegationSettings";
import { PlacementList } from "./PlacementList";
import { describeAgentPlacements, placementRuntimeNodeId } from "../lib/agentPlacements";
import { AgentRoleMeta } from "./RoleLevelBadge";
import { ProfileImagePicker } from "./ProfileImagePicker";
import { Alert } from "@/components/ui/alert";
import { profileDraftDirty, profileDraftOf, profileDraftPatch, type AgentProfileDraft } from "../lib/agentProfileDraft.ts";

interface AgentProfilePanelProps {
  agent: UserAgent;
  nodes?: ControlPanelDaemonNodeRecord[];
  canManage?: boolean;
  canEditMeta?: boolean;
  onAgentUpdated?: (agent: UserAgent) => void;
  onAgentDeleted?: (agentId: string) => void;
  /** Reports unsaved profile drafts so parents can guard navigation. */
  onDirtyChange?: (dirty: boolean) => void;
}

export function AgentProfilePanel({
  agent,
  nodes = [],
  canManage = false,
  canEditMeta = false,
  onAgentUpdated,
  onAgentDeleted,
  onDirtyChange,
}: AgentProfilePanelProps) {
  const { t } = useTranslation();
  const { confirm } = useDialogs();
  const queryClient = useQueryClient();
  const canEditProfile = canManage || canEditMeta;
  const savedDraft = profileDraftOf(agent);

  const [editingProfile, setEditingProfile] = useState(false);
  const [draft, setDraft] = useState<AgentProfileDraft>(savedDraft);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingPlacementId, setPendingPlacementId] = useState<string | null>(null);

  const skills = useAgentSkillDraft(dirty => onDirtyChange?.(dirty || profileDraftDirty(savedDraft, draft)));
  const dirtyDraft = editingProfile && (skills.dirty || profileDraftDirty(savedDraft, draft));
  const dirtyDraftRef = useRef(false);
  useLayoutEffect(() => { dirtyDraftRef.current = dirtyDraft; }, [dirtyDraft]);

  function changeDraft(next: AgentProfileDraft) {
    setDraft(next);
    onDirtyChange?.(skills.dirty || profileDraftDirty(savedDraft, next));
  }

  const previousAgentIdRef = useRef(agent.id);
  useEffect(() => {
    if (previousAgentIdRef.current === agent.id) return;
    const hadDirtyDraft = dirtyDraftRef.current;
    previousAgentIdRef.current = agent.id;
    const resetEditingState = () => {
      setEditingProfile(false);
      onDirtyChange?.(false);
      setError(null);
      setSaving(false);
      setPendingPlacementId(null);
    };
    // Hold the draft until the owner confirms the discard — switching rows
    // must not silently drop an unsaved profile edit.
    if (!hadDirtyDraft) {
      resetEditingState();
      return;
    }
    void confirm({
      title: t("unsaved.title"),
      message: t("unsaved.message"),
      confirmLabel: t("unsaved.confirm"),
      cancelLabel: t("dialog.cancel"),
      tone: "danger",
    }).then((ok) => {
      if (ok) resetEditingState();
    });
  }, [agent.id, confirm, t, onDirtyChange]);

  function patchAgent(patch: Parameters<typeof updateOwnUserAgent>[1]) {
    return canManage ? updateUserAgent(agent.id, patch) : updateOwnUserAgent(agent.id, patch);
  }

  /* The agent lists an edit or delete actually changes, and nothing else.
     Invalidated rather than patched from the response: the lists resolve
     node-reported fields (availability, models, skills, binding status) on
     read, which the PATCH responses do not all carry. Teams embed member
     identity and availability, so they refresh when those fields change. */
  function invalidateAgentLists(refreshTeams = true) {
    void queryClient.invalidateQueries({ queryKey: ADMIN_AGENTS_KEY, exact: true });
    // Roster rows and any cached searches reflect identity changes.
    void queryClient.invalidateQueries({ queryKey: [USER_AGENTS_QUERY_KEY] });
    if (refreshTeams) void queryClient.invalidateQueries({ queryKey: [TEAMS_QUERY_KEY] });
  }

  function applyAgentUpdate(updated: UserAgent) {
    queryClient.setQueryData(["admin", "agent", updated.id], { agent: updated });
    if (!canManage) {
      const queryKey = [USER_AGENT_RECORD_QUERY_KEY, updated.id];
      void queryClient.cancelQueries({ queryKey, exact: true });
      queryClient.setQueryData(queryKey, { agent: updated });
    }
    invalidateAgentLists(updated.displayName !== agent.displayName || updated.profileImageUrl !== agent.profileImageUrl
      || updated.enabled !== agent.enabled || updated.defaultRole !== agent.defaultRole
      || (updated.roleLevel ?? null) !== (agent.roleLevel ?? null) || updated.availability !== agent.availability);
    onAgentUpdated?.(updated);
  }

  function startEditProfile() {
    skills.reset();
    setDraft(savedDraft);
    setEditingProfile(true);
    onDirtyChange?.(false);
    setError(null);
  }

  async function handleProfileSave() {
    const patch = profileDraftPatch(savedDraft, draft);
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      if (Object.keys(patch).length) {
        const result = await patchAgent(patch);
        if (!result) return;
        applyAgentUpdate(result.agent);
        setDraft(profileDraftOf(result.agent));
      }
      try {
        await skills.save(agent.id);
      } catch {
        setError(t("skills.profile_failed"));
        return;
      }
      setEditingProfile(false);
      onDirtyChange?.(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleToggleEnabled() {
    setSaving(true);
    setError(null);
    try {
      const result = await updateUserAgent(agent.id, { enabled: !agent.enabled });
      if (!result) return;
      applyAgentUpdate(result.agent);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleImageUpload(dataUrl: string) {
    setSaving(true);
    setError(null);
    try {
      const result = await updateAgentProfileImage(agent.id, dataUrl);
      applyAgentUpdate(result.agent);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      throw err;
    } finally {
      setSaving(false);
    }
  }

  async function handleImagePreset(presetUrl: string) {
    setSaving(true);
    setError(null);
    try {
      const result = await selectAgentProfilePreset(agent.id, presetUrl);
      applyAgentUpdate(result.agent);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      throw err;
    } finally {
      setSaving(false);
    }
  }

  async function handleImageRemove() {
    setSaving(true);
    setError(null);
    try {
      const result = await deleteAgentProfileImage(agent.id);
      applyAgentUpdate(result.agent);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      throw err;
    } finally {
      setSaving(false);
    }
  }

  async function handleDeleteAgent() {
    const ok = await confirm({
      title: t("admin.v2.delete_agent_confirm", { name: agent.displayName }),
      message: t("admin.v2.delete_agent_message"),
      confirmLabel: t("admin.v2.delete_agent"),
      tone: "danger",
    });
    if (!ok) return;
    setSaving(true);
    setError(null);
    try {
      await (canManage ? deleteUserAgent(agent.id) : deleteOwnUserAgent(agent.id));
      invalidateAgentLists();
      onAgentDeleted?.(agent.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  }

  async function handleRemovePlacement(placement: AgentPlacement) {
    const runtimeNodeId = placementRuntimeNodeId(placement);
    const node = nodes.find((item) => item.id === runtimeNodeId);
    const ok = await confirm({
      title: t("admin.v2.remove_placement_confirm", {
        node: node?.displayName || placement.nodeDisplayName || runtimeNodeId,
      }),
      message: t("admin.v2.remove_placement_message"),
      confirmLabel: t("admin.v2.remove_placement"),
      tone: "danger",
    });
    if (!ok) return;
    setPendingPlacementId(placement.id);
    setError(null);
    try {
      await deleteAgentPlacement(placement.id);
      const refreshed = await getControlPanelAgent(agent.id);
      applyAgentUpdate(refreshed.agent);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPendingPlacementId(null);
    }
  }

  const placementDescriptions = describeAgentPlacements(agent.placements);

  /* The profile tab carries only what you can CHANGE about the record —
     portrait, name, role, model, instructions. Runtime, computer, availability,
     and id are printed once by the RecordBand above every tab, and the
     page header owns the agent's name, so identity here shrinks to one
     portrait + role row above the document. A rail restating the name
     (as the old two-column dossier did) would put the same fact on
     screen twice. */
  return (
    <div className="workspace-profile-panel workspace-profile-dossier agent-dossier">
      <div className="agent-dossier-identity">
        <ProfileImagePicker
          imageUrl={agent.profileImageUrl}
          name={agent.displayName}
          fallback={<IdentityMark kind="agent" />}
          editable={canEditProfile}
          disabled={saving}
          onUpload={handleImageUpload}
          onRemove={handleImageRemove}
          presets={{ kind: "agents", onSelect: handleImagePreset }}
        />
        <div className="agent-dossier-identity-meta">
          {/* The role reads here; while editing, the profile form below
              owns it with the name, model, and instructions. */}
          {editingProfile ? null : (
            <div className="workspace-dossier-field flex min-w-0 flex-col gap-(--sp-2)">
              <span className="workspace-dossier-field-label muted-micro" id="agent-default-role-label">
                {t("admin.v2.agent_role_label")}
              </span>
              <span className="workspace-dossier-field-value primary-body-sm" aria-labelledby="agent-default-role-label">
                <AgentRoleMeta identity={agent} className="" compact={false} empty={t("admin.v2.agent_role_none")} />
              </span>
            </div>
          )}
          <p className="workspace-dossier-stamp">
            {t("admin.v2.agent_meta_created", { time: formatRelativeTime(agent.createdAt, t) })}
            {" · "}
            {t("admin.v2.agent_meta_updated", { time: formatRelativeTime(agent.updatedAt, t) })}
          </p>
        </div>
      </div>

      <div className="workspace-dossier-doc">
        <AgentProfileEditor
          saved={savedDraft}
          skillsDirty={skills.dirty}
          skillPicker={canEditMeta && !canManage && editingProfile
            ? <AgentSkillPicker agent={agent} draft={skills} disabled={saving} /> : null}
          draft={draft}
          modelContext={{
            executorKind: agent.executorKind,
            canSelectModel: agent.canSelectModel !== false,
            models: agent.availableModels,
            reasoningEfforts: agent.reasoningEfforts,
            customEndpoint: agent.customModelEndpoint === true,
          }}
          editing={editingProfile}
          editable={canEditProfile}
          saving={saving}
          onStartEdit={startEditProfile}
          onDraftChange={changeDraft}
          onCancel={() => { skills.reset(); setError(null); setEditingProfile(false); onDirtyChange?.(false); }}
          onSave={() => void handleProfileSave()}
        />
        {canEditProfile && error ? (
          <Alert variant="boxed">{t("admin.v2.action_failed", { message: error })}</Alert>
        ) : null}
        <AgentDelegationSettings
          key={agent.id}
          agent={agent}
          editable={canEditProfile && !saving}
          admin={canManage}
          onChange={async (ids) => {
            const result = await patchAgent({ delegationAgentIds: ids });
            applyAgentUpdate(result.agent);
          }}
        />
      </div>

      {/* Management lives at the foot of the record and only in edit mode —
          it acts on the whole agent, and a read view led by a red "Delete"
          made every visit look like a settings page. */}
      {canEditProfile && editingProfile ? (
        <div className="workspace-dossier-admin">
          {canManage ? (
            <>
              <div className="adm-drawer-section-actions flex flex-wrap gap-(--sp-3)">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => void handleToggleEnabled()}
                  disabled={saving}
                >
                  <ActionToggle size={ICON.sm} aria-hidden="true" />
                  {agent.enabled ? t("admin.v2.agent_disable_action") : t("admin.v2.agent_enable_action")}
                </Button>
              </div>

              <div className="adm-drawer-section">
                <p className="workspace-dossier-section-title section-caption">{t("admin.v2.agent_placements_title")}</p>
                {placementDescriptions.length === 0 ? (
                  <p className="adm-cred-empty">{t("admin.v2.no_runtime_placement")}</p>
                ) : (
                  <PlacementList
                    descriptions={placementDescriptions}
                    canManage
                    pendingPlacementId={pendingPlacementId}
                    onRemove={(placement) => void handleRemovePlacement(placement)}
                    nodeMissingFor={(description) => nodes.length > 0
                      && !nodes.some((node) => node.id === placementRuntimeNodeId(description.placement))}
                  />
                )}
              </div>
            </>
          ) : null}

          <div className="adm-drawer-section">
            <p className="workspace-dossier-section-title section-caption">{t("admin.v2.danger_zone")}</p>
            <Button
              type="button"
              variant="destructive"
              onClick={() => void handleDeleteAgent()}
              disabled={saving}
            >
              <AdminDelete size={ICON.sm} aria-hidden="true" />
              {t("admin.v2.delete_agent")}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
