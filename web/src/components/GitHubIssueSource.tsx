import "../styles/features/github-issue.css";
import { useTranslation } from "react-i18next";
import type { RelayTaskListItem } from "../types";
import { safeGitHubUrl } from "../lib/githubImport";
import { GithubMark } from "./landing/GithubMark";
import { AdminLocked, ICON } from "./icons";
import { TagBadge } from "./TaskTags";

type Source = RelayTaskListItem["externalSource"];

export function GitHubIssueRef({ source }: { source: Source }) {
  if (!source?.synced) return null;
  const ref = `${source.repository}#${source.number}`;
  return (
    <span className="github-issue-ref" title={ref} aria-label={`GitHub ${ref}`} translate="no">
      <GithubMark size={ICON.sm} />#{source.number}
    </span>
  );
}

export function GitHubIssueSource({ source, tags }: { source: NonNullable<Source>; tags?: string[] }) {
  const { t } = useTranslation();
  const url = safeGitHubUrl(source.url);
  const labels = source.labels ?? tags ?? [];
  const ref = `${source.repository}#${source.number}`;
  return (
    <div className="github-issue-source">
      <div className="github-issue-origin">
        <GithubMark size={ICON.md} />
        {url ? <a href={url} target="_blank" rel="noopener noreferrer" translate="no">{ref}</a> : ref}
        {source.author && <span translate="no">@{source.author}</span>}
        <span className="github-issue-lock"><AdminLocked size={ICON.xs} aria-hidden="true" />
          {t("project.github_sync.read_only")}
        </span>
      </div>
      {labels.length > 0 && <div className="github-issue-labels" translate="no">
        {labels.map((label) => <TagBadge key={label} tag={label} />)}
      </div>}
    </div>
  );
}
