"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { FileReaderPane, type ReadingPositions } from "../artifact/FileReaderPane";
import { useKeyChange } from "../../hooks/useKeyChange";
import { formatBytes } from "../../lib/workspaceFormat";
import { ArtifactBody } from "../artifact/ArtifactBody";
import { ArtifactPreviewHeader } from "../artifact/ArtifactPreviewHeader";
import type { ArtifactView } from "../artifact/ArtifactViewToggle";
import { artifactRenderMode } from "../../lib/artifactPreview";
import type { ArtifactIndexItem } from "../../types";

/** The picked file of a task's Files tab, read in place: the artifact
 *  drawer's own header and body, so a file has one set of controls wherever
 *  it opens. Loaded on first use — the code, PDF, and Markdown viewers behind
 *  the body stay out of the record until a file is shown. */
export function RecordArtifactPreview({ artifact, onBack, positions, ids, select }: {
  positions: ReadingPositions;
  ids: string[];
  select: (id: string) => void;
  artifact: ArtifactIndexItem;
  onBack?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const header = useRef<HTMLElement>(null);
  const reading = Boolean(onBack);
  useEffect(() => {
    if (reading) header.current?.focus();
  }, [reading]);
  const [view, setView] = useState<ArtifactView>("preview");
  useKeyChange(artifact.id, () => setView("preview"));
  const renderMode = artifactRenderMode(artifact);

  return (
    <FileReaderPane className="record-artifacts-preview artifact-preview-pane" title={artifact.title}
      positions={positions} positionKey={JSON.stringify([artifact.sessionId, artifact.id, view])}
      ids={ids} current={artifact.id} select={select}
      details={[t("space.tab_task"), formatBytes(artifact.bytes, i18n.language)].filter(Boolean).join(" · ")}
      header={(
        <ArtifactPreviewHeader
          key={artifact.id}
          artifact={artifact}
          sessionId={artifact.sessionId}
          focusRef={header}
          onBack={onBack}
          /* A body with one reading gets no switch. */
          view={renderMode === "none" ? undefined : view}
          onViewChange={renderMode === "none" ? undefined : setView}
        />
      )}>
      <div className="artifact-preview-body">
        <ArtifactBody artifact={artifact} sessionId={artifact.sessionId} view={view} />
      </div>
    </FileReaderPane>
  );
}
