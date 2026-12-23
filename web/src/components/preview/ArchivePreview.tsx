"use client";

import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { readZipEntries } from "../../lib/zipReader";
import { formatBytes } from "../../lib/workspaceFormat";
import { WorkspaceFileIcon } from "../artifact/ArtifactKindIcon";
import { ICON, WorkspaceFolder } from "../icons";

export function ArchivePreview({
  bytes,
  truncated = false,
}: {
  bytes: Uint8Array;
  truncated?: boolean;
}) {
  const { t, i18n } = useTranslation();

  const result = useMemo(() => {
    if (truncated) return { ok: false as const, error: t("preview.truncated_binary") };
    try {
      const entries = readZipEntries(bytes);
      const totalBytes = entries.reduce((sum, entry) => sum + (entry.isDirectory ? 0 : entry.uncompressedBytes), 0);
      return { ok: true as const, entries, totalBytes };
    } catch (error) {
      return {
        ok: false as const,
        error: error instanceof Error ? error.message : t("artifact.preview_unavailable"),
      };
    }
  }, [bytes, truncated, t]);

  if (!result.ok) {
    return <p className="artifact-viewer-status">{result.error}</p>;
  }
  if (result.entries.length === 0) {
    return <p className="artifact-viewer-status">{t("workspace.empty_file")}</p>;
  }

  return (
    <div className="file-preview-archive">
      <div className="file-preview-meta-bar tnum">
        <span>
          {t("preview.archive_summary", {
            count: result.entries.length,
            size: formatBytes(result.totalBytes, i18n.language),
          })}
        </span>
      </div>
      <ul className="file-preview-archive-list list-none m-0 p-0">
        {result.entries.map((entry) => (
          <li key={entry.path} className="file-preview-archive-row">
            <span className="file-preview-archive-icon" aria-hidden="true">
              {entry.isDirectory ? (
                <WorkspaceFolder size={ICON.sm} />
              ) : (
                <WorkspaceFileIcon name={entry.path} size={ICON.sm} />
              )}
            </span>
            <span className="file-preview-archive-path code min-w-0 truncate ink-strong">{entry.path}</span>
            <span className="file-preview-archive-size tnum">
              {entry.isDirectory ? "" : formatBytes(entry.uncompressedBytes, i18n.language)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
