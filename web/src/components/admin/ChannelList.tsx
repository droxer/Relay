"use client";

import { useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { projectDirectoryOptions } from "../../hooks/projectQueries";
import type { ChatIntegration } from "../../types";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { TonePill } from "../StatusPill";
import { ActionRemove, ActionSearch, ICON, RowOpen, StatusWarn } from "../icons";
import { ProviderAvatar, providerLabel, statusTone } from "./ChannelPrimitives";

export interface ChannelFilter {
  provider: "all" | "telegram" | "feishu";
  search: string;
}

export function ChannelList({ integrations, filter, onFilter, onSelect }: {
  integrations: ChatIntegration[];
  filter: ChannelFilter;
  onFilter: (value: ChannelFilter) => void;
  onSelect: (id: string) => void;
}) {
  const { t } = useTranslation();
  const searchRef = useRef<HTMLInputElement>(null);
  const directory = useQuery(projectDirectoryOptions());
  // The directory is owner-scoped. An empty match says nothing about other owners.
  const projects = new Map<string, string[]>();
  for (const project of directory.data ?? []) {
    if (project.archivedAt) continue;
    for (const id of [project.feishuIntegrationId, project.telegramIntegrationId]) {
      if (!id) continue;
      const names = projects.get(id) ?? [];
      names.push(project.name);
      projects.set(id, names);
    }
  }
  const activeCount = integrations.filter((item) => item.status === "active").length;
  const totalLinks = integrations.reduce((sum, item) => sum + item.identityLinkCount, 0);
  const search = filter.search.trim().toLocaleLowerCase();
  const rows = integrations.filter((channel) =>
    (filter.provider === "all" || filter.provider === channel.provider)
    && [channel.displayName, channel.provider, channel.id, channel.tenantId, ...(projects.get(channel.id) ?? [])]
      .some((value) => value?.toLocaleLowerCase().includes(search)),
  );
  const hasFilters = filter.provider !== "all" || filter.search.trim().length > 0;

  return (
    <section aria-label={t("admin.v2.chat_existing_title")} className="adm-chat-list-view">
      <div className="adm-chat-kpi-strip" role="region" aria-label={t("admin.v2.chat_metrics_label")}>
        <div className="adm-chat-kpi-cell">
          <span className="adm-chat-kpi-label">{t("admin.v2.chat_metric_channels")}</span>
          <span className="adm-chat-kpi-value tnum">{integrations.length}</span>
        </div>
        <div className="adm-chat-kpi-cell">
          <span className="adm-chat-kpi-label">{t("admin.v2.chat_metric_active")}</span>
          <span className="adm-chat-kpi-value tnum">
            {activeCount}
            <span className="adm-chat-kpi-suffix">/{integrations.length}</span>
          </span>
        </div>
        <div className="adm-chat-kpi-cell">
          <span className="adm-chat-kpi-label">{t("admin.v2.chat_metric_links")}</span>
          <span className="adm-chat-kpi-value tnum">{totalLinks}</span>
        </div>
      </div>

      <div className="adm-chat-toolbar">
        <div role="group" aria-label={t("admin.v2.chat_provider")} className="adm-chat-tabs">
          {(["all", "feishu", "telegram"] as const).map((provider) => {
            const selected = filter.provider === provider;
            const count = provider === "all"
              ? integrations.length
              : integrations.filter((item) => item.provider === provider).length;
            return (
              <button
                key={provider}
                type="button"
                className={`adm-chat-tab${selected ? " is-active" : ""}`}
                aria-pressed={selected}
                onClick={() => onFilter({ ...filter, provider })}
              >
                <span>{provider === "all" ? t("admin.v2.chat_all") : providerLabel(provider)}</span>
                <span className="adm-chat-tab-count tnum">{count}</span>
              </button>
            );
          })}
        </div>

        <div className="adm-chat-search">
          <ActionSearch size={ICON.sm} className="adm-chat-search-icon" aria-hidden="true" />
          <Input
            ref={searchRef}
            type="search"
            className="adm-chat-search-input"
            aria-label={t("admin.v2.chat_search")}
            placeholder={t("admin.v2.chat_search")}
            value={filter.search}
            onChange={(event) => onFilter({ ...filter, search: event.target.value })}
            onKeyDown={(event) => {
              if (event.key === "Escape" && filter.search) {
                event.preventDefault();
                onFilter({ ...filter, search: "" });
              }
            }}
          />
          {filter.search ? (
            <button
              type="button"
              className="adm-chat-search-clear"
              aria-label={t("admin.v2.chat_reset")}
              onClick={() => {
                onFilter({ ...filter, search: "" });
                searchRef.current?.focus();
              }}
            >
              <ActionRemove size={ICON.xs} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>

      {directory.isError ? (
        <div role="alert" className="adm-chat-inline-warn">
          <StatusWarn size={ICON.sm} aria-hidden="true" />
          <span>{t("admin.v2.chat_projects_error")}</span>
          <Button type="button" size="xs" variant="outline" onClick={() => void directory.refetch()}>
            {t("admin.v2.retry")}
          </Button>
        </div>
      ) : null}

      {rows.length > 0 ? (
        <div className="adm-chat-table-wrap">
          <div className="adm-chat-directory-head" aria-hidden="true">
            <span />
            <span>{t("admin.v2.chat_metric_channels")}</span>
            <span>{t("admin.v2.chat_your_projects")}</span>
            <span className="adm-chat-col-num">{t("admin.v2.chat_metric_links")}</span>
            <span className="adm-chat-col-status">{t("admin.v2.col_status")}</span>
            <span />
          </div>
          <ul className="adm-chat-directory">
            {rows.map((channel) => {
              const linkedProjects = projects.get(channel.id);
              return (
                <li key={channel.id}>
                  <button type="button" className="adm-chat-row" onClick={() => onSelect(channel.id)}>
                    <ProviderAvatar provider={channel.provider} size="lg" />
                    <span className="adm-chat-name">
                      <strong>{channel.displayName}</strong>
                      <span className="adm-chat-name-meta">
                        <small>{providerLabel(channel.provider)}{channel.tenantId ? ` · ${channel.tenantId}` : ""}</small>
                        <code translate="no">{channel.id}</code>
                      </span>
                    </span>
                    <span className="adm-chat-projects">
                      <small className="adm-chat-mobile-label">{t("admin.v2.chat_your_projects")}</small>
                      <span className={linkedProjects?.length ? "adm-chat-projects-value" : "adm-chat-dash"}>
                        {linkedProjects?.join(", ") ?? (directory.isPending ? "…" : "—")}
                      </span>
                    </span>
                    <span className="adm-chat-links tnum">
                      <small className="adm-chat-mobile-label">{t("admin.v2.chat_metric_links")} · </small>
                      {channel.identityLinkCount}
                    </span>
                    <TonePill tone={statusTone(channel.status)} label={t(`admin.v2.chat_status_${channel.status}`)} />
                    <RowOpen size={ICON.md} className="adm-chat-row-chevron" aria-hidden="true" />
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ) : (
        <div className="adm-chat-empty-filter">
          <p role="status">{t("admin.v2.chat_no_results")}</p>
          {hasFilters ? (
            <Button variant="outline" size="sm" onClick={() => onFilter({ provider: "all", search: "" })}>
              {t("admin.v2.chat_reset")}
            </Button>
          ) : null}
        </div>
      )}
    </section>
  );
}
