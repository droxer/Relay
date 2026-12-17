"use client";

import { useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  addChatAllowedConversation,
  addChatIdentityLink,
  deleteChatAllowedConversation,
  deleteChatIdentityLink,
  linkChannelAccount,
  registerTelegramWebhook,
  listControlPanelAgents,
  rotateTelegramWebhookSecret,
  updateChatIntegration,
} from "../../api";
import type { ChatIntegration } from "../../types";
import { ADMIN_AGENTS_KEY, agentsOnNodes } from "../../lib/adminHelpers";
import { CONTROL_PANEL_NODES_KEY, CONTROL_PANEL_POLL_MS, fetchControlPanelNodes } from "../../lib/controlPanelQueries";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { RosterAgentItem, RosterTriggerValue } from "../roster/RosterOption";
import { rosterLabel, useRosterTabs, type RosterTab } from "../roster/RosterTabs";
import {
  ActionApprove,
  ActionCopy,
  ActionPrompt,
  AdminDelete,
  ICON,
  StatusError,
  StatusOk,
  StatusWarn,
} from "../icons";
import { RelayEmptyState } from "../RelayEmptyState";
import { TonePill } from "../StatusPill";
import {
  ChannelSection,
  normalizePublicBaseUrl,
  ProviderAvatar,
  providerLabel,
  readiness,
  statusTone,
  credentialFields,
} from "./ChannelPrimitives";
import { useCopyFeedback } from "../../hooks/useCopyFeedback";
import { useKeyChange } from "../../hooks/useKeyChange";

/**
 * The detail panel of the Channels view: everything about the ONE selected
 * integration — its readiness pipeline, connection settings, callback URL,
 * pairing, identity links, allowed conversations, and activation.
 */
interface ChannelDetailProps {
  notice: { action: string; message: string } | null;
  error: string | null;
  selected: ChatIntegration | undefined;
  busy: boolean;
  busyAction?: string | null;
  mutate: (label: string, action: () => Promise<{ integration: ChatIntegration }>) => Promise<boolean>;
  /** Health check and activation, both view-level provisioning calls. */
  onCheck: () => void;
  onActivate: () => void;
  provision: (
    label: string,
    action: () => Promise<{ integration: ChatIntegration; provisioning: { ok: boolean; message: string } }>,
  ) => Promise<unknown>;
  confirm: (options: {
    title: string;
    message?: string;
    confirmLabel?: string;
    tone?: "danger";
  }) => Promise<boolean>;
  onError: (message: string) => void;
}

export function ChannelDetail({
  selected,
  notice,
  error,
  busy,
  busyAction = null,
  mutate,
  provision,
  confirm,
  onError,
  onCheck,
  onActivate,
}: ChannelDetailProps) {
  const { t } = useTranslation();
  const panelRef = useRef<HTMLElement>(null);
  const [editPublicBaseUrl, setEditPublicBaseUrl] = useState("");
  const [editCredentials, setEditCredentials] = useState<Record<string, string>>({});
  const [agentPickerOpen, setAgentPickerOpen] = useState(false);
  const [linkCode, setLinkCode] = useState("");
  const [identityForm, setIdentityForm] = useState({
    externalUserId: "",
    userId: "",
    displayName: "",
    defaultAgentId: "",
  });
  const [conversationForm, setConversationForm] = useState({
    conversationId: "",
    threadId: "",
    label: "",
  });

  useKeyChange(selected, (next) => {
    if (!next) return;
    setEditPublicBaseUrl(
      typeof next.config.publicBaseUrl === "string" ? next.config.publicBaseUrl : "",
    );
    setEditCredentials(Object.fromEntries(
      credentialFields(next.provider)
        .filter((field) => !field.secret)
        .map((field) => {
          const value = next.config[field.key];
          return [field.key, typeof value === "string" ? value : ""];
        }),
    ));
  }, { from: null });

  const nativeTelegram = selected?.provider === "telegram" && selected.config.delivery === "relay";
  const guided = selected?.provider === "feishu" || nativeTelegram;
  const { copy, copiedField } = useCopyFeedback();
  const active = selected?.status === "active";
  const checks = selected ? readiness(selected) : [];
  const ready = checks.every((item) => item.ready);
  const paired = Boolean(selected?.identityLinkCount && selected.allowedConversationCount);
  const callback = selected && typeof selected.config.publicBaseUrl === "string"
    ? `${selected.config.publicBaseUrl.replace(/\/+$/, "")}/${guided ? `api/v1/${selected.provider}/events` : "webhooks/telegram"}/${selected.id}`
    : "";
  // A credential probe cannot confirm delivery. Only claim verification after
  // successful registration or a fresh /link exchange for this connection.
  const [verified, setVerified] = useState(false);
  useKeyChange(callback, () => setVerified(false));
  useKeyChange(notice, (result) => {
    if (result && nativeTelegram) setVerified(true);
  });
  const userId = identityForm.userId.trim();
  const pickerVisible = Boolean(selected) && agentPickerOpen;
  const { data: agentRoster } = useQuery({
    queryKey: ADMIN_AGENTS_KEY,
    queryFn: ({ signal }) => listControlPanelAgents(undefined, signal),
    enabled: pickerVisible,
  });
  const { data: nodes } = useQuery({
    queryKey: CONTROL_PANEL_NODES_KEY,
    queryFn: fetchControlPanelNodes,
    enabled: pickerVisible && Boolean(userId),
    staleTime: CONTROL_PANEL_POLL_MS,
  });
  const agentRecords = agentRoster?.agents;
  const identityAgentOptions = useMemo(() => {
    const agents = (agentRecords ?? []).filter((agent) => !agent.deletedAt);
    // Without a User filter, every live Agent is a candidate.
    if (!userId) return agents;
    const nodeIds = (nodes ?? [])
      .filter((node) => node.userId === userId)
      .map((node) => node.id);
    return agentsOnNodes(nodeIds, agents);
  }, [agentRecords, nodes, userId]);

  // A channel identity routes to one agent, so this picker offers a single
  // roster and the shared picker draws no tab strip for it. If a channel ever
  // routes to a team, add its tab here and the strip appears.
  const rosterTabs: RosterTab<"agents">[] = [
    { id: "agents", label: t("admin.v2.chat_agent_placeholder"), count: identityAgentOptions.length },
  ];
  const roster = useRosterTabs({
    tabs: rosterTabs,
    activeTab: "agents",
    label: t("admin.v2.chat_agent_placeholder"),
  });

  const canLink = Boolean(linkCode.trim() && (nativeTelegram || userId));

  // Highlight the single next incomplete step so the operator's eye lands on
  // the action that moves the channel toward active.
  const callbackReady = Boolean(callback);
  const nextStep = active
    ? null
    : !callbackReady || (nativeTelegram && !verified && !paired)
      ? "callback"
      : guided && !paired
        ? "pair"
        : !guided && !selected?.identityLinkCount
          ? "links"
          : !guided && !selected?.allowedConversationCount
            ? "allowlist"
            : "activation";

  function jumpToSection(stepKey: string) {
    const targetName = stepKey === "callback"
      ? "callback"
      : stepKey === "secrets"
        ? "advanced"
        : stepKey === "links"
          ? (guided && !paired ? "pair" : "links")
          : (guided && !paired ? "pair" : "allowlist");
    const target = panelRef.current?.querySelector<HTMLElement>(`[data-channel-step="${targetName}"]`);
    if (!target) return;
    if (target instanceof HTMLDetailsElement && !target.open) {
      target.open = true;
    }
    target.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
    target.focus({ preventScroll: true });
  }

  async function onLinkAccount() {
    if (!selected || !canLink) return;
    const provider = selected.provider;
    if (provider !== "feishu" && provider !== "telegram") return;
    const code = linkCode.trim();
    const saved = await mutate("link", () => linkChannelAccount(
      selected.id, provider === "telegram" ? { provider, code } : { provider, code, userId },
    ));
    if (saved) {
      setVerified(true);
      setLinkCode("");
      setIdentityForm({ externalUserId: "", userId: "", displayName: "", defaultAgentId: "" });
    }
  }

  async function onAddIdentity() {
    if (!selected) return;
    if (!identityForm.externalUserId.trim() || !identityForm.userId.trim()) {
      onError(t("admin.v2.chat_identity_required"));
      return;
    }
    await mutate("identity", () => addChatIdentityLink(selected.id, {
      externalUserId: identityForm.externalUserId,
      userId: identityForm.userId,
      displayName: identityForm.displayName || undefined,
      defaultAgentId: identityForm.defaultAgentId || undefined,
    }));
    setIdentityForm({ externalUserId: "", userId: "", displayName: "", defaultAgentId: "" });
  }

  async function onAddConversation() {
    if (!selected) return;
    await mutate("conversation", () => addChatAllowedConversation(selected.id, {
      conversationId: conversationForm.conversationId,
      threadId: conversationForm.threadId || undefined,
      label: conversationForm.label || undefined,
    }));
    setConversationForm({ conversationId: "", threadId: "", label: "" });
  }

  async function onDeleteIdentityLink(link: ChatIntegration["identityLinks"][number]) {
    if (!selected) return;
    const ok = await confirm({
      title: t("admin.v2.chat_delete_link_confirm", { id: link.externalUserId }),
      message: t("admin.v2.chat_delete_link_message"),
      confirmLabel: t("admin.v2.chat_delete_link"),
      tone: "danger",
    });
    if (!ok) return;
    await mutate("delete-link", () => deleteChatIdentityLink(selected.id, link.id));
  }

  async function onDeleteConversation(conversation: ChatIntegration["allowedConversations"][number]) {
    if (!selected) return;
    const ok = await confirm({
      title: t("admin.v2.chat_delete_allow_confirm", { id: conversation.conversationId }),
      message: t("admin.v2.chat_delete_allow_message"),
      confirmLabel: t("admin.v2.chat_delete_allow"),
      tone: "danger",
    });
    if (!ok) return;
    await mutate(
      "delete-conversation",
      () => deleteChatAllowedConversation(selected.id, conversation.id),
    );
  }

  async function onUpdateConnection() {
    if (!selected) return;
    const normalizedPublicBaseUrl = normalizePublicBaseUrl(editPublicBaseUrl.trim());
    if (!normalizedPublicBaseUrl) {
      onError(t("admin.v2.chat_error_public_url"));
      return;
    }
    const fields = credentialFields(selected.provider);
    const missingPublicField = fields.find((field) => !field.secret && !editCredentials[field.key]?.trim());
    if (missingPublicField) {
      onError(t("admin.v2.chat_error_field_required", { field: t(missingPublicField.labelKey) }));
      return;
    }
    const config = {
      ...selected.config,
      ...(normalizedPublicBaseUrl ? { publicBaseUrl: normalizedPublicBaseUrl } : {}),
      ...Object.fromEntries(
        fields.filter((field) => !field.secret).map((field) => [field.key, editCredentials[field.key].trim()]),
      ),
    };
    const secrets = Object.fromEntries(
      fields
        .filter((field) => field.secret && editCredentials[field.key]?.trim())
        .map((field) => [field.key, editCredentials[field.key].trim()]),
    );
    const saved = await mutate("update", () => updateChatIntegration(selected.id, {
      config,
      ...(Object.keys(secrets).length ? { secrets } : {}),
    }));
    if (!saved) return;
    setVerified(false);
    setEditCredentials((current) => Object.fromEntries(
      Object.entries(current).map(([key, value]) => [
        key,
        fields.some((field) => field.key === key && field.secret) ? "" : value,
      ]),
    ));
  }

  async function onRotateWebhookSecret() {
    if (!selected) return;
    const ok = await confirm({
      title: t("admin.v2.chat_rotate_confirm"),
      message: t("admin.v2.chat_rotate_message"),
      confirmLabel: t("admin.v2.chat_rotate_webhook_secret"),
      tone: "danger",
    });
    if (!ok) return;
    await provision("rotate-secret", () => rotateTelegramWebhookSecret(selected.id));
  }

  return (
    <section ref={panelRef} className="adm-chat-panel adm-chat-panel--detail">
      {selected ? (
        <>
          <header className="adm-chat-panel-head adm-chat-panel-head--detail">
            <ProviderAvatar provider={selected.provider} size="lg" />
            <div className="adm-chat-panel-title">
              <h2>{selected.displayName}</h2>
              <p className="adm-chat-panel-meta">
                <span>{providerLabel(selected.provider)}</span>
                <span className="adm-chat-meta-sep" aria-hidden="true">·</span>
                <span className="adm-chat-id-wrap">
                  <code translate="no">{selected.id}</code>
                  <button
                    type="button"
                    className="adm-chat-id-copy"
                    aria-label={t(copiedField === selected.id ? "admin.v2.chat_copied" : "admin.copy")}
                    title={t(copiedField === selected.id ? "admin.v2.chat_copied" : "admin.copy")}
                    onClick={() => void copy(selected.id, selected.id)}
                  >
                    {copiedField === selected.id
                      ? <ActionApprove size={ICON.xs} aria-hidden="true" />
                      : <ActionCopy size={ICON.xs} aria-hidden="true" />}
                  </button>
                </span>
              </p>
            </div>
            <TonePill
              tone={statusTone(selected.status)}
              label={t(`admin.v2.chat_status_${selected.status}`, { defaultValue: selected.status })}
              live={statusTone(selected.status) === "info"}
            />
          </header>

          {error ? (
            <div role="alert" className="adm-chat-error-banner" tabIndex={-1} data-channel-step="error">
              <StatusError size={ICON.sm} aria-hidden="true" />
              <span>{error}</span>
            </div>
          ) : null}

          <div className="adm-chat-readiness" role="list" aria-label={t("admin.v2.chat_readiness_label")}>
            {checks.map((item) => {
              const Icon = item.icon;
              const isCallback = item.key === "callback";
              const confirmed = item.ready && (!isCallback || verified);
              const state = !item.ready ? "chat_pending" : isCallback && verified ? "chat_verified" : "chat_configured";
              return (
                <div key={item.key} role="listitem" className="adm-chat-ready-cell">
                  <button
                    type="button"
                    className={`adm-chat-ready${confirmed ? " ready" : item.ready ? " configured" : ""}`}
                    onClick={() => jumpToSection(item.key)}
                  >
                    <span className="adm-chat-ready-head">
                      <Icon size={ICON.sm} aria-hidden="true" />
                      <span className="adm-chat-ready-label">{t(item.labelKey)}</span>
                    </span>
                    <small className="adm-chat-ready-state">
                      {confirmed ? <StatusOk size={ICON.xs} aria-hidden="true" /> : null}
                      <span>{t(`admin.v2.${state}`)}</span>
                    </small>
                  </button>
                </div>
              );
            })}
          </div>

          <ChannelSection
            title={t("admin.v2.chat_advanced")}
            target="advanced"
            collapsed={Boolean(callback && selected.secretConfigured)}
          >
            <form
              className="adm-chat-form compact adm-chat-connection-form"
              onSubmit={(event) => {
                event.preventDefault();
                void onUpdateConnection();
              }}
              noValidate
            >
              {notice?.action === "rotate-secret" ? (
                <p role="status" className="adm-view-notice">
                  <StatusOk size={ICON.sm} aria-hidden="true" />
                  <span>{notice.message}</span>
                </p>
              ) : null}
              {selected.provider === "telegram" || selected.provider === "feishu" ? (
                <Field label={t("admin.v2.chat_public_url")}>
                  <Input
                    name="chat-edit-public-base-url"
                    type="url"
                    autoComplete="url"
                    spellCheck={false}
                    value={editPublicBaseUrl}
                    onChange={(event) => setEditPublicBaseUrl(event.target.value)}
                  />
                </Field>
              ) : null}
              {credentialFields(selected.provider).map((field) => (
                <Field key={field.key} label={t(field.labelKey)}>
                  <Input
                    name={`chat-edit-${field.key}`}
                    autoComplete={field.secret ? "new-password" : "off"}
                    spellCheck={false}
                    type={field.secret ? "password" : "text"}
                    value={editCredentials[field.key] ?? ""}
                    onChange={(event) =>
                      setEditCredentials((current) => ({ ...current, [field.key]: event.target.value }))
                    }
                    placeholder={field.secret ? t("admin.v2.chat_secret_unchanged") : undefined}
                  />
                </Field>
              ))}
              <div className="adm-chat-section-actions">
                <Button
                  type="submit"
                  variant="secondary"
                  disabled={busy}
                  loading={busyAction === "update"}
                >
                  {t("admin.v2.chat_save_connection")}
                </Button>
                {selected.provider === "telegram" ? (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => void onRotateWebhookSecret()}
                    disabled={busy}
                    loading={busyAction === "rotate-secret"}
                  >
                    {t("admin.v2.chat_rotate_webhook_secret")}
                  </Button>
                ) : null}
              </div>
            </form>
          </ChannelSection>

          <ChannelSection
            title={t("admin.v2.chat_callback_url")}
            step={active ? undefined : "3"}
            complete={verified || active}
            activeStep={nextStep === "callback"}
            target="callback"
            collapsed={active || (guided && paired)}
          >
            {typeof selected.config.publicBaseUrl === "string" ? (
              <div className="adm-chat-callback">
                <div className="adm-chat-copy">
                  <code translate="no">{callback}</code>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="adm-chat-copy-btn"
                    onClick={() => void copy(callback, callback)}
                  >
                    {copiedField === callback
                      ? <ActionApprove size={ICON.xs} aria-hidden="true" />
                      : <ActionCopy size={ICON.xs} aria-hidden="true" />}
                    <span aria-live="polite">{t(copiedField === callback ? "admin.v2.chat_copied" : "admin.v2.chat_copy_url")}</span>
                  </Button>
                </div>
                <small>{t(guided ? `admin.v2.chat_callback_help_${selected.provider}` : "admin.v2.chat_callback_help_gateway")}</small>
                {nativeTelegram ? (
                  <div className="adm-chat-section-actions">
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={busy}
                      loading={busyAction === "register"}
                      onClick={async () => {
                        const label = t("admin.v2.chat_register");
                        if (await confirm({ title: label, message: t("admin.v2.chat_replace"), confirmLabel: label, tone: "danger" })) {
                          await provision("register", () => registerTelegramWebhook(selected.id));
                        }
                      }}
                    >
                      {t("admin.v2.chat_register")}
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </ChannelSection>

          {guided ? (
            <ChannelSection
              title={t("admin.v2.channel_link_title")}
              step={active ? undefined : "4"}
              complete={paired}
              activeStep={nextStep === "pair"}
              target="pair"
              collapsed={paired && notice?.action !== "register"}
            >
              <form
                className="adm-chat-form compact"
                onSubmit={(event) => {
                  event.preventDefault();
                  void onLinkAccount();
                }}
                noValidate
              >
                {notice?.action === "register" ? (
                  <p role="status" className="adm-view-notice">
                    <StatusOk size={ICON.sm} aria-hidden="true" />
                    <span>{notice.message}</span>
                  </p>
                ) : null}
                <small>{t(nativeTelegram ? "admin.v2.telegram_link_help" : "admin.v2.channel_link_help")}</small>
                {!nativeTelegram ? (
                  <Field label={t("admin.v2.channel_handle")}>
                    <Input
                      name="feishu-user"
                      autoComplete="off"
                      spellCheck={false}
                      value={identityForm.userId}
                      disabled={busy}
                      onChange={(event) => setIdentityForm((prev) => ({ ...prev, userId: event.target.value }))}
                    />
                  </Field>
                ) : null}
                <Field label={t("admin.v2.channel_code")}>
                  <Input
                    name={`${selected.provider}-code`}
                    type="password"
                    autoComplete="new-password"
                    value={linkCode}
                    disabled={busy}
                    onChange={(event) => setLinkCode(event.target.value)}
                  />
                </Field>
                <div className="adm-chat-section-actions">
                  <Button
                    type="submit"
                    variant="secondary"
                    disabled={busy || !canLink}
                    loading={busyAction === "link"}
                  >
                    {t("admin.v2.channel_link_title")}
                  </Button>
                </div>
              </form>
            </ChannelSection>
          ) : null}

          {(!guided || selected.identityLinkCount > 0 || selected.allowedConversationCount > 0) ? (
            <div className="adm-chat-split">
              <ChannelSection
                title={t("admin.v2.chat_links_title")}
                step={guided || active ? undefined : "4"}
                complete={selected.identityLinkCount > 0}
                activeStep={nextStep === "links"}
                summaryMeta={<span className="tnum">{selected.identityLinkCount}</span>}
                target="links"
              >
                {!guided ? (
                  <form
                    className="adm-chat-form compact"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void onAddIdentity();
                    }}
                    noValidate
                  >
                    <Input
                      name="chat-external-user-id"
                      autoComplete="off"
                      spellCheck={false}
                      aria-label={t("admin.v2.chat_external_user")}
                      value={identityForm.externalUserId}
                      onChange={(event) =>
                        setIdentityForm((prev) => ({ ...prev, externalUserId: event.target.value }))
                      }
                      placeholder={`${t("admin.v2.chat_external_user")}…`}
                    />
                    <Input
                      name="chat-user-id"
                      autoComplete="off"
                      spellCheck={false}
                      aria-label={t("admin.v2.placeholder_user_id")}
                      value={identityForm.userId}
                      onChange={(event) =>
                        setIdentityForm((prev) => ({
                          ...prev,
                          userId: event.target.value,
                          defaultAgentId: "",
                        }))
                      }
                      placeholder={`${t("admin.v2.placeholder_user_id")}…`}
                    />
                    <Select
                      name="chat-default-agent-id"
                      value={identityForm.defaultAgentId || null}
                      onValueChange={(value) =>
                        setIdentityForm((prev) => ({ ...prev, defaultAgentId: value ?? "" }))
                      }
                      onOpenChange={(open) => {
                        setAgentPickerOpen(open);
                        if (open) roster.resetTab();
                      }}
                    >
                      <SelectTrigger
                        className="w-full"
                        aria-label={t("admin.v2.chat_agent_placeholder")}
                      >
                        <SelectValue placeholder={t("admin.v2.chat_agent_placeholder")}>
                          {(value: string | null) => {
                            if (!value) return t("admin.v2.chat_agent_placeholder");
                            const agent = identityAgentOptions.find((a) => a.id === value);
                            return agent ? <RosterTriggerValue agent={agent} /> : value;
                          }}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent
                        alignItemWithTrigger={false}
                        onKeyDownCapture={roster.onKeyDownCapture}
                        header={roster.header}
                      >
                        <SelectGroup aria-label={rosterLabel(rosterTabs, roster.tab)}>
                          {identityAgentOptions.map((agent) => (
                            <RosterAgentItem key={agent.id} value={agent.id} agent={agent} />
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                    <Button
                      type="submit"
                      variant="secondary"
                      disabled={busy}
                      loading={busyAction === "identity"}
                    >
                      {t("admin.v2.chat_add_link")}
                    </Button>
                  </form>
                ) : null}
                {selected.identityLinks.length > 0 ? (
                  <ul className="adm-chat-rows">
                    {selected.identityLinks.map((link) => (
                      <li key={link.id}>
                        <span>
                          <strong translate="no">@{link.userId}</strong>
                          <small className="code" translate="no">{link.externalUserId}</small>
                        </span>
                        <Button
                          variant="ghost"
                          danger
                          type="button"
                          disabled={busy}
                          onClick={() => void onDeleteIdentityLink(link)}
                          aria-label={t("admin.v2.chat_delete_link")}
                        >
                          <AdminDelete size={ICON.sm} aria-hidden="true" />
                        </Button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="adm-chat-rows-empty">—</p>
                )}
              </ChannelSection>

              <ChannelSection
                title={t("admin.v2.chat_allow_title")}
                step={guided || active ? undefined : "5"}
                complete={selected.allowedConversationCount > 0}
                activeStep={nextStep === "allowlist"}
                summaryMeta={<span className="tnum">{selected.allowedConversationCount}</span>}
                target="allowlist"
              >
                {!guided ? (
                  <form
                    className="adm-chat-form compact"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void onAddConversation();
                    }}
                    noValidate
                  >
                    <Input
                      name="chat-conversation-id"
                      autoComplete="off"
                      spellCheck={false}
                      aria-label={t("admin.v2.chat_conversation_id")}
                      value={conversationForm.conversationId}
                      onChange={(event) =>
                        setConversationForm((prev) => ({ ...prev, conversationId: event.target.value }))
                      }
                      placeholder={`${t("admin.v2.chat_conversation_id")}…`}
                    />
                    <Input
                      name="chat-thread-id"
                      autoComplete="off"
                      spellCheck={false}
                      aria-label={t("admin.v2.chat_thread_optional")}
                      value={conversationForm.threadId}
                      onChange={(event) =>
                        setConversationForm((prev) => ({ ...prev, threadId: event.target.value }))
                      }
                      placeholder={`${t("admin.v2.chat_thread_optional")}…`}
                    />
                    <Input
                      name="chat-conversation-label"
                      autoComplete="off"
                      aria-label={t("admin.v2.chat_label")}
                      value={conversationForm.label}
                      onChange={(event) =>
                        setConversationForm((prev) => ({ ...prev, label: event.target.value }))
                      }
                      placeholder={`${t("admin.v2.chat_label")}…`}
                    />
                    <Button
                      type="submit"
                      variant="secondary"
                      disabled={busy}
                      loading={busyAction === "conversation"}
                    >
                      {t("admin.v2.chat_add_allow")}
                    </Button>
                  </form>
                ) : null}
                {selected.allowedConversations.length > 0 ? (
                  <ul className="adm-chat-rows">
                    {selected.allowedConversations.map((conversation) => (
                      <li key={conversation.id}>
                        <span>
                          <strong>{conversation.label}</strong>
                          <small className="code" translate="no">{conversation.conversationId}</small>
                        </span>
                        <Button
                          variant="ghost"
                          danger
                          type="button"
                          disabled={busy}
                          onClick={() => void onDeleteConversation(conversation)}
                          aria-label={t("admin.v2.chat_delete_allow")}
                        >
                          <AdminDelete size={ICON.sm} aria-hidden="true" />
                        </Button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="adm-chat-rows-empty">—</p>
                )}
              </ChannelSection>
            </div>
          ) : null}

          <ChannelSection
            target="activation"
            title={t("admin.v2.chat_live_title")}
            step={active ? undefined : guided ? "5" : "6"}
            complete={active}
            activeStep={nextStep === "activation"}
          >
            <div className="adm-chat-actions">
              <Button
                type="button"
                variant="secondary"
                onClick={() => void onCheck()}
                disabled={busy || !ready}
                loading={busyAction === "check"}
              >
                {t("admin.v2.chat_check")}
              </Button>
              {!active ? (
                <Button
                  type="button"
                  onClick={() => void onActivate()}
                  disabled={busy || !selected.health.ok || !ready}
                  loading={busyAction === "activate"}
                >
                  {t("admin.v2.chat_activate")}
                </Button>
              ) : null}
            </div>
            {selected.health.message ? (
              <p className={`adm-chat-status-note${selected.health.ok ? " is-ok" : " is-warn"}`} role="status">
                {selected.health.ok
                  ? <StatusOk size={ICON.xs} aria-hidden="true" />
                  : <StatusWarn size={ICON.xs} aria-hidden="true" />}
                <span>{selected.health.message}</span>
              </p>
            ) : null}
          </ChannelSection>

          {active ? (
            <div className="adm-chat-success" tabIndex={-1} data-channel-step="success">
              <div className="adm-chat-success-head">
                <StatusOk size={ICON.sm} aria-hidden="true" />
                <strong role="status">{t("admin.v2.chat_activated", { name: selected.displayName })}</strong>
              </div>
              {guided ? (
                <>
                  <p>{t("admin.v2.channel_next")}</p>
                  <a className="record-inline-action adm-chat-next-link" href="/projects">
                    <span>{t("workflow.open_projects")}</span>
                    <ActionPrompt size={ICON.xs} aria-hidden="true" />
                  </a>
                </>
              ) : null}
            </div>
          ) : null}
        </>
      ) : (
        <RelayEmptyState
          fill
          title={t("admin.v2.chat_select_empty")}
          body={t("admin.v2.chat_select_empty_body")}
          titleId="channels-select-empty"
        />
      )}
    </section>
  );
}
