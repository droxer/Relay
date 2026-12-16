"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ListSkeleton } from "../ListSkeleton";
import {
  ActionAdd,
  AdminChannel,
  ICON,
} from "../icons";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { useDialogs } from "@/components/ui/DialogProvider";
import { RelayEmptyState } from "../RelayEmptyState";
import { TonePill } from "../StatusPill";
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
  ProviderAvatar,
  providerLabel,
  statusTone,
  credentialFields,
} from "./ChannelPrimitives";
import { ChannelDetail } from "./ChannelDetail";
import { Alert } from "@/components/ui/alert";
import { useKeyChange } from "../../hooks/useKeyChange";

const CHAT_INTEGRATIONS_KEY = ["admin", "chat-integrations"] as const;

export function ChannelsView({
  createOpen: createOpenProp,
  onCreateOpenChange,
  onHasChannelsChange,
  showToolbarCreate = true,
}: {
  createOpen?: boolean;
  onCreateOpenChange?: (open: boolean) => void;
  onHasChannelsChange?: (hasChannels: boolean) => void;
  /** When false, Create lives only in an external header action (Channels route). */
  showToolbarCreate?: boolean;
} = {}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { confirm } = useDialogs();
  const [provider, setProvider] = useState<"telegram" | "feishu">("feishu");
  const [displayName, setDisplayName] = useState("Feishu Bot");
  const [tenantId, setTenantId] = useState("");
  const [publicBaseUrl, setPublicBaseUrl] = useState(() => backendPublicOrigin(""));
  const [credentials, setCredentials] = useState<Record<string, string>>({});
  const [selectedId, setSelectedId] = useUrlSearchState<string | null>(
    "channel",
    null,
    (value) => value,
    (value) => value,
  );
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
  const [notice, setNotice] = useState<string | null>(null);
  const [internalCreateOpen, setInternalCreateOpen] = useState(false);

  const createControlled = createOpenProp !== undefined;
  const createOpen = createControlled ? Boolean(createOpenProp) : internalCreateOpen;

  function setCreateOpen(open: boolean) {
    if (!createControlled) setInternalCreateOpen(open);
    onCreateOpenChange?.(open);
  }

  const query = useQuery({
    queryKey: CHAT_INTEGRATIONS_KEY,
    queryFn: async ({ signal }) => (await listChatIntegrations(signal)).integrations,
  });
  const integrations = (query.data ?? []).filter((integration) => integration.provider === "telegram" || integration.provider === "feishu");
  const selected = useMemo(
    () => integrations.find((integration) => integration.id === selectedId) ?? integrations[0] ?? null,
    [integrations, selectedId],
  );
  const hasChannels = integrations.length > 0;
  const activeCount = integrations.filter((integration) => integration.status === "active").length;
  const linkCount = integrations.reduce((sum, integration) => sum + integration.identityLinkCount, 0);

  useEffect(() => {
    onHasChannelsChange?.(hasChannels);
  }, [hasChannels, onHasChannelsChange]);

  // The create drawer only exists beside a channel list; losing the last
  // channel closes it. Local state follows in this render; a controlling
  // parent hears about it from an effect, since its state is not ours to set
  // mid-render.
  const createOrphaned = !hasChannels && createOpen;
  useKeyChange(createOrphaned, (orphaned) => {
    if (orphaned && !createControlled) setInternalCreateOpen(false);
  });
  useEffect(() => {
    if (createOrphaned) onCreateOpenChange?.(false);
  }, [createOrphaned, onCreateOpenChange]);


  function mergeIntegration(updated: ChatIntegration) {
    queryClient.setQueryData<ChatIntegration[]>(CHAT_INTEGRATIONS_KEY, (prev) => {
      const current = prev ?? [];
      return [updated, ...current.filter((integration) => integration.id !== updated.id)];
    });
    setSelectedId(updated.id);
  }

  async function mutate(label: string, action: () => Promise<{ integration: ChatIntegration }>) {
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      const result = await action();
      mergeIntegration(result.integration);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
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
      setNotice(result.provisioning.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  function clearCreateFieldError(field: "displayName" | "publicBaseUrl" | "credential") {
    setCreateFieldErrors((current) => (current[field] ? { ...current, [field]: undefined } : current));
  }

  async function handleCreate() {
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
    setCredentials({});
    setCreateOpen(false);
  }

  const createFormProps = {
    provider,
    onProviderChange: (next: "telegram" | "feishu") => {
      if (displayName === providerLabel(provider) + " Bot") setDisplayName(providerLabel(next) + " Bot");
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
      {error ? (
        <Alert className="mb-4" aria-live="polite">
          {t("admin.v2.action_failed", { message: error })}
        </Alert>
      ) : null}
      {notice ? (
        <p className="adm-view-notice" role="status" aria-live="polite">
          {notice}
        </p>
      ) : null}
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
      <div className="adm-view adm-chat">
        {alerts}
        <ListSkeleton rows={4} label={t("admin.v2.dash_loading")} />
      </div>
    );
  }

  // Failed load with nothing cached: show only the error + retry, never the
  // zeroed stats and empty master/detail scaffold on top of the failure.
  if (query.error && !hasChannels) {
    return <div className="adm-view adm-chat">{alerts}</div>;
  }

  if (!query.error && !hasChannels) {
    return (
      <div className="adm-view adm-chat">
        {alerts}
        <div className="adm-chat-stage">
          <div className="adm-chat-stage-intro">
            <div className="adm-chat-stage-mark">
              <ProviderAvatar provider={provider} size="hero" />
            </div>
            <RelayEmptyState
              className="adm-chat-stage-empty"
              title={t("admin.v2.chat_stage_title")}
              body={t("admin.v2.chat_stage_body")}
              titleId="channels-stage-title"
            />
          </div>
          <div className="adm-chat-stage-form">
            <ChannelCreateForm {...createFormProps} idPrefix="chat" />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="adm-view adm-chat">
      {alerts}

      <div className="adm-chat-toolbar">
        <div className="adm-chat-metrics" role="group" aria-label={t("admin.v2.chat_metrics_label")}>
          <span className="adm-chat-metric">
            <span className="adm-chat-metric-label">{t("admin.v2.chat_metric_channels")}</span>
            <strong className="adm-chat-metric-value tnum">{integrations.length}</strong>
          </span>
          <span className="adm-chat-metric">
            <span className="adm-chat-metric-label">{t("admin.v2.chat_metric_active")}</span>
            <strong className="adm-chat-metric-value tnum">{activeCount}</strong>
          </span>
          <span className="adm-chat-metric">
            <span className="adm-chat-metric-label">{t("admin.v2.chat_metric_links")}</span>
            <strong className="adm-chat-metric-value tnum">{linkCount}</strong>
          </span>
        </div>
        {showToolbarCreate ? (
          // The shared list-header create affordance, same as every other
          // list page (see .page-header-icon-action, shell.css).
          <Button
            type="button"
            variant="ghost"
            className="page-header-icon-action page-header-icon-action--primary"
            tooltip={t("admin.v2.chat_create")}
            onClick={() => setCreateOpen(true)}
            disabled={busy !== null}
          >
            <ActionAdd size={ICON.md} aria-hidden="true" />
          </Button>
        ) : null}
      </div>

      <div className="adm-chat-grid">
        <section className="adm-chat-panel adm-chat-panel--list">
          <header className="adm-chat-panel-head">
            <AdminChannel size={ICON.lg} aria-hidden="true" />
            <div>
              <h2>{t("admin.v2.chat_existing_title")}</h2>
              <p>{t("admin.v2.chat_existing_sub")}</p>
            </div>
          </header>
          <div className="adm-chat-integration-list">
            {integrations.map((integration) => {
              const active = selected?.id === integration.id;
              return (
                <Button
                  variant="ghost"
                  key={integration.id}
                  type="button"
                  className="adm-chat-integration"
                  data-active={active ? "true" : "false"}
                  onClick={() => setSelectedId(integration.id)}
                >
                  <ProviderAvatar provider={integration.provider} />
                  <span className="adm-chat-integration-main">
                    <strong>{integration.displayName}</strong>
                    <span>
                      {providerLabel(integration.provider)}
                      {integration.tenantId ? <> · <span className="code">{integration.tenantId}</span></> : null}
                    </span>
                  </span>
                  <TonePill
                    tone={statusTone(integration.status)}
                    label={t(`admin.v2.chat_status_${integration.status}`, { defaultValue: integration.status })}
                    live={statusTone(integration.status) === "info"}
                  />
                </Button>
              );
            })}
          </div>
        </section>

        <ChannelDetail
          key={selected?.id}
          selected={selected}
          busy={busy !== null}
          mutate={mutate}
          provision={provision}
          confirm={confirm}
          onError={setError}
          onCheck={() => void mutate("check", () => checkChatIntegration(selected!.id))}
          onActivate={() => void provision("activate", () => activateChatIntegration(selected!.id))}
        />
      </div>

      <Drawer
        open={createOpen && hasChannels}
        onClose={() => setCreateOpen(false)}
        title={t("admin.v2.chat_new_title")}
        subtitle={t("admin.v2.chat_new_sub")}
        bodyClassName="adm-drawer-body--column"
        width="form"
      >
        <ChannelCreateForm {...createFormProps} idPrefix="chat-drawer" onCancel={() => setCreateOpen(false)} />
      </Drawer>
    </div>
  );
}
