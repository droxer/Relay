"use client";

import "../styles/features/agent-delegation-settings.css";

import { useEffect, useId, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { agentRoleLabel } from "../lib/agentRoleLabel";
import { DetailSkeleton } from "./DetailSkeleton";
import { listControlPanelAgents } from "../api";
import { userAgentRosterOptions } from "../hooks/useUserAgents";
import type { UserAgent } from "../types";
import { Checkbox } from "@/components/ui/checkbox";
import { Button } from "@/components/ui/button";
import { Alert } from "@/components/ui/alert";
import { RosterAgentMark } from "./roster/RosterOption";
import { IdentityMark } from "./IdentityMark";
import { ProfileImage } from "./ProfileImage";

/* A target that was removed or moved keeps a row so it can be unchecked; it
   still gets a face, the neutral agent mark, so no row in the list is bare. */
function UnavailableAgentMark() {
  return (
    <span className="agent-state tone-neutral" aria-hidden="true">
      <ProfileImage src={null} alt="" fallback={<IdentityMark kind="agent" />} />
    </span>
  );
}

export function AgentDelegationSettings({ agent, editable, admin = false, onChange }: {
  agent: UserAgent;
  editable: boolean;
  admin?: boolean;
  onChange: (ids: string[] | null) => Promise<void>;
}) {
  const { t } = useTranslation();
  const targetNamePrefix = useId();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const [saved, setSaved] = useState<string[] | null>(agent.delegationAgentIds ?? null);
  const [draft, setDraft] = useState<string[] | null>();
  useEffect(() => {
    if (!pending.current) setSaved(agent.delegationAgentIds ?? null);
  }, [agent.delegationAgentIds]);
  const selected = draft === undefined ? saved : draft;
  const ownerId = agent.supervisorUserId;
  const visible = editable || selected === null || selected.length > 0;
  const roster = useQuery({
    ...(admin ? {
      queryKey: ["delegation-agents", "admin", ownerId],
      queryFn: ({ signal }: { signal: AbortSignal }) => listControlPanelAgents(ownerId, signal),
    } : userAgentRosterOptions(ownerId)),
    enabled: Boolean(ownerId) && visible,
    staleTime: 30_000,
  });
  const candidates = (roster.data?.agents ?? []).filter((other) => other.id !== agent.id && other.enabled
    && other.computerId === agent.computerId && other.supervisorUserId === agent.supervisorUserId);
  // Keep revoked/deleted or moved targets removable even when no longer eligible.
  const allEligible = selected === null;
  const custom = selected ?? [];
  const missing = roster.isSuccess ? custom.filter((id) => !candidates.some((candidate) => candidate.id === id)) : [];
  const count = allEligible ? candidates.length : custom.length - missing.length;
  const overLimit = custom.length > 20;

  function edit(next: string[] | null) {
    setError("");
    const unchanged = next === saved || (next && saved && next.length === saved.length && next.every(id => saved.includes(id)));
    setDraft(unchanged ? undefined : next);
  }

  async function save() {
    if (pending.current || draft === undefined || overLimit) return;
    pending.current = true;
    setSaving(true);
    setError("");
    try {
      await onChange(draft);
      setSaved(draft);
      setDraft(undefined);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }
  if (!visible) return null;
  return (
    <fieldset className="agent-delegation-settings" disabled={saving || !editable} aria-busy={saving}>
      <legend>{t("delegation.can_delegate_to")}</legend>
      <p>{t("delegation.settings_help")}</p>
      <label className="agent-delegation-option">
        <Checkbox checked={allEligible} disabled={saving || !editable || !roster.isSuccess}
          onCheckedChange={(checked) => edit(checked ? null : candidates.map(candidate => candidate.id))} />
        <span>{t("delegation.all_eligible")}</span>
      </label>
      {roster.isLoading ? <DetailSkeleton variant="section" label={t("delegation.loading")} /> : null}
      {roster.error ? <Alert variant="boxed">{t("delegation.load_failed")}</Alert> : null}
      {!roster.isLoading && !roster.error && !candidates.length && !missing.length ? <p>{t("delegation.no_targets")}</p> : null}
      {[
        ...candidates.map((target) => ({ id: target.id, name: target.displayName, role: agentRoleLabel(target, t), mark: <RosterAgentMark agent={target} /> })),
        ...missing.map((id) => ({ id, name: t("delegation.unavailable_target"), role: undefined, mark: <UnavailableAgentMark /> })),
      ].map((target, index) => {
        const nameId = `${targetNamePrefix}-${index}`;
        return (
          <label key={target.id} className="agent-delegation-option">
            <Checkbox aria-labelledby={nameId}
              checked={allEligible || custom.includes(target.id)} disabled={saving || !editable || allEligible || (!custom.includes(target.id) && custom.length >= 20)}
              onCheckedChange={(checked) => edit(checked ? [...custom, target.id] : custom.filter((id) => id !== target.id))} />
            {target.mark}
            <span id={nameId}>{target.name}</span>
            {target.role ? <small className="meta-text">{target.role}</small> : null}
          </label>
        );
      })}
      {error ? <Alert variant="boxed" role="alert">{error}</Alert> : null}
      {draft !== undefined && editable ? (
        <div className="agent-delegation-actions">
          <span className="meta-text" role="status">
            {overLimit ? t("delegation.limit") : !allEligible && !count ? t("delegation.none") : t("delegation.selected", { count })}
          </span>
          <Button type="button" variant="ghost" disabled={saving} onClick={() => edit(saved)}>{t("dialog.cancel")}</Button>
          <Button type="button" loading={saving} disabled={overLimit || !roster.isSuccess} onClick={() => void save()}>
            {t("delegation.apply")}
          </Button>
        </div>
      ) : null}
    </fieldset>
  );
}
