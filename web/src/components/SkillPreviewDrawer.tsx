"use client";

import "../styles/features/file-preview.css";
import "../styles/features/skills.css";
import { SkillLoadError } from "./SkillLoadError";
import { useId, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { readSkillFile } from "../api";
import { SKILLS_QUERY_KEY, useSkill } from "../hooks/useSkills";
import type { SkillFileSummary } from "../types";
import { CheckIcon, ChevronDownIcon, ICON } from "./icons";
import { WorkspaceFileIcon } from "./artifact/ArtifactKindIcon";
import { CodeView } from "./CodeView";
import { isPlainTextFile, languageForFileContent } from "../lib/fileKinds";
import { Drawer } from "@/components/ui/Drawer";
import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { DetailSkeleton } from "./DetailSkeleton";

interface SkillPreviewDrawerProps {
  skillId: string;
  /** Name to print while the catalog record is still loading. */
  fallbackTitle: string;
  /** Which bundle the agent actually gets, so the preview shows that text. */
  channel?: "stable" | "latest";
  /** Optional bundle file path to open initially instead of SKILL.md. */
  initialPath?: string;
  /** Drawer stacking order when opened over another drawer. */
  layer?: number;
  onClose: () => void;
}

/** The file an agent reads first; every bundle is required to carry one. */
const ENTRY_FILE = "SKILL.md";

function SkillFilePicker({ files, path, onSelect }: {
  files: readonly SkillFileSummary[];
  path: string;
  onSelect: (path: string) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const pathId = useId();
  const search = query.trim().toLowerCase();
  const matches = files.filter(file => file.path.toLowerCase().includes(search)).map(file => file.path);
  const label = t("skills.preview_choose_file");

  function changeOpen(next: boolean) {
    setOpen(next);
    if (!next) setQuery("");
  }

  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger
        render={<Button variant="outline" size="dense" className="skill-preview-file-trigger" />}
        aria-label={label}
        aria-describedby={pathId}
      >
        <WorkspaceFileIcon name={path} size={ICON.sm} />
        <span className="skill-preview-path code" id={pathId} translate="no">{path}</span>
        <ChevronDownIcon size={ICON.sm} aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent
        className="skill-preview-picker w-80 max-w-(--available-width) max-h-(--available-height)"
        align="start"
        aria-label={label}
        initialFocus={openType => openType === "touch" ? false : input.current}
      >
        <Command<string | null>
          items={matches}
          value={null}
          inputValue={query}
          onInputValueChange={setQuery}
          onValueChange={next => {
            if (next === null) return;
            onSelect(next);
            changeOpen(false);
          }}
          onOpenChange={(next, details) => {
            if (!next && details.reason !== "item-press") changeOpen(false);
          }}
        >
          <CommandInput
            render={<Input type="search" />}
            ref={input}
            className="skill-preview-picker-search"
            aria-label={t("skills.preview_find_file")}
            placeholder={t("skills.preview_find_file")}
            autoComplete="off"
            spellCheck={false}
          />
          <CommandEmpty className="skill-muted">
            {matches.length === 0 ? t("skills.preview_no_matches") : null}
          </CommandEmpty>
          <CommandList className="skill-preview-picker-list" aria-label={t("skills.bundle")}>
            {matches.map(match => (
              <CommandItem
                key={match}
                value={match}
                aria-current={match === path || undefined}
                className="skill-preview-picker-option"
                onPointerDownCapture={event => {
                  if (event.pointerType === "touch") event.preventBaseUIHandler();
                }}
              >
                <WorkspaceFileIcon name={match} size={ICON.sm} />
                <span className="code" translate="no">{match}</span>
                {match === path ? <CheckIcon size={ICON.sm} aria-hidden="true" /> : null}
              </CommandItem>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

/**
 * Read-only look at what a granted skill actually tells the agent.
 *
 * The bundle is the record: its instructions are the thing worth reading, so
 * the drawer opens on SKILL.md and lets the viewer step through the rest of
 * the files. Nothing here writes — granting and revoking stay on the panels
 * that own those actions.
 */
export function SkillPreviewDrawer({
  skillId,
  fallbackTitle,
  channel = "stable",
  initialPath,
  layer = 0,
  onClose,
}: SkillPreviewDrawerProps) {
  const { t, i18n } = useTranslation();
  const errorText = (value: unknown) => {
    const code = value && typeof value === "object" && "code" in value && typeof value.code === "string"
      ? value.code
      : value instanceof Error ? value.message : "unknown";
    return t(`skills.errors.${code}`, { defaultValue: t("skills.errors.unknown") });
  };
  const detailQuery = useSkill(skillId, channel);
  const skill = detailQuery.data;
  const revisionId = channel === "stable" ? skill?.stableRevisionId : skill?.currentRevisionId;
  const revision = skill?.revisions.find(item => item.id === revisionId)?.revision;
  const [pickedPath, setPath] = useState(initialPath ?? ENTRY_FILE);
  // Land on the entry file, or the first one the bundle does carry.
  const path = !skill || skill.files.some((file) => file.path === pickedPath)
    ? pickedPath
    : skill.files[0]?.path ?? ENTRY_FILE;

  const fileQuery = useQuery({
    queryKey: [SKILLS_QUERY_KEY, skillId, "file", channel, revisionId, path],
    queryFn: ({ signal }) => readSkillFile(skillId, path, channel, signal),
    enabled: Boolean(skill?.files.some((file) => file.path === path)),
  });
  const file = fileQuery.data;
  const channelLabel = t(`skills.channel.${channel}`);
  const bytes = (value: number) => t("skills.bytes", {
    count: value,
    value: value.toLocaleString(i18n.language),
  });

  return (
    <Drawer
      open
      onClose={onClose}
      titleVariant="record"
      title={skill?.displayName || fallbackTitle}
      subtitle={skill ? (
        <>
          <code translate="no">{skill.slug}</code>{" · "}
          {revision === undefined ? channelLabel : t("skills.preview_revision", { revision, channel: channelLabel })}{" · "}
          {t("skills.file_count", { count: skill.files.length })}
        </>
      ) : undefined}
      closeLabel={t("skills.close")}
      width="wide"
      layer={layer}
      bodyClassName="skill-drawer skill-preview"
    >
      {detailQuery.isLoading ? (
        <DetailSkeleton variant="preview" label={t("skills.loading_detail")} />
      ) : detailQuery.error ? (
        <SkillLoadError className="skill-muted" error={detailQuery.error}
          message={errorText(detailQuery.error)} retry={() => void detailQuery.refetch()} />
      ) : skill ? (
        <>
          <div className="skill-preview-viewer">
            <div className="skill-preview-bar">
              {skill.files.length > 1 ? (
                <SkillFilePicker files={skill.files} path={path} onSelect={setPath} />
              ) : (
                <span className="skill-preview-path code" translate="no">
                  <WorkspaceFileIcon name={path} size={ICON.sm} /> {path}
                </span>
              )}
              {file ? <span className="skill-preview-bytes meta-text flex-none">{bytes(file.bytes)}</span> : null}
            </div>
            {fileQuery.isLoading ? (
              <DetailSkeleton variant="file" label={t("skills.preview_loading")} />
            ) : fileQuery.error ? (
              <SkillLoadError className="skill-preview-state" file error={fileQuery.error}
                message={errorText(fileQuery.error)} retry={() => void fileQuery.refetch()} />
            ) : file?.binary ? (
              <p className="skill-preview-state">{t("skills.preview_binary")}</p>
            ) : file ? (
              <div key={path} className="skill-preview-code" tabIndex={0} role="region" aria-label={path}>
                <CodeView
                  code={file.content}
                  language={languageForFileContent(path, file.content) ?? (isPlainTextFile(path) ? "text" : null)}
                />
              </div>
            ) : null}
          </div>
          {file?.truncated ? (
            <p className="skill-muted">{t("skills.preview_truncated")}</p>
          ) : null}
        </>
      ) : null}
    </Drawer>
  );
}
