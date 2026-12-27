"use client";

import { type ReactNode, type RefObject, useEffect, useRef } from "react";
import {
  ActionApprove,
  ActionPrompt,
  AdminUsers,
  AdminLocked,
  AdminVerified,
  DisclosureChevron,
  ICON,
  NavConnections,
} from "../icons";
import { ProviderGlyph } from "../ProviderGlyph";
import { FeishuGuide, FeishuPermissions } from "./FeishuGuide";
import { useTranslation } from "react-i18next";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import type { ChatIntegration, ChatProvider, Tone } from "../../types";
/**
 * Channel presentation primitives, split out of a 1072-line ChannelsView.tsx:
 * the provider glyph and avatar, the status readiness derivation, the create
 * form, and the numbered section wrapper.
 *
 * Every one of these already had an explicit prop interface — they were
 * standalone components sharing a file with the view that renders them, not
 * with anything that reads its state.
 */

/** The credential a Telegram channel needs. Lives here with the form that
 *  renders it and the readiness check that reads it. */
export const TELEGRAM_CREDENTIAL_FIELDS = [
  { key: "botToken", secret: true, labelKey: "admin.v2.chat_field_bot_token" },
] as const;

export function credentialFields(provider: ChatProvider) {
  return provider === "feishu" ? [
    { key: "appId", secret: false, labelKey: "admin.v2.feishu_app_id" },
    { key: "appSecret", secret: true, labelKey: "admin.v2.feishu_app_secret" },
    { key: "verificationToken", secret: true, labelKey: "admin.v2.feishu_token" },
  ] as const : TELEGRAM_CREDENTIAL_FIELDS;
}

export function providerLabel(provider: ChatProvider): string {
  return provider[0].toUpperCase() + provider.slice(1);
}

export function ProviderAvatar({ provider, size }: { provider: ChatProvider; size?: "lg" }) {
  return (
    <span
      className={`adm-chat-avatar${size ? ` adm-chat-avatar--${size}` : ""}`}
      data-provider={provider}
      aria-hidden="true"
    >
      <ProviderGlyph provider={provider} />
    </span>
  );
}

// Canonical tone semantics (see lib/statusTone.ts): a healthy integration is
// good, a degraded one is warn (queued/impaired), and anything else — a draft,
// or one an operator switched off — is neutral. Disabled is a decision, not a
// fault: painting it --err made a deliberately paused channel read as broken,
// and a real fault already has its own channel in `health` (the "Bot token
// rejected" line under the name).
export function statusTone(status: ChatIntegration["status"]): Tone {
  if (status === "active") return "good";
  if (status === "degraded") return "warn";
  return "neutral";
}

export function readiness(integration: ChatIntegration): Array<{
  key: string;
  labelKey: string;
  ready: boolean;
  icon: typeof AdminLocked;
}> {
  return [
    ...(integration.provider === "telegram" || integration.provider === "feishu"
      ? [{
          key: "callback",
          labelKey: "admin.v2.chat_readiness_callback",
          ready: typeof integration.config.publicBaseUrl === "string" && Boolean(normalizePublicBaseUrl(integration.config.publicBaseUrl)),
          icon: NavConnections,
        }]
      : []),
    { key: "secrets", labelKey: "admin.v2.chat_readiness_secrets", ready: integration.secretConfigured, icon: AdminLocked },
    { key: "links", labelKey: "admin.v2.chat_readiness_identity", ready: integration.identityLinkCount > 0, icon: AdminUsers },
    { key: "allowlist", labelKey: "admin.v2.chat_readiness_allowlist", ready: integration.allowedConversationCount > 0, icon: AdminVerified },
  ];
}

export function normalizePublicBaseUrl(value: string): string | undefined {
  if (!value || /\s|\\/.test(value)) return undefined;
  try {
    const parsed = new URL(value);
    if (
      parsed.protocol !== "https:"
      || parsed.username
      || parsed.password
      || parsed.search
      || parsed.hash
      || parsed.pathname !== "/"
    ) {
      return undefined;
    }
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return undefined;
  }
}

export function ChannelCreateForm({
  provider, onProviderChange,
  displayName,
  tenantId,
  publicBaseUrl,
  credentials,
  busy,
  error,
  fieldErrors,
  displayNameRef,
  publicBaseUrlRef,
  credentialRefs, invalidCredential,
  onDisplayNameChange,
  onTenantIdChange,
  onPublicBaseUrlChange,
  onCredentialChange,
  onSubmit,
  submitLabel,
  externalSubmit,
  idPrefix = "chat",
}: {
  provider: "feishu" | "telegram";
  onProviderChange: (value: "feishu" | "telegram") => void;
  displayName: string;
  tenantId: string;
  publicBaseUrl: string;
  credentials: Record<string, string>;
  busy: boolean;
  error?: string | null;
  fieldErrors: { displayName?: string; publicBaseUrl?: string; credential?: string };
  displayNameRef: RefObject<HTMLInputElement | null>;
  publicBaseUrlRef: RefObject<HTMLInputElement | null>;
  credentialRefs: RefObject<Record<string, HTMLInputElement | null>>;
  invalidCredential?: string;
  onDisplayNameChange: (value: string) => void;
  onTenantIdChange: (value: string) => void;
  onPublicBaseUrlChange: (value: string) => void;
  onCredentialChange: (key: string, value: string) => void;
  onSubmit: () => void;
  submitLabel: string;
  externalSubmit?: boolean;
  idPrefix?: string;
}) {
  const { t } = useTranslation();
  const errorRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (error) errorRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [error]);
  return (
    <form
      id={`${idPrefix}-form`}
      className="adm-chat-form"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
      noValidate
    >
      <ChannelSection title={t("admin.v2.chat_provider")} step="1">
        <RadioGroup<"telegram" | "feishu"> aria-label={t("admin.v2.chat_provider")} className="adm-chat-providers"
          value={provider} onValueChange={onProviderChange} disabled={busy}>
          <label className="adm-chat-provider-option">
            <RadioGroupItem value="telegram" />
            <span className="adm-chat-provider-glyph" aria-hidden="true"><ProviderGlyph provider="telegram" /></span>
            <span>Telegram</span>
          </label>
          <label className="adm-chat-provider-option">
            <RadioGroupItem value="feishu" />
            <span className="adm-chat-provider-glyph" aria-hidden="true"><ProviderGlyph provider="feishu" /></span>
            <span>Feishu / 飞书</span>
          </label>
        </RadioGroup>
      </ChannelSection>
      <div className="adm-chat-guide">
        <strong>{t("admin.v2.chat_before_setup")}</strong>
        <ol>
          <li>
            <a
              href={provider === "feishu" ? "https://open.feishu.cn/app" : "https://t.me/BotFather"}
              target="_blank"
              rel="noopener noreferrer"
              className="adm-chat-external-link"
            >
              <span>{t(provider === "feishu" ? "admin.v2.chat_open_feishu" : "admin.v2.chat_open_telegram")}</span>
              <ActionPrompt size={ICON.xs} aria-hidden="true" />
            </a>
          </li>
          <li>
            {t(provider === "feishu" ? "admin.v2.chat_prepare_feishu" : "admin.v2.chat_prepare_telegram")}
            {provider === "feishu" && <FeishuPermissions />}
          </li>
          <li>{t(provider === "feishu" ? "admin.v2.chat_credentials_feishu" : "admin.v2.chat_credentials_telegram")}</li>
        </ol>
      </div>
      {provider === "feishu" && <FeishuGuide />}
      <ChannelSection title={t("admin.v2.chat_connection_title")} step="2">
        <div className="adm-chat-fields">
          <Field
            label={t("admin.v2.chat_display_name")}
            error={fieldErrors.displayName}
            errorId={`${idPrefix}-display-name-error`}
          >
            <Input
              ref={displayNameRef}
              data-modal-initial-focus
              name={`${idPrefix}-display-name`}
              autoComplete="organization"
              value={displayName}
              onChange={(event) => onDisplayNameChange(event.target.value)}
              placeholder={`${providerLabel(provider)} Bot…`}
              aria-invalid={Boolean(fieldErrors.displayName) || undefined}
              aria-describedby={fieldErrors.displayName ? `${idPrefix}-display-name-error` : undefined}
            />
          </Field>
          {provider === "feishu" && <Field label={t("admin.v2.chat_tenant")} optional={t("admin.v2.optional")}>
            <Input
              name={`${idPrefix}-tenant-id`}
              autoComplete="off"
              spellCheck={false}
              value={tenantId}
              onChange={(event) => onTenantIdChange(event.target.value)}
              placeholder={`${t("admin.v2.optional")}…`}
            />
          </Field>}
          <Field
            label={t("admin.v2.chat_public_url")}
            hint={t("admin.v2.chat_public_url_help")}
            error={fieldErrors.publicBaseUrl}
            errorId={`${idPrefix}-public-base-url-error`}
          >
            <Input
              ref={publicBaseUrlRef}
              name={`${idPrefix}-public-base-url`}
              type="url"
              autoComplete="url"
              spellCheck={false}
              value={publicBaseUrl}
              onChange={(event) => onPublicBaseUrlChange(event.target.value)}
              placeholder="https://relay.example.com" // taste-skill-ignore: RFC 2606 example domain
              aria-invalid={Boolean(fieldErrors.publicBaseUrl) || undefined}
              aria-describedby={fieldErrors.publicBaseUrl ? `${idPrefix}-public-base-url-error` : undefined}
            />
          </Field>
          {credentialFields(provider).map((field) => (
            <Field
              key={field.key}
              label={t(field.labelKey)}
              error={invalidCredential === field.key ? fieldErrors.credential : undefined}
              errorId={`${idPrefix}-${field.key}-error`}
            >
              <Input
                ref={input => { credentialRefs.current[field.key] = input; }}
                name={`${idPrefix}-${field.key}`}
                autoComplete={field.secret ? "new-password" : "off"}
                spellCheck={false}
                value={credentials[field.key] ?? ""}
                onChange={(event) => onCredentialChange(field.key, event.target.value)}
                type={field.secret ? "password" : "text"}
                placeholder={`${t(field.labelKey)}…`}
                aria-invalid={invalidCredential === field.key || undefined}
                aria-describedby={invalidCredential === field.key ? `${idPrefix}-${field.key}-error` : undefined}
              />
            </Field>
          ))}
        </div>
      </ChannelSection>
      <small className="detail-hint">{t(provider === "telegram" ? "admin.v2.chat_telegram_create_help" : "admin.v2.feishu_create_help")}</small>
      {error && <p role="alert" className="text-destructive" ref={errorRef}>{error}</p>}
      {!externalSubmit && (
        <Button type="submit" loading={busy} loadingLabel={t("admin.creating")}>
          <NavConnections size={ICON.md} aria-hidden="true" />
          <span>{submitLabel}</span>
        </Button>
      )}
    </form>
  );
}

export function ChannelSection({
  title,
  step,
  complete,
  activeStep,
  summaryMeta,
  children,
  className = "",
  target,
  collapsed,
}: {
  title: string;
  step?: string;
  complete?: boolean;
  activeStep?: boolean;
  summaryMeta?: ReactNode;
  children: ReactNode;
  className?: string;
  target?: string;
  collapsed?: boolean;
}) {
  const stepClass = [
    "adm-chat-section-step",
    complete ? "is-complete" : activeStep ? "is-active" : "",
  ].filter(Boolean).join(" ");

  const heading = (
    <>
      {step ? (
        <span className={stepClass} aria-hidden="true">
          {complete ? <ActionApprove size={ICON.xs} /> : step}
        </span>
      ) : null}
      <h3 className="strong-caption m-0">{title}</h3>
      {summaryMeta ? <span className="adm-chat-section-meta">{summaryMeta}</span> : null}
    </>
  );
  const props = {
    className: `adm-chat-section ${className}`.trim(),
    "data-channel-step": target,
    tabIndex: target ? -1 : undefined,
  };
  if (collapsed !== undefined) {
    return (
      <details {...props} open={!collapsed}>
        <summary className="adm-chat-section-head inline-cluster adm-chat-section-summary">
          {heading}
          <DisclosureChevron size={ICON.sm} className="adm-chat-section-chevron" aria-hidden="true" />
        </summary>
        <div className="adm-chat-section-body">{children}</div>
      </details>
    );
  }
  return (
    <section {...props}>
      <header className="adm-chat-section-head inline-cluster">{heading}</header>
      <div className="adm-chat-section-body">{children}</div>
    </section>
  );
}
