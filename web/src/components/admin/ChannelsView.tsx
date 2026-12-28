"use client";

import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ListSkeleton } from "../ListSkeleton";
import {
  ActionAdd,
  NavBack,
  ICON,
} from "../icons";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { useDialogs } from "@/components/ui/DialogProvider";
import { ChannelList, type ChannelFilter } from "./ChannelList";
import { Drawer } from "@/components/ui/Drawer";
import {
  activateChatIntegration,
  checkChatIntegration,
  createChatIntegration,
  listChatIntegrations,
} from "../../api";
import { backendPublicOrigin } from "../../lib/apiOrigin";
import { useUrlSearchState } from "../../hooks/useUrlSearchState";
import type { ChatIntegration } from "../../types";

import {
  ChannelCreateForm,
  normalizePublicBaseUrl,
  providerLabel,
  credentialFields,
} from "./ChannelPrimitives";
import { ChannelDetail } from "./ChannelDetail";
import { Alert } from "@/components/ui/alert";
import { useKeyChange } from "../../hooks/useKeyChange";

const CHAT_INTEGRATIONS_KEY = ["chat-integrations"] as const;

export interface ChannelSummary {
  total: number;
  active: number;
}

export function ChannelsView({
  createOpen: createOpenProp,
  onCreateOpenChange,
  onHasChannelsChange,
  onSummaryChange,
  onSelectedChange,
  showToolbarCreate = true,
}: {
  createOpen?: boolean;
  onCreateOpenChange?: (open: boolean) => void;
  onHasChannelsChange?: (hasChannels: boolean) => void;
  onSummaryChange?: (summary: ChannelSummary) => void;
  onSelectedChange?: (selected: boolean) => void;
  /** When false, Create lives only in an external header action (Channels route). */
  showToolbarCreate?: boolean;
} = {}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { confirm } = useDialogs();
  const [provider, setProvider] = useState<"telegram" | "feishu">("feishu");
  const [displayName, setDisplayName] = useState("Feishu Bot");
  const [tenantId, setTenantId] = useState("");
  const [publicBaseUrl, setPublicBaseUrl] = useState(() => normalizePublicBaseUrl(backendPublicOrigin("")) ?? "");
  const [credentials, setCredentials] = useState<Record<string, string>>({});
  const [selectedId, setSelectedId] = useUrlSearchState<string | null>(
    "channel",
    null,
    (value) => value,
    (value) => value,
    "push",
  );
  const [filter, setFilter] = useState<ChannelFilter>({ provider: "all", search: "" });
  const [createFieldErrors, setCreateFieldErrors] = useState<{
    displayName?: string;
    publicBaseUrl?: string;
    credential?: string;
  }>({});
  const createDisplayNameRef = useRef<HTMLInputElement>(null);
  const createPublicBaseUrlRef = useRef<HTMLInputElement>(null);
  const createCredentialRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ action: string; message: string } | null>(null);
  const detail = useRef<HTMLDivElement>(null);
  const focusAfter = useRef<"callback" | "activation" | "success" | "pair" | "error" | null>(null);
  const [internalCreateOpen, setInternalCreateOpen] = useState(false);
  const createControlled = createOpenProp !== undefined;
  const createOpen = createOpenProp ?? internalCreateOpen;

  function focusStep() {
    const step = focusAfter.current;
    if (!step) return;
    const target = detail.current?.querySelector<HTMLElement>(`[data-channel-step="${step}"]`);
    if (!target) return;
    focusAfter.current = null;
    target.focus({ preventScroll: true });
    target.scrollIntoView?.({ block: "nearest" });
  }

  function resetCreate() {
    setCredentials({});
    setCreateFieldErrors({});
    setCreateError(null);
    setTenantId("");
    setDisplayName(providerLabel(provider) + " Bot");
  }

  function setCreateOpen(open: boolean) {
    if (!open) resetCreate();
    if (!createControlled) setInternalCreateOpen(open);
    onCreateOpenChange?.(open);
  }

  const query = useQuery({
    queryKey: CHAT_INTEGRATIONS_KEY,
    queryFn: async ({ signal }) => (await listChatIntegrations(signal)).integrations,
  });
  const integrations = (query.data ?? []).filter((integration) => integration.provider === "telegram" || integration.provider === "feishu");
  const selected = integrations.find(item => item.id === selectedId);
  const hasChannels = integrations.length > 0;
  const activeCount = integrations.filter((item) => item.status === "active").length;

  // Opening a row halfway down a long list should always reveal its heading.
  useEffect(() => {
    if (selectedId) detail.current?.scrollIntoView?.({ block: "start" });
  }, [selectedId]);

  useEffect(() => {
    if (busy || createOpen) return;
    focusStep();
  }, [busy, createOpen, selectedId, error]);

  useKeyChange(selectedId, () => {
    setError(null);
    setNotice(null);
  });

  useEffect(() => {
    onHasChannelsChange?.(hasChannels);
  }, [hasChannels, onHasChannelsChange]);

  useEffect(() => {
    onSummaryChange?.({ total: integrations.length, active: activeCount });
  }, [integrations.length, activeCount, onSummaryChange]);

  const hasSelected = Boolean(selected);
  useEffect(() => {
    onSelectedChange?.(hasSelected);
  }, [hasSelected, onSelectedChange]);

  // The create drawer only exists beside a channel list; losing the last
  // channel closes it. Local state follows in this render; a controlling
  // parent hears about it from an effect, since its state is not ours to set
  // mid-render.
  const createOrphaned = !hasChannels && createOpen;
  useKeyChange(createOrphaned, (orphaned) => {
    if (!orphaned) return;
    resetCreate();
    if (!createControlled) setInternalCreateOpen(false);
  });
  useEffect(() => {
    if (createOrphaned) onCreateOpenChange?.(false);
  }, [createOrphaned, onCreateOpenChange]);

  function mergeIntegration(updated: ChatIntegration) {
    queryClient.setQueryData<ChatIntegration[]>(CHAT_INTEGRATIONS_KEY, (prev) => {
      const current = prev ?? [];
      return [updated, ...current.filter((integration) => integration.id !== updated.id)];
    });
  }

  function showFailure(label: string, err: unknown) {
    const message = t("admin.v2.action_failed", { message: err instanceof Error ? err.message : String(err) });
    if (label === "create") {
      setCreateError(message);
    } else {
      focusAfter.current = "error";
      setError(message);
    }
  }

  async function mutate(label: string, action: () => Promise<{ integration: ChatIntegration }>) {
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      const result = await action();
      mergeIntegration(result.integration);
      if (label === "create") {
        focusAfter.current = "callback";
        setSelectedId(result.integration.id);
      }
      if (label === "link" || label === "check") focusAfter.current = "activation";
      return true;
    } catch (err) {
      showFailure(label, err);
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function provision(
    label: string,
    action: () => Promise<{ integration: ChatIntegration; provisioning: { ok: boolean; message: string } }>,
  ) {
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      const result = await action();
      mergeIntegration(result.integration);
      if (!result.provisioning.ok) {
        showFailure(label, result.provisioning.message);
        return;
      }
      setNotice({ action: label, message: result.provisioning.message });
      if (label === "activate") focusAfter.current = "success";
      if (label === "register") focusAfter.current = "pair";
    } catch (err) {
      showFailure(label, err);
    } finally {
      setBusy(null);
    }
  }

  function clearCreateFieldError(field: "displayName" | "publicBaseUrl" | "credential") {
    setCreateFieldErrors((current) => (current[field] ? { ...current, [field]: undefined } : current));
  }

  async function handleCreate() {
    setCreateError(null);
    const nextFieldErrors: typeof createFieldErrors = {};
    if (!displayName.trim()) nextFieldErrors.displayName = t("admin.v2.chat_error_name_required");
    const normalizedPublicBaseUrl = normalizePublicBaseUrl(publicBaseUrl.trim());
    if (!normalizedPublicBaseUrl) nextFieldErrors.publicBaseUrl = t("admin.v2.chat_error_public_url");
    const fields = credentialFields(provider);
    const missing = fields.find((field) => !credentials[field.key]?.trim());
    if (missing) {
      nextFieldErrors.credential = t("admin.v2.chat_error_field_required", { field: t(missing.labelKey) });
    }
    setCreateFieldErrors(nextFieldErrors);
    if (nextFieldErrors.displayName || nextFieldErrors.publicBaseUrl || missing) {
      if (nextFieldErrors.displayName) createDisplayNameRef.current?.focus();
      else if (nextFieldErrors.publicBaseUrl) createPublicBaseUrlRef.current?.focus();
      else if (missing) createCredentialRefs.current[missing.key]?.focus();
      return;
    }
    const config = Object.fromEntries(
      fields.filter((field) => !field.secret).map((field) => [field.key, credentials[field.key].trim()]),
    );
    const secrets = Object.fromEntries(
      fields.filter((field) => field.secret).map((field) => [field.key, credentials[field.key].trim()]),
    );
    const created = await mutate("create", () => createChatIntegration({
      provider,
      displayName: displayName.trim(),
      tenantId: provider === "feishu" ? tenantId.trim() || undefined : undefined,
      secrets,
      config: {
        commandName: "relay",
        ...(provider === "telegram" ? { delivery: "relay" } : {}),
        ...(normalizedPublicBaseUrl ? { publicBaseUrl: normalizedPublicBaseUrl } : {}),
        ...config,
      },
    }));
    if (!created) return;
    setCreateOpen(false);
  }

  const createFormProps = {
    provider,
    onProviderChange: (next: "telegram" | "feishu") => {
      if (displayName === providerLabel(provider) + " Bot") setDisplayName(providerLabel(next) + " Bot");
      setCreateError(null);
      setProvider(next);
      setCredentials({});
      setCreateFieldErrors({});
    },
    displayName,
    tenantId,
    publicBaseUrl,
    credentials,
    busy: busy !== null,
    fieldErrors: createFieldErrors,
    displayNameRef: createDisplayNameRef,
    publicBaseUrlRef: createPublicBaseUrlRef,
    credentialRefs: createCredentialRefs,
    invalidCredential: createFieldErrors.credential ? credentialFields(provider).find(field => !credentials[field.key]?.trim())?.key : undefined,
    onDisplayNameChange: (value: string) => {
      setDisplayName(value);
      clearCreateFieldError("displayName");
    },
    onTenantIdChange: setTenantId,
    onPublicBaseUrlChange: (value: string) => {
      setPublicBaseUrl(value);
      clearCreateFieldError("publicBaseUrl");
    },
    onCredentialChange: (key: string, value: string) => {
      setCredentials((current) => ({ ...current, [key]: value }));
      clearCreateFieldError("credential");
    },
    onSubmit: () => void handleCreate(),
    submitLabel: t("admin.v2.chat_create"),
  };

  const alerts = (
    <>
      {query.error ? (
        <Alert className="mb-4" render={<div />}>
          <span>{t("admin.v2.chat_load_error")}</span>{" "}
          <Button type="button" size="xs" variant="outline" onClick={() => void query.refetch()}>
            {t("admin.v2.retry")}
          </Button>
        </Alert>
      ) : null}
    </>
  );

  if (query.isLoading) {
    return (
      <div className="adm-view flex flex-col gap-(--sp-6) adm-chat">
        {alerts}
        <ListSkeleton rows={4} label={t("admin.v2.dash_loading")} />
      </div>
    );
  }

  // Failed load with nothing cached: show only the error + retry, never the
  // zeroed stats and empty master/detail scaffold on top of the failure.
  if (query.error && !hasChannels) {
    return <div className="adm-view flex flex-col gap-(--sp-6) adm-chat">{alerts}</div>;
  }

  if (!query.error && !hasChannels) {
    return (
      <div className="adm-view flex flex-col gap-(--sp-6) adm-chat">
        {alerts}
        <div className="adm-chat-stage">
          <header>
            <h2 className="section-title">{t("admin.v2.chat_stage_title")}</h2>
            <p>{t("admin.v2.chat_stage_body")}</p>
          </header>
          <ChannelCreateForm {...createFormProps} idPrefix="chat" error={createError} />
        </div>
      </div>
    );
  }

  return (
    <div className="adm-view flex flex-col gap-(--sp-6) adm-chat">
      {alerts}

      {showToolbarCreate && (
        <Button type="button" variant="ghost" disabled={busy !== null} onClick={() => setCreateOpen(true)}>
          <ActionAdd size={ICON.md} aria-hidden="true" />
          {t("admin.v2.chat_create")}
        </Button>
      )}
      {selected ? (
        <div ref={detail} className="adm-chat-detail">
          <div className="adm-chat-back-bar">
            <Button type="button" variant="ghost" size="sm" className="adm-chat-back-btn" disabled={busy !== null}
              onClick={() => setSelectedId(null)}>
              <NavBack size={ICON.sm} aria-hidden="true" />
              {t("admin.v2.chat_all_channels")}
            </Button>
          </div>
          <ChannelDetail
            key={selected.id}
            selected={selected}
            error={error}
            notice={notice}
            busy={busy !== null}
            busyAction={busy}
            mutate={mutate}
            provision={provision}
            confirm={confirm}
            onError={message => {
              focusAfter.current = message ? "error" : null;
              setError(message);
            }}
            onCheck={() => void mutate("check", () => checkChatIntegration(selected.id))}
            onActivate={() => void provision("activate", () => activateChatIntegration(selected.id))}
          />
        </div>
      ) : (
        <ChannelList integrations={integrations} filter={filter} onFilter={setFilter} onSelect={setSelectedId} />
      )}

      <Drawer
        open={createOpen && hasChannels}
        onClose={() => { if (busy !== "create") setCreateOpen(false); }}
        onClosed={focusStep}
        footerNotice={createError ? <Alert variant="boxed">{createError}</Alert> : undefined}
        footer={
          <>
            <Button size="cta" type="button" variant="ghost" onClick={() => setCreateOpen(false)} disabled={busy === "create"}>
              {t("admin.v2.cancel")}
            </Button>
            <Button size="cta" type="submit" form="chat-drawer-form" disabled={busy !== null}
              loading={busy === "create"} loadingLabel={t("admin.creating")}>
              {t("admin.v2.chat_create")}
            </Button>
          </>
        }
        title={t("admin.v2.chat_new_title")}
        subtitle={t("admin.v2.chat_new_sub")}
        width="form"
      >
        <ChannelCreateForm {...createFormProps} idPrefix="chat-drawer" externalSubmit />
      </Drawer>
    </div>
  );
}
