"use client";

import Image from "next/image";
import bindingStyles from "./ChannelBindingChip.module.css";
import toolbarStyles from "./ChannelToolbar.module.css";
import styles from "./ChannelList.module.css";
import { SummaryStrip } from "./SummaryStrip";
import { useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { projectDirectoryOptions } from "../../hooks/projectQueries";
import type { ChatIntegration, ProjectListItem } from "../../types";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { TonePill } from "../StatusPill";
import { RelayEmptyState } from "../RelayEmptyState";
import { ActionRemove, ActionSearch, AVATAR, ICON, NavChannels, RowOpen, StatusWarn } from "../icons";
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
  const bindingUnknown = directory.isPending || directory.isError;
  const boundProjects = new Map<string, ProjectListItem[]>();
  for (const project of bindingUnknown ? [] : directory.data ?? []) {
    if (project.archivedAt) continue;
    for (const id of [project.feishuIntegrationId, project.telegramIntegrationId]) {
      if (!id) continue;
      const list = boundProjects.get(id) ?? [];
      list.push(project);
      boundProjects.set(id, list);
    }
  }
  const activeCount = integrations.filter((item) => item.status === "active").length;
  const boundCount = integrations.filter((item) => (boundProjects.get(item.id)?.length ?? 0) > 0).length;
  const totalLinks = integrations.reduce((sum, item) => sum + item.identityLinkCount, 0);
  const search = filter.search.trim().toLocaleLowerCase();
  const rows = integrations.filter((channel) =>
    (filter.provider === "all" || filter.provider === channel.provider)
    && [
      channel.displayName,
      channel.provider,
      channel.id,
      channel.tenantId,
      ...(boundProjects.get(channel.id) ?? []).flatMap((project) => [project.name, project.botName]),
    ].some((value) => value?.toLocaleLowerCase().includes(search)),
  );
  const hasFilters = filter.provider !== "all" || filter.search.trim().length > 0;

  return (
    <section aria-label={t("admin.v2.chat_existing_title")} className="flex flex-col gap-(--sp-5)">
      <SummaryStrip role="region" aria-label={t("admin.v2.chat_metrics_label")}>
        <div className={styles.kpiCell}>
          <span className="micro-label">{t("admin.v2.chat_metric_channels")}</span>
          <span className="metric-number tnum">{integrations.length}</span>
        </div>
        <div className={styles.kpiCell}>
          <span className="micro-label">{t("admin.v2.chat_metric_active")}</span>
          <span className="metric-number tnum">
            {activeCount}
            <span className={styles.kpiSuffix}>/{integrations.length}</span>
          </span>
        </div>
        <div className={styles.kpiCell}>
          <span className="micro-label">{t("admin.v2.chat_metric_bound")}</span>
          <span className="metric-number tnum">
            {bindingUnknown ? "—" : boundCount}
            <span className={styles.kpiSuffix}>/{integrations.length}</span>
          </span>
        </div>
        <div className={styles.kpiCell}>
          <span className="micro-label">{t("admin.v2.chat_metric_links")}</span>
          <span className="metric-number tnum">{totalLinks}</span>
        </div>
      </SummaryStrip>

      <div className={toolbarStyles.toolbar}>
        <div role="group" aria-label={t("admin.v2.chat_provider")} className={toolbarStyles.tabs}>
          {(["all", "feishu", "telegram"] as const).map((provider) => {
            const selected = filter.provider === provider;
            const count = provider === "all"
              ? integrations.length
              : integrations.filter((item) => item.provider === provider).length;
            return (
              <button
                key={provider}
                type="button"
                className={toolbarStyles.tab}
                data-active={selected ? "" : undefined}
                aria-pressed={selected}
                onClick={() => onFilter({ ...filter, provider })}
              >
                <span>{provider === "all" ? t("admin.v2.chat_all") : providerLabel(provider)}</span>
                <span className={`${toolbarStyles.tabCount} tnum`}>{count}</span>
              </button>
            );
          })}
        </div>

        <div className={toolbarStyles.search}>
          <ActionSearch size={ICON.sm} className={toolbarStyles.searchIcon} aria-hidden="true" />
          <Input
            ref={searchRef}
            type="search"
            className={toolbarStyles.searchInput}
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
              className={toolbarStyles.searchClear}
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
        <div className={styles.tableWrap}>
          <div className={styles.directoryHead} aria-hidden="true">
            <span />
            <span>{t("admin.v2.chat_metric_channels")}</span>
            <span>{t("admin.v2.chat_project_bot_col")}</span>
            <span className={styles.colNum}>{t("admin.v2.chat_metric_links")}</span>
            <span className={styles.colStatus}>{t("admin.v2.col_status")}</span>
            <span />
          </div>
          <ul className={styles.directory}>
            {rows.map((channel) => {
              const linked = boundProjects.get(channel.id) ?? [];
              const primaryBound = linked[0] ?? null;
              return (
                <li key={channel.id}>
                  <button
                    type="button"
                    className={styles.row}
                    data-bound={primaryBound ? "" : undefined}
                    onClick={() => onSelect(channel.id)}
                  >
                    <ProviderAvatar provider={channel.provider} size="lg" />
                    <span className={styles.name}>
                      <strong>{channel.displayName}</strong>
                      <span className={styles.nameMeta}>
                        <small className="meta-text">{providerLabel(channel.provider)}{channel.tenantId ? ` · ${channel.tenantId}` : ""}</small>
                        <code className="meta-text" translate="no">{channel.id}</code>
                      </span>
                    </span>
                    <span className={styles.projects}>
                      <small className={`${styles.mobileLabel} meta-text`}>{t("admin.v2.chat_project_bot_col")}</small>
                      {primaryBound ? (
                        <span className={bindingStyles.boundChip} title={primaryBound.botName ? `${primaryBound.name} · @${primaryBound.botName}` : primaryBound.name}>
                          {primaryBound.botAgent?.profileImageUrl ? (
                            <Image
                              unoptimized width={AVATAR.xs} height={AVATAR.xs}
                              src={primaryBound.botAgent.profileImageUrl}
                              alt=""
                              className={bindingStyles.boundChipAvatar}
                            />
                          ) : (
                            <span className={bindingStyles.boundDot} aria-hidden="true" />
                          )}
                          <span className={bindingStyles.boundChipText}>
                            <span className={bindingStyles.boundProject}>{primaryBound.name}</span>
                            {primaryBound.botName ? (
                              <span className={bindingStyles.boundBot} translate="no">@{primaryBound.botName}</span>
                            ) : null}
                          </span>
                          {linked.length > 1 ? (
                            <span className={`${bindingStyles.boundExtra} tnum`}>+{linked.length - 1}</span>
                          ) : null}
                        </span>
                      ) : (
                        <span className="muted-meta">
                          {directory.isPending ? "…" : directory.isError ? t("admin.v2.chat_binding_unavailable") : t("admin.v2.chat_unbound")}
                        </span>
                      )}
                    </span>
                    <span className={`${styles.links} tnum`}>
                      <small className={`${styles.mobileLabel} meta-text`}>{t("admin.v2.chat_metric_links")} · </small>
                      {channel.identityLinkCount}
                    </span>
                    <TonePill tone={statusTone(channel.status)} label={t(`admin.v2.chat_status_${channel.status}`)} />
                    <RowOpen size={ICON.md} className={styles.rowChevron} aria-hidden="true" />
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ) : (
        <div className={styles.emptyFilter} role="status">
          <RelayEmptyState
            illustration={<span className="relay-empty-avatar"><NavChannels size={ICON.xl} /></span>}
            title={bindingUnknown && filter.search ? t(directory.isError ? "admin.v2.chat_binding_unavailable" : "admin.v2.chat_projects_loading") : t("admin.v2.chat_no_results")}
            actions={hasFilters ? (
              <Button variant="outline" size="sm" onClick={() => onFilter({ provider: "all", search: "" })}>
                {t("admin.v2.chat_reset")}
              </Button>
            ) : undefined}
          />
        </div>
      )}
    </section>
  );
}
