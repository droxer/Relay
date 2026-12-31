"use client";

import { useTranslation } from "react-i18next";
import {
  ICON,
  ThreadSpaceToggle,
} from "./icons";
import { Button } from "@/components/ui/button";

export function ArtifactNavButton({ artifactCount, inProject, onOpenArtifacts, expanded, disabled, className }: {
  artifactCount: number;
  inProject?: boolean;
  onOpenArtifacts: () => void;
  expanded?: boolean;
  disabled?: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const label = inProject ? t("space.title_project") : t("space.title");
  const toggleLabel = t("space.toggle");
  const showCount = artifactCount > 0;

  return (
    <Button
      variant="ghost"
      size="dense"
      className={`chat-artifacts-button${className ? ` ${className}` : ""}`}
      type="button"
      aria-label={toggleLabel}
      title={toggleLabel}
      aria-expanded={expanded ?? false}
      disabled={disabled}
      onClick={onOpenArtifacts}
    >
      <ThreadSpaceToggle size={ICON.md} />
      <span className="chat-artifacts-label">{label}</span>
      {showCount ? (
        <span className="chat-artifacts-count tnum" aria-label={t("backlog.files_count", { count: artifactCount })}>
          {artifactCount}
        </span>
      ) : null}
    </Button>
  );
}
