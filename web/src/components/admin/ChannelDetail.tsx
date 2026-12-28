"use client";

import Image from "next/image";
import styles from "./ChannelDetail.module.css";
import { SummaryStrip } from "./SummaryStrip";
import { useRef, useState, type MouseEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ProjectReportLink } from "../ProjectReportLink";
import { FeishuGuide } from "./FeishuGuide";
import { useTranslation } from "react-i18next";
import {
  bindChannelProjectBot,
  deleteChatAllowedConversation,
  deleteChatIdentityLink,
  linkChannelAccount,
  registerTelegramWebhook,
  rotateTelegramWebhookSecret,
  updateChatIntegration,
} from "../../api";
import { PROJECTS_QUERY_KEY, PROJECT_DIRECTORY_ENTRY_QUERY_KEY, PROJECT_RECORD_QUERY_KEY, projectDirectoryOptions } from "../../hooks/projectQueries";
import { navigateToAppPath } from "../../lib/appRoute";
import type { ChatIntegration, ProjectListItem } from "../../types";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ProjectMark } from "../ProjectMark";
import {
  ActionApprove,
  ActionCopy,
  ActionPrompt,
  AdminDelete,
  AVATAR, ICON,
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
  onError: (message: string | null) => void;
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
  const queryClient = useQueryClient();
  const directory = useQuery(projectDirectoryOptions());
  const panelRef = useRef<HTMLElement>(null);
  const [editPublicBaseUrl, setEditPublicBaseUrl] = useState("");
  const [editCredentials, setEditCredentials] = useState<Record<string, string>>({});
  const [linkCode, setLinkCode] = useState("");
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [bindingBusy, setBindingBusy] = useState(false);
  const [bindingNotice, setBindingNotice] = useState<string | null>(null);
  useKeyChange(selected, (next) => {
    if (!next) return;
    setSelectedProjectId("");
    setBindingNotice(null);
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

  const telegram = selected?.provider === "telegram";
  const providerField = telegram ? "telegramIntegrationId" : "feishuIntegrationId";
  const activeProjects = (directory.isError ? [] : directory.data ?? []).filter((project) => !project.archivedAt);
  const eligibleProjects = activeProjects.filter((project) => project.enabled !== false && Boolean(project.botAgent));
  const boundProject: ProjectListItem | null = selected
    ? activeProjects.find((project) => project[providerField] === selected.id) ?? null
    : null;
  const canBindProjectBot = Boolean(
    selected
    && selected.status === "active"
    && selected.identityLinkCount > 0
    && (!telegram || selected.config.delivery === "relay"),
  );
  const targetProject = eligibleProjects.find((project) => project.id === selectedProjectId);
  const effectiveProjectChoice = targetProject?.id ?? "";
  const isActionBusy = busy || bindingBusy;
  const { copy, copiedField } = useCopyFeedback();
  const active = selected?.status === "active";
  const checks = selected ? readiness(selected) : [];
  const ready = checks.every((item) => item.ready);
  const paired = Boolean(selected?.identityLinkCount && selected.allowedConversationCount);
  const callback = selected && typeof selected.config.publicBaseUrl === "string"
    ? `${selected.config.publicBaseUrl.replace(/\/+$/, "")}/api/v1/${selected.provider}/events/${selected.id}`
    : "";
  // A credential probe cannot confirm delivery. Only claim verification after
  // successful registration or a fresh /link exchange for this connection.
  const [verified, setVerified] = useState(false);
  useKeyChange(callback, () => setVerified(false));
  useKeyChange(notice, (result) => {
    if (result && telegram) setVerified(true);
  });
  const canLink = Boolean(linkCode.trim());

  // Highlight the single next incomplete step so the operator's eye lands on
  // the action that moves the channel toward active.
  const callbackReady = Boolean(callback);
  const nextStep = active
    ? null
    : !callbackReady || (telegram && !verified && !paired)
      ? "callback"
      : !paired ? "pair" : "activation";

  function jumpToSection(stepKey: string) {
    const targetName = stepKey === "project-bot" || stepKey === "callback"
      ? stepKey
      : stepKey === "secrets"
        ? "advanced"
        : stepKey === "links"
          ? (!paired ? "pair" : "links")
          : (!paired ? "pair" : "allowlist");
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
      selected.id, { provider, code },
    ));
    if (saved) {
      setVerified(true);
      setLinkCode("");
    }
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

  function openProject(event: MouseEvent<HTMLAnchorElement>, path: string) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) {
      return;
    }
    event.preventDefault();
    void navigateToAppPath(path);
  }

  async function onBindProjectBot(nextProjectId: string | null) {
    if (!selected || isActionBusy) return;
    if (nextProjectId === null) {
      if (!boundProject) return;
      const ok = await confirm({
        title: t("admin.v2.chat_unbind_confirm", { project: boundProject.name }),
        message: t("admin.v2.chat_unbind_message"),
        confirmLabel: t("admin.v2.chat_unbind_action"),
        tone: "danger",
      });
      if (!ok) return;
    } else {
      if (!targetProject || targetProject.id !== nextProjectId) return;
      const project = targetProject.name;
      const replaces = targetProject[providerField] && targetProject[providerField] !== selected.id;
      if (boundProject || replaces) {
        const ok = await confirm({
          title: boundProject
            ? t("admin.v2.chat_move_confirm", { channel: selected.displayName, source: boundProject.name, project })
            : t("admin.v2.chat_replace_binding_confirm", { project }),
          message: [
            boundProject && t("admin.v2.chat_move_message", { source: boundProject.name }),
            replaces && t("admin.v2.chat_replace_binding_message", { project }),
          ].filter(Boolean).join(" "),
          confirmLabel: t(boundProject ? "admin.v2.chat_switch_bind_action" : "admin.v2.chat_bind_action"),
        });
        if (!ok) return;
      }
    }
    onError(null);
    setBindingBusy(true);
    setBindingNotice(null);
    try {
      const result = await bindChannelProjectBot(
        selected.id, nextProjectId, boundProject?.id ?? null,
        nextProjectId ? targetProject?.[providerField] ?? null : null,
      );
      setSelectedProjectId("");
      setBindingNotice(
        result.boundProject
          ? t("admin.v2.chat_bound_notice", {
            project: result.boundProject.name,
            bot: result.boundProject.botName ? `@${result.boundProject.botName}` : t("project.roles.project_manager"),
          })
          : t("admin.v2.chat_unbound_notice"),
      );
    } catch (err) {
      onError(t("admin.v2.action_failed", { message: err instanceof Error ? err.message : String(err) }));
    } finally {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: PROJECTS_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: PROJECT_DIRECTORY_ENTRY_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: PROJECT_RECORD_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: ["project-manager"] }),
        queryClient.invalidateQueries({ queryKey: ["channel-project"] }),
        queryClient.invalidateQueries({ queryKey: ["chat-integrations"] }),
      ]);
      setBindingBusy(false);
    }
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
            />
          </header>

          {boundProject ? (
            <div className="adm-chat-bound-banner" role="region" aria-label={t("admin.v2.chat_project_bot_title")}>
              <div className="adm-chat-bound-banner-info">
                {boundProject.botAgent?.profileImageUrl ? (
                  <Image
                    unoptimized width={AVATAR.md} height={AVATAR.md}
                    src={boundProject.botAgent.profileImageUrl}
                    alt=""
                    className="adm-chat-bound-avatar"
                  />
                ) : (
                  <span className="adm-chat-bound-avatar adm-chat-bound-avatar--fallback inline-flex items-center justify-center text-(--ink-2)">
                    <ProjectMark size={ICON.md} />
                  </span>
                )}
                <div className="adm-chat-bound-banner-text label-stack">
                  <span className="adm-chat-bound-eyebrow">
                    <StatusOk size={ICON.xs} aria-hidden="true" />
                    <span>{t("admin.v2.chat_bound_badge")}</span>
                  </span>
                  <div className="adm-chat-bound-identity">
                    <span className="adm-chat-bound-project-name">{boundProject.name}</span>
                    {boundProject.botName ? (
                      <span className="adm-chat-bound-bot-pill" translate="no">@{boundProject.botName}</span>
                    ) : null}
                  </div>
                  <ProjectReportLink projectId={boundProject.id} />
                </div>
              </div>
              <div className="adm-chat-bound-actions inline-cluster flex-wrap">
                <a
                  className="record-inline-action"
                  href={`/projects/${encodeURIComponent(boundProject.id)}`}
                  onClick={(event) => openProject(event, `/projects/${encodeURIComponent(boundProject.id)}`)}
                >
                  {t("admin.v2.chat_open_project")}
                </a>
                {canBindProjectBot && eligibleProjects.some(project => project.id !== boundProject.id) && (
                  <Button type="button" variant="outline" size="sm" disabled={isActionBusy}
                    onClick={() => jumpToSection("project-bot")}>
                    {t("admin.v2.chat_switch_bind_action")}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  danger
                  disabled={isActionBusy}
                  loading={bindingBusy}
                  onClick={() => void onBindProjectBot(null)}
                >
                  {t("admin.v2.chat_unbind_action")}
                </Button>
              </div>
            </div>
          ) : null}

          {error ? (
            <div role="alert" className="adm-chat-error-banner" tabIndex={-1} data-channel-step="error">
              <StatusError size={ICON.sm} aria-hidden="true" />
              <span>{error}</span>
            </div>
          ) : null}

          <SummaryStrip role="list" aria-label={t("admin.v2.chat_readiness_label")}>
            {checks.map((item) => {
              const Icon = item.icon;
              const isCallback = item.key === "callback";
              const confirmed = item.ready && (!isCallback || verified);
              const state = !item.ready ? "chat_pending" : isCallback && verified ? "chat_verified" : "chat_configured";
              return (
                <div key={item.key} role="listitem">
                  <button
                    type="button"
                    className={styles.ready}
                    data-state={confirmed ? "ready" : item.ready ? "configured" : "pending"}
                    onClick={() => jumpToSection(item.key)}
                  >
                    <span className={styles.readyHead}>
                      <Icon size={ICON.sm} aria-hidden="true" />
                      <span className="truncate">{t(item.labelKey)}</span>
                    </span>
                    <small className={styles.readyState}>
                      {confirmed ? <StatusOk size={ICON.xs} aria-hidden="true" /> : null}
                      <span>{t(`admin.v2.${state}`)}</span>
                    </small>
                  </button>
                </div>
              );
            })}
          </SummaryStrip>

          {selected.provider === "feishu" && <FeishuGuide key={selected.id} channel={selected} />}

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
            collapsed={active || paired}
          >
            {typeof selected.config.publicBaseUrl === "string" ? (
              <div className="flex flex-col gap-(--sp-2)">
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
                <small className="detail-hint">{t(`admin.v2.chat_callback_help_${selected.provider}`)}</small>
                {telegram ? (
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
              <small className="detail-hint">{t(telegram ? "admin.v2.telegram_link_help" : "admin.v2.channel_link_help")}</small>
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

          {(selected.identityLinkCount > 0 || selected.allowedConversationCount > 0) ? (
            <div className="adm-chat-split">
              <ChannelSection
                title={t("admin.v2.chat_links_title")}
                complete={selected.identityLinkCount > 0}
                summaryMeta={<span className="tnum">{selected.identityLinkCount}</span>}
                target="links"
              >
                {selected.identityLinks.length > 0 ? (
                  <ul className="adm-chat-rows">
                    {selected.identityLinks.map((link) => (
                      <li key={link.id}>
                        <span className="label-stack">
                          <strong className="primary-name truncate" translate="no">@{link.userId}</strong>
                          <small className="code" translate="no">{link.externalUserId}</small>
                        </span>
                        <Button
                          variant="ghost"
                          size="icon-dense"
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
                complete={selected.allowedConversationCount > 0}
                summaryMeta={<span className="tnum">{selected.allowedConversationCount}</span>}
                target="allowlist"
              >
                {selected.allowedConversations.length > 0 ? (
                  <ul className="adm-chat-rows">
                    {selected.allowedConversations.map((conversation) => (
                      <li key={conversation.id}>
                        <span className="label-stack">
                          <strong className="primary-name truncate">{conversation.label}</strong>
                          <small className="code" translate="no">{conversation.conversationId}</small>
                        </span>
                        <Button
                          variant="ghost"
                          size="icon-dense"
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
            step={active ? undefined : "5"}
            complete={active}
            activeStep={nextStep === "activation"}
          >
            <div className="adm-chat-actions flex flex-wrap gap-(--sp-2)">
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

          <ChannelSection
            target="project-bot"
            title={t("admin.v2.chat_project_bot_title")}
            complete={Boolean(boundProject)}
            summaryMeta={directory.isPending ? t("admin.v2.chat_projects_loading")
              : directory.isError ? t("admin.v2.chat_binding_unavailable") : boundProject ? (
              <span className="adm-chat-bound-summary">
                {boundProject.name}{boundProject.botName ? ` · @${boundProject.botName}` : ""}
              </span>
            ) : (
              <span>{t("admin.v2.chat_unbound")}</span>
            )}
          >
            {bindingNotice ? (
              <p role="status" className="adm-view-notice">
                <StatusOk size={ICON.sm} aria-hidden="true" />
                <span>{bindingNotice}</span>
              </p>
            ) : null}

            {directory.isPending ? null : directory.isError ? (
              <div role="alert" className="adm-chat-inline-warn">
                <StatusWarn size={ICON.sm} aria-hidden="true" />
                <span>{t("admin.v2.chat_projects_error")}</span>
                <Button type="button" size="xs" variant="outline" onClick={() => void directory.refetch()}>
                  {t("admin.v2.retry")}
                </Button>
              </div>
            ) : !canBindProjectBot && !boundProject ? (
              <p className="adm-chat-bind-hint">{t("admin.v2.chat_bind_requires_active")}</p>
            ) : eligibleProjects.length === 0 && !boundProject ? (
              <div className="adm-chat-bind-empty">
                <p>{t("admin.v2.chat_no_project_bots")}</p>
              </div>
            ) : (
              <div className="adm-chat-bind-controls flex flex-col gap-(--sp-3)">
                <p className="adm-chat-bind-hint">
                  {boundProject ? t("admin.v2.chat_bind_switch_hint") : t("admin.v2.chat_bind_hint")}
                </p>
                {canBindProjectBot && eligibleProjects.length > 0 ? (
                  <div className="adm-chat-bind-row inline-cluster flex-wrap">
                    <Select
                      value={effectiveProjectChoice}
                      onValueChange={(next) => setSelectedProjectId(next ?? "")}
                      disabled={isActionBusy}
                    >
                      <SelectTrigger
                        size="sm"
                        className="adm-chat-bind-select"
                        aria-label={t("admin.v2.chat_project_bot_select")}
                      >
                        <SelectValue placeholder={t("admin.v2.chat_project_bot_placeholder")}>
                          {(value: string | null) => {
                            if (!value) return t("admin.v2.chat_project_bot_placeholder");
                            const match = eligibleProjects.find((item) => item.id === value);
                            if (!match) return t("admin.v2.chat_project_bot_placeholder");
                            return match.botName ? `${match.name} (@${match.botName})` : match.name;
                          }}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent align="start" alignItemWithTrigger={false}>
                        {eligibleProjects.map((project) => {
                          const hasOtherChannel = Boolean(project[providerField] && project[providerField] !== selected.id);
                          return (
                            <SelectItem key={project.id} value={project.id}>
                              <span className="adm-chat-bind-option label-stack">
                                <span className="adm-chat-bind-option-name truncate">
                                  {project.name}
                                  {project.botName ? ` (@${project.botName})` : ""}
                                </span>
                                {hasOtherChannel ? (
                                  <span className="adm-chat-bind-option-meta muted-meta">
                                    {t("admin.v2.chat_project_has_channel")}
                                  </span>
                                ) : null}
                              </span>
                            </SelectItem>
                          );
                        })}
                      </SelectContent>
                    </Select>
                    {effectiveProjectChoice && effectiveProjectChoice !== boundProject?.id && (
                      <ProjectReportLink projectId={effectiveProjectChoice} />
                    )}
                    <Button
                      type="button"
                      variant={active && !boundProject ? "default" : "secondary"}
                      size="sm"
                      disabled={
                        isActionBusy
                        || !effectiveProjectChoice
                        || effectiveProjectChoice === boundProject?.id
                      }
                      loading={bindingBusy}
                      onClick={() => void onBindProjectBot(effectiveProjectChoice)}
                    >
                      {t(boundProject ? "admin.v2.chat_switch_bind_action" : "admin.v2.chat_bind_action")}
                    </Button>
                    {boundProject ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        danger
                        disabled={isActionBusy}
                        onClick={() => void onBindProjectBot(null)}
                      >
                        {t("admin.v2.chat_unbind_action")}
                      </Button>
                    ) : null}
                  </div>
                ) : boundProject ? (
                  <div className="adm-chat-section-actions">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      danger
                      disabled={isActionBusy}
                      loading={bindingBusy}
                      onClick={() => void onBindProjectBot(null)}
                    >
                      {t("admin.v2.chat_unbind_action")}
                    </Button>
                  </div>
                ) : null}
              </div>
            )}
          </ChannelSection>

          {active && directory.isSuccess && !boundProject ? (
            <div className="adm-chat-success" tabIndex={-1} data-channel-step="success">
              <div className="adm-chat-success-head">
                <StatusOk size={ICON.sm} aria-hidden="true" />
                <strong role="status">{t("admin.v2.chat_activated", { name: selected.displayName })}</strong>
              </div>
              <p>{t("admin.v2.channel_next")}</p>
              <a
                className="record-inline-action adm-chat-next-link"
                href="/projects"
                onClick={(event) => openProject(event, "/projects")}
              >
                <span>{t("workflow.open_projects")}</span>
                <ActionPrompt size={ICON.xs} aria-hidden="true" />
              </a>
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
