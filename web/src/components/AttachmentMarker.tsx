import "../styles/features/artifact.css";
import { useTranslation } from "react-i18next";
import type { RelayArtifact } from "relay-core";
import { Button } from "@/components/ui/button";
import { ICON, StreamAttachment } from "./icons";
import { ArtifactKindIcon } from "./artifact/ArtifactKindIcon";
import { artifactFileName, artifactRenderMode } from "../lib/artifactPreview";

export function AttachmentMarker({
  artifacts,
  onOpenArtifact,
  onOpenFileList,
}: {
  artifacts: RelayArtifact[];
  onOpenArtifact?: (artifact: RelayArtifact) => void;
  onOpenFileList?: () => void;
}) {
  const { t } = useTranslation();
  const first = artifacts[0];
  if (!first) return null;

  const grouped = artifacts.length > 1;
  const label = grouped ? t("artifact.inline_files", { count: artifacts.length }) : first.title;

  return (
    <Button
      variant="ghost"
      type="button"
      className="attachment-marker"
      onClick={grouped ? onOpenFileList : () => onOpenArtifact?.(first)}
      aria-label={t("artifact.view_named", { title: label })}
    >
      {grouped ? <StreamAttachment size={ICON.sm} aria-hidden="true" /> : (
        <span aria-hidden="true">
          <ArtifactKindIcon kind={first.kind} name={artifactFileName(first)} contentType={first.contentType} size={ICON.sm} />
        </span>
      )}
      <span className="attachment-marker-label min-w-0 truncate">{label}</span>
      {!grouped && artifactRenderMode(first) !== "none" ? (
        <span className="meta-text">{t("artifact.view_preview")}</span>
      ) : null}
    </Button>
  );
}
