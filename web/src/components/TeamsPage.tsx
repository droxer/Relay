"use client";

import "../styles/features/roster-layout.css";

import { useEffect, useMemo, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { teamRecordOptions, useTeams } from "../hooks/useTeams";
import { useUrlSearchState } from "../hooks/useUrlSearchState";
import { selectedTeamForWorkspace } from "../lib/teamWorkspace";
import { teamWorkflowPreviews } from "../lib/workflowSelection";
import { teamAvailability } from "../lib/taskAssignment";
import { StatusPill, TonePill } from "./StatusPill";
import type { AgentTeam, CurrentUser } from "../types";
import {
  ActionAdd,
  ICON,
  NavBack,
} from "./icons";
import { MobileTopbarBack } from "./MobileTopbarSlot";
import { PageHeader } from "./PageHeader";
import { ClearSearchButton, RelayEmptyState } from "./RelayEmptyState";
import { IdentityMark } from "./IdentityMark";
import { ProfileImage } from "./ProfileImage";
import { TeamDrawer } from "./admin/TeamDrawer";
import { TeamWorkspacePage } from "./TeamWorkspacePage";
import { Button } from "@/components/ui/button";
import { SearchInput } from "@/components/ui/search-input";
import { ListSkeleton } from "./ListSkeleton";
import { DetailSkeleton } from "./DetailSkeleton";
import { ListRailResizeHandle } from "@/components/ListRailResize";

function compareTeamVersions(left: AgentTeam, right: AgentTeam): number {
  return left.version !== undefined && right.version !== undefined
    ? left.version - right.version
    : left.updatedAt.localeCompare(right.updatedAt);
}

export function TeamsPage({
  currentUser,
  onOpenThread,
  teamId,
  onSelectTeam,
}: {
  currentUser: CurrentUser;
  onOpenThread: (sessionId: string) => void;
  teamId: string | null;
  onSelectTeam: (teamId: string | null) => void;
}) {
  const { t } = useTranslation();
  const { teams, summarized, isFetching, error, refetch } = useTeams(currentUser.userId);
  const [addTeam, setAddTeam] = useUrlSearchState(
    "dialog",
    false,
    (value) => value === "create",
    (value) => value ? "create" : null,
  );
  const [query, setQuery] = useUrlSearchState("q", "", (value) => value ?? "", (value) => value || null);
  const sortedTeams = useMemo(
    () => [...teams].sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: "base" })),
    [teams],
  );
  // Same search contract as the agent roster and the thread rail: a name
  // match, plus the roster line the row already prints, so what you can read
  // on a row is what you can search for.
  const visibleTeams = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    if (!normalized) return sortedTeams;
    return sortedTeams.filter((team) => [
      team.name,
      ...team.members.map((member) => member.displayName),
    ].join(" ").toLowerCase().includes(normalized));
  }, [query, sortedTeams]);
  const loading = isFetching && teams.length === 0;
  const selectedTeam = selectedTeamForWorkspace(sortedTeams, teamId);
  const record = useQuery({
    ...teamRecordOptions(currentUser.userId, selectedTeam?.id),
    enabled: summarized && Boolean(selectedTeam),
  });
  const { data: recordData, refetch: refetchRecord } = record;
  const previousSelection = useRef(selectedTeam);
  useEffect(() => {
    const previous = previousSelection.current;
    previousSelection.current = selectedTeam;
    const detail = recordData?.team;
    if (!summarized || !selectedTeam || !detail) return;
    if (compareTeamVersions(selectedTeam, detail) > 0) {
      void refetchRecord({ cancelRefetch: false });
    } else if (previous?.id === selectedTeam.id && previous.workflowOptions !== selectedTeam.workflowOptions) {
      // Linking or editing a Workflow can change the library on its own.
      const options = selectedTeam.workflowOptions?.filter(option => option.kind === "steps");
      const previews = teamWorkflowPreviews(detail);
      if (options && (options.length !== previews.length || options.some((option, index) => {
        const preview = previews[index];
        if (option.id !== preview.id) return true;
        if (option.version !== undefined && preview.version !== undefined) return option.version > preview.version;
        return option.updatedAt && option.updatedAt > preview.updatedAt;
      }))) {
        void refetchRecord({ cancelRefetch: false });
      }
    }
  }, [recordData, refetchRecord, selectedTeam, summarized]);
  const teamDetail = useMemo(() => {
    if (!summarized) return selectedTeam;
    const team = record.data?.team;
    if (!team || !selectedTeam) return undefined;
    // The shared roster owns the availability poll.
    if (compareTeamVersions(selectedTeam, team) !== 0) return team;
    const previewMembers = new Map(team.members.map(member => [member.id, member]));
    return {
      ...team,
      members: selectedTeam.members.map(member => ({ ...previewMembers.get(member.id), ...member })),
      lead: selectedTeam.lead,
    };
  }, [record.data, selectedTeam, summarized]);
  const selectedRowRef = useRef<HTMLLIElement>(null);

  /* The roster is a bounded scroll region (46vh once it stacks above the
     detail). Deep-linking to a team otherwise lands with its row clipped to a
     sliver at the bottom edge. */
  useEffect(() => {
    selectedRowRef.current?.scrollIntoView({ block: "nearest" });
  }, [selectedTeam?.id]);

  return (
    <section
      id="teams-panel"
      className="teams-page"
      data-view={selectedTeam ? "detail" : "list"}
      data-empty={teams.length === 0 ? "" : undefined}
      aria-label={t("teams.title")}
      tabIndex={-1}
    >
      <div className="teams-roster">
        <PageHeader
          title={t("teams.title")}
          count={teams.length ? t("teams.count", { count: teams.length }) : undefined}
          titleAs="h1"
          titleVariant="title"
          topbarActions={selectedTeam ? "inactive" : true}
          actions={(
            // The shared list-header create affordance — a ghost plus, same
            // as the projects/threads rail.
            <Button
              variant="ghost"
              type="button"
              className="page-header-icon-action page-header-icon-action--primary"
              tooltip={t("teams.add")}
              onClick={() => setAddTeam(true)}
            >
              <ActionAdd size={ICON.md} aria-hidden="true" />
            </Button>
          )}
        />

        {/* The shared filter band every list rail carries (inputs.css), so a
            roster is searched the same way wherever you are. */}
        {teams.length > 0 && <div className="list-filter-bar">
          <SearchInput
            className="list-filter-search"
            iconSize={ICON.sm}
            label={t("teams.search_label")}
            name="teams-query"
            value={query}
            placeholder={t("teams.search_placeholder")}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>}

        <div className="teams-page-body">
          {loading ? (
            <ListSkeleton label={t("admin.loading")} />
          ) : error && teams.length === 0 ? (
            <RelayEmptyState feature="teams"
              title={t("workspace.load_failed")}
              body={error}
              actions={<Button type="button" variant="outline" onClick={() => void refetch()}>{t("workspace.retry")}</Button>}
            />
          ) : visibleTeams.length === 0 ? (
            <RelayEmptyState feature="teams"
              title={teams.length === 0 ? t("teams.empty_title") : t("teams.empty_filtered_title")}
              body={teams.length === 0 ? t("teams.empty_body") : undefined}
              actions={teams.length ? <ClearSearchButton onClear={() => setQuery("")} />
                : <Button type="button" onClick={() => setAddTeam(true)}>{t("teams.add")}</Button>}
            />
          ) : (
            /* A roster rail, not a table: no column header, and rows are
               inset rounded objects separated by a 2px gutter — the same
               list language as .agents-roster-list and .conversation-rows.
               The two facts a row carried under column headers (name, status)
               read positionally here, as they do on every other rail. */
            /* Compact density: a roster rail is a list layout, so names sit
               one rung down (16 → 15px) against their 12px meta — scoped to
               the list, as on the agent roster, so the detail pane beside it
               keeps its record density. */
            <ul className="teams-list" data-density="compact" aria-label={t("teams.title")}>
              {visibleTeams.map((team) => {
                // Lead first, then the rest of the crew. Listing every member
                // after the lead printed the lead's name twice on every row.
                const supportNames = team.members
                  .filter((member) => member.id !== team.leadAgentId)
                  .map((member) => member.displayName)
                  .join(", ");
                const roster = team.lead?.displayName
                  ? [team.lead.displayName, supportNames].filter(Boolean).join(" · ")
                  : supportNames || t("teams.no_members");
                const selected = team.id === selectedTeam?.id;
                const availability = teamAvailability(team);
                return (
                  <li
                    key={team.id}
                    className="list-virtual"
                    ref={selected ? selectedRowRef : undefined}
                  >
                    <article className="teams-list-row rail-row" data-selected={selected ? "true" : "false"}>
                      <Button
                        variant="ghost"
                        type="button"
                        className="teams-list-row-select"
                        aria-current={selected ? "page" : undefined}
                        onClick={() => onSelectTeam(team.id)}
                      >
                        {/* Like the agent rail: the name leads over its
                            roster in plain words, and the team's mark trails.
                            Ready is the default and unnamed; any other state
                            is its pill alone. The collaboration style is on
                            the team's record, not repeated as a glyph here. */}
                        <span className="teams-list-identity">
                          <span className="teams-list-titleline">
                            <span className="teams-list-title">{team.name}</span>
                          </span>
                          <span className="teams-list-sub">
                            <span className="teams-list-roster min-w-0 truncate">{roster}</span>
                          </span>
                        </span>
                        <span className="teams-list-status">
                          {!team.enabled ? (
                            <TonePill tone="neutral" label={t("teams.disabled")} />
                          ) : availability !== "ready" ? (
                            <StatusPill value={availability} />
                          ) : null}
                          <span className="teams-list-mark" aria-hidden="true">
                            <ProfileImage
                              src={team.profileImageUrl}
                              alt=""
                              fallback={<IdentityMark kind="team" />}
                            />
                          </span>
                        </span>
                      </Button>
                    </article>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        <ListRailResizeHandle />
      </div>

      <div className="teams-detail">
        {selectedTeam ? (
          <>
            {/* On a phone this is the top bar's back control ("← Teams"),
                not a second row under it. */}
            <MobileTopbarBack
              label={t("teams.title")}
              onBack={() => onSelectTeam(null)}
              fallback={(
                <Button
                  type="button"
                  variant="ghost"
                  className="teams-mobile-back"
                  onClick={() => onSelectTeam(null)}
                >
                  <NavBack size={ICON.sm} aria-hidden="true" />
                  {t("teams.title")}
                </Button>
              )}
            />
            {teamDetail ? <TeamWorkspacePage
              key={selectedTeam.id}
              team={teamDetail}
              userId={currentUser.userId}
              onOpenThread={onOpenThread}
              onDeleted={() => onSelectTeam(null)}
            /> : record.isError ? (
              <RelayEmptyState feature="teams"
                title={t("workspace.load_failed")}
                body={record.error.message}
                actions={<Button type="button" variant="outline" onClick={() => void record.refetch()}>{t("workspace.retry")}</Button>}
              />
            ) : <DetailSkeleton variant="record" label={t("admin.loading")} />}
          </>
        ) : visibleTeams.length > 0 ? (
          <RelayEmptyState feature="teams" fill title={t("teams.select_title")} body={t("teams.select_body")} />
        ) : null}
      </div>

      <TeamDrawer
        open={addTeam}
        userId={currentUser.userId}
        onClose={() => setAddTeam(false)}
      />
    </section>
  );
}
