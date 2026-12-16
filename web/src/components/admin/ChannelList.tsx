"use client";

import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { projectDirectoryOptions } from "../../hooks/projectQueries";
import type { ChatIntegration } from "../../types";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { TonePill } from "../StatusPill";
import { ICON, RowOpen } from "../icons";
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
  const search = filter.search.trim().toLocaleLowerCase();
  const rows = integrations.filter(channel =>
    (filter.provider === "all" || filter.provider === channel.provider)
    && [channel.displayName, channel.provider, channel.id, channel.tenantId, ...(projects.get(channel.id) ?? [])]
      .some(value => value?.toLocaleLowerCase().includes(search)),
  );
  return (
    <section aria-label={t("admin.v2.chat_existing_title")}>
      <div className="adm-chat-toolbar">
        <div role="group" aria-label={t("admin.v2.chat_provider")} className="flex flex-wrap gap-1">
          {(["all", "feishu", "telegram"] as const).map(provider => (
            <Button key={provider} type="button" size="sm"
              aria-pressed={filter.provider === provider}
              variant={filter.provider === provider ? "secondary" : "ghost"}
              onClick={() => onFilter({ ...filter, provider })}>
              {provider === "all" ? t("admin.v2.chat_all") : providerLabel(provider)}
              <span className="tnum">{provider === "all" ? integrations.length : integrations.filter(item => item.provider === provider).length}</span>
            </Button>
          ))}
        </div>
        <Input type="search" className="max-w-sm max-[820px]:max-w-none"
          aria-label={t("admin.v2.chat_search")} placeholder={t("admin.v2.chat_search")}
          value={filter.search} onChange={event => onFilter({ ...filter, search: event.target.value })} />
      </div>
      {directory.isError && <p role="alert">{t("admin.v2.chat_projects_error")}</p>}
      <ul className="adm-chat-directory">
        {rows.map(channel => (
          <li key={channel.id}>
            <button type="button" className="adm-chat-row" onClick={() => onSelect(channel.id)}>
              <ProviderAvatar provider={channel.provider} size="lg" />
              <span className="adm-chat-name">
                <strong>{channel.displayName}</strong>
                <small>{providerLabel(channel.provider)}{channel.tenantId && ` · ${channel.tenantId}`}</small>
                <code>{channel.id}</code>
              </span>
              <span className="adm-chat-projects">
                <small>{t("admin.v2.chat_your_projects")}</small>
                {projects.get(channel.id)?.join(", ") ?? (directory.isPending ? "…" : "—")}
              </span>
              <span className="adm-chat-links">{t("admin.v2.chat_metric_links")} · {channel.identityLinkCount}</span>
              <TonePill tone={statusTone(channel.status)} label={t(`admin.v2.chat_status_${channel.status}`)} />
              <RowOpen size={ICON.md} aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
      {!rows.length && (
        <div className="flex flex-col items-center gap-3 py-8">
          <p role="status">{t("admin.v2.chat_no_results")}</p>
          <Button variant="outline" onClick={() => onFilter({ provider: "all", search: "" })}>{t("admin.v2.chat_reset")}</Button>
        </div>
      )}
    </section>
  );
}
