"use client";

import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { extensionOf } from "../../lib/fileKinds";
import { formatHexDump } from "../../lib/filePreviewParsers";
import { formatBytes } from "../../lib/workspaceFormat";
import { WorkspaceFileIcon } from "../artifact/ArtifactKindIcon";
import { ICON } from "../icons";
import { Button } from "@/components/ui/button";

export function BinaryFileCard({
  name,
  contentType,
  bytesCount,
  bytes,
  subtitle,
}: {
  name: string;
  contentType?: string;
  bytesCount?: number | null;
  bytes?: Uint8Array | null;
  subtitle?: string;
}) {
  const { t, i18n } = useTranslation();
  const [showHex, setShowHex] = useState(false);
  const ext = extensionOf(name).toUpperCase();
  const meta = [
    ext || null,
    contentType && contentType !== "application/octet-stream" ? contentType.split(";")[0].trim() : null,
    typeof bytesCount === "number" ? formatBytes(bytesCount, i18n.language) : null,
  ].filter(Boolean).join(" · ");

  const hexRows = useMemo(
    () => (showHex && bytes && bytes.length > 0 ? formatHexDump(bytes, 512) : []),
    [showHex, bytes],
  );

  return (
    <div className="file-preview-binary-card">
      <div className="file-preview-binary-summary flex flex-wrap items-center gap-(--sp-3)">
        <span className="file-preview-binary-icon" aria-hidden="true">
          <WorkspaceFileIcon name={name} contentType={contentType} size={ICON.xl} />
        </span>
        <div className="file-preview-binary-copy">
          <strong className="file-preview-binary-name">{name}</strong>
          {meta ? <span className="file-preview-binary-meta tnum">{meta}</span> : null}
          <p className="file-preview-binary-note">{subtitle ?? t("workspace.binary_file")}</p>
        </div>
        {bytes && bytes.length > 0 ? (
          <Button
            type="button"
            variant="outline"
            size="dense"
            aria-expanded={showHex}
            onClick={() => setShowHex((prev) => !prev)}
          >
            {t(showHex ? "preview.hide_hex" : "preview.inspect_hex")}
          </Button>
        ) : null}
      </div>

      {showHex && hexRows.length > 0 ? (
        <div className="file-preview-hex" role="region" aria-label={t("preview.hex_dump_label")}>
          {hexRows.map((row) => (
            <div key={row.offset} className="file-preview-hex-row">
              <span className="file-preview-hex-offset">{row.offset}</span>
              <span className="file-preview-hex-bytes">{row.hex}</span>
              <span className="file-preview-hex-ascii">{row.ascii}</span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
