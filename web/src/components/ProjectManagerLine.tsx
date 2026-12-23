"use client";

import "../styles/features/project-manager.css";
import "../styles/project-manager-channels.css";
import type { MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { navigateToAppPath } from "../lib/appRoute";
import { projectMemberRole } from "../lib/agentRoleLabel";
import { AgentRoleMeta } from "./RoleLevelBadge";
import { PROJECT_LEAD_TOPICS, projectLeadTopicLabel, type ProjectLeadTopic } from "../lib/projectLeadTopics";
import { projectMemberState } from "../lib/projectPage";
import type { AgentBadge, ProjectListItem, UserAgent } from "../types";
import { CHANNELS_ENABLED } from "../lib/features";
import { useProjectChannelOptions, type ProjectChannelProvider } from "../hooks/useProjectChannelOptions";
import { ProviderGlyph } from "./ProviderGlyph";
import { AgentStateBadge } from "./AgentStateBadge";
import { ChevronDownIcon, ICON, NavThreads } from "./icons";
import { TonePill } from "./StatusPill";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

/** Project delegate and discussion shortcuts. */
export function ProjectManagerLine({ project, agents, isOwner = false, onManage, onDiscuss, discussing = false }: {
  project: ProjectListItem;
  isOwner?: boolean;
  agents: readonly (AgentBadge & Pick<UserAgent, "deletedAt" | "defaultRole" | "roleLevel">)[];
  /** Opens where the role is assigned; absent when the viewer cannot edit. */
  onManage?: () => void;
  /** Opens the bot Thread, with a topic's question drafted when one is
   *  picked; absent when the viewer cannot talk to the bot here. */
  onDiscuss?: (topic?: ProjectLeadTopic) => void;
  discussing?: boolean;
}) {
  const { t } = useTranslation();
  const member = project.members.find((candidate) => candidate.agentId === project.botAgentId);
  const label = t("project.roles.project_manager");
  const botLabel = project.botName ? `@${project.botName}` : label;

  if (!member) {
    return (
      <div className="project-manager-line is-open" role="group" aria-label={label}>
        <span className="project-manager-line-text">
          <span className="project-manager-line-role">{botLabel}</span>
          <span className="project-manager-line-empty">{t("project_manager.unassigned_role")}</span>
        </span>
        {onManage ? (
          <Button type="button" variant="outline" size="dense" onClick={onManage}>
            {t("project_manager.assign_role")}
          </Button>
        ) : null}
      </div>
    );
  }

  const agent = agents.find((candidate) => candidate.id === member.agentId);
  const { available, enabled, availability } = projectMemberState(member, agent);
  const name = agent?.displayName || t("project.member_unavailable");
  const roleIdentity = projectMemberRole(agent, member);
  const href = `/agents/${encodeURIComponent(member.agentId)}`;
  const openAgent = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    void navigateToAppPath(href);
  };

  return (
    <div className="project-manager-line" role="group" aria-label={label}>
      <AgentStateBadge
        agent={agent?.executorKind}
        ready={enabled && availability === "ready"}
        /* A disabled holder cannot work whatever its runtime reports, so the
           pip must not read ready beside the Disabled pill. */
        availability={enabled ? availability : undefined}
        imageUrl={agent?.profileImageUrl}
        name={name}
      />
      <span className="project-manager-line-text">
        {project.botName ? <span className="project-manager-line-name">{botLabel}</span> : null}
        {!project.botAgent ? <a className={project.botName ? "project-manager-line-role" : "project-manager-line-name"} href={href} onClick={openAgent}>{name}</a> : null}
        <span className="project-manager-line-role">
          <span>{label}</span>
          {project.botAgent ? <span className="project-bot-private">{t("project_manager.private")}</span> : null}
          {roleIdentity?.defaultRole ? (
            <>
              <span aria-hidden="true">·</span>
              <AgentRoleMeta identity={roleIdentity} className="" />
            </>
          ) : null}
        </span>
        {CHANNELS_ENABLED && (project.feishuIntegrationId || project.telegramIntegrationId) ? (
          <span className="project-manager-channels" role="group" aria-label={t("nav.channels")}>
            {project.feishuIntegrationId && <ChannelBadge project={project} provider="feishu" isOwner={isOwner} />}
            {project.telegramIntegrationId && <ChannelBadge project={project} provider="telegram" isOwner={isOwner} />}
          </span>
        ) : null}
        <span className="project-bot-hint">{t("project_manager.bot_hint")}</span>
      </span>
      {!enabled ? <TonePill tone="neutral" label={t("project.member_disabled")} /> : null}
      {enabled && !available ? <TonePill tone="warn" label={t("project.member_missing")} /> : null}
      {/* A disabled holder cannot answer, so there is no one to discuss with. */}
      {(onDiscuss && enabled) || onManage ? (
        <span className="project-manager-line-actions">
          {onDiscuss && enabled ? <LeadDiscussActions onDiscuss={onDiscuss} discussing={discussing} /> : null}
          {onManage ? (
            <Button type="button" variant="ghost" size="dense" onClick={onManage}>
              {t(project.botAgent ? "project_manager.change" : "project_manager.assign_role")}
            </Button>
          ) : null}
        </span>
      ) : null}
    </div>
  );
}

function ChannelBadge({ project, provider, isOwner }: {
  project: ProjectListItem;
  provider: ProjectChannelProvider;
  isOwner: boolean;
}) {
  const { t } = useTranslation();
  const { data } = useProjectChannelOptions(project, provider, isOwner);
  const id = project[`${provider}IntegrationId`];
  const connection = isOwner && data?.selected === id
    ? data?.connections.find((item) => item.id === id)
    : undefined;
  const inactive = isOwner && data?.selected === id && !connection;
  const label = provider === "feishu" ? "Feishu" : "Telegram";
  const detail = inactive ? t("admin.v2.channel_inactive") : connection?.name;
  return (
    <span className="project-manager-channel" data-inactive={inactive || undefined}>
      <ProviderGlyph provider={provider} />
      {label}
      {detail && detail !== label ? <span title={detail}>{detail}</span> : null}
    </span>
  );
}

/** Discuss, and beside it the everyday questions that start one. */
export function LeadDiscussActions({ onDiscuss, discussing, label }: {
  onDiscuss: (topic?: ProjectLeadTopic) => void;
  discussing: boolean;
  label?: string;
}) {
  const { t } = useTranslation();
  const actionLabel = label ?? t("project_manager.discuss");
  return (
    <span className="project-manager-line-discuss" role="group" aria-label={actionLabel}>
      <Button type="button" variant="outline" size="dense" disabled={discussing} aria-busy={discussing || undefined} onClick={() => onDiscuss()}>
        <NavThreads size={ICON.sm} aria-hidden="true" />
        {actionLabel}
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger
          disabled={discussing}
          render={(
            <Button type="button" variant="outline" size="icon-dense" aria-label={t("project_manager.quick_topics")}>
              <ChevronDownIcon size={ICON.sm} aria-hidden="true" />
            </Button>
          )}
        />
        <DropdownMenuContent align="end">
          {PROJECT_LEAD_TOPICS.map((topic) => (
            <DropdownMenuItem key={topic} onClick={() => onDiscuss(topic)}>
              {projectLeadTopicLabel(t, topic)}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  );
}
