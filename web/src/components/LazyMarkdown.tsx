import "../styles/features/message-meta.css";
import "../styles/features/msg-skill.css";
import { lazy, Suspense, useState } from "react";
import type { MarkdownVariant } from "../lib/markdown";
import { splitInlineMentions, splitLeadingMentionPrefix } from "../lib/mentions";
import { splitLeadingSkillPrefix } from "../lib/skillCommands";
import { ActionGoal, ActionRoute, ICON, NavSkills } from "./icons";
import { loadedMarkdown, loadMarkdown } from "./markdownLoader";

const MarkdownImpl = lazy(() => loadMarkdown().then((module) => ({ default: module.Markdown })));
const MarkdownContentImpl = lazy(() => loadMarkdown().then((module) => ({ default: module.MarkdownContent })));

/* Until the chunk lands the text shows as written, in the prose wrapper it will
   keep — the reader sees the words immediately rather than an empty turn. */
function PlainText({
  text,
  leadingMentions,
  leadingGoal,
  leadingDelegate,
  leadingSkills,
  inlineMentionNames,
  mentionableNames,
  onMentionClick,
}: {
  text: string;
  leadingMentions?: readonly string[];
  leadingGoal?: boolean;
  leadingDelegate?: boolean;
  leadingSkills?: readonly string[];
  inlineMentionNames?: readonly string[];
  mentionableNames?: ReadonlyMap<string, string>;
  onMentionClick?: (displayName: string) => void;
}) {
  if (!leadingMentions?.length && !leadingGoal && !leadingDelegate && !leadingSkills?.length && !inlineMentionNames?.length) {
    return <p className="md-plain">{text}</p>;
  }
  const commandChip = leadingGoal ? (
    <span className="msg-goal" translate="no">
      <ActionGoal size={ICON.xs} aria-hidden="true" />
      /goal
    </span>
  ) : leadingDelegate ? (
    <span className="msg-delegate" translate="no">
      <ActionRoute size={ICON.xs} aria-hidden="true" />
      /delegate
    </span>
  ) : null;
  const renderSkills = (value: string, keyPrefix: string) => {
    if (!leadingSkills?.length) return value;
    return splitLeadingSkillPrefix(value, leadingSkills).map((segment, index) => (
      segment.skill ? (
        <span key={`${keyPrefix}sk-${index}`} className="msg-skill" translate="no">
          <NavSkills size={ICON.xs} aria-hidden="true" />
          {segment.text}
        </span>
      ) : segment.text
    ));
  };
  if (!leadingMentions?.length && !inlineMentionNames?.length) {
    return <p className="md-plain">{commandChip}{commandChip ? " " : null}{renderSkills(text, "")}</p>;
  }
  const segments = leadingMentions?.length
    ? splitLeadingMentionPrefix(text, leadingMentions)
    : splitInlineMentions(text, inlineMentionNames ?? []);
  const lastMentionIndex = segments.reduce((last, segment, index) => (segment.mention ? index : last), -1);
  const trailingIndex = leadingMentions?.length && lastMentionIndex >= 0
    ? lastMentionIndex + 1
    : -1;
  return (
    <p className="md-plain">
      {!leadingMentions?.length && commandChip ? <>{commandChip} </> : null}
      {segments.map((segment, index) => {
        if (!segment.mention) {
          if (index === trailingIndex) {
            return (
              <span key={`t-${index}`}>
                {commandChip ? <> {commandChip}{/^\s/.test(segment.text) ? "" : " "}</> : null}
                {renderSkills(segment.text, `t-${index}-`)}
              </span>
            );
          }
          return segment.text;
        }
        const targetName = mentionableNames?.get(segment.text.slice(1).toLowerCase());
        const node = onMentionClick && targetName ? (
          <button
            key={index}
            type="button"
            className="msg-mention msg-mention-interactive"
            aria-label={segment.text}
            translate="no"
            onClick={() => onMentionClick(targetName)}
          >
            {segment.text.startsWith("@") ? (
              <>
                <span className="msg-mention-sigil">@</span>
                {segment.text.slice(1)}
              </>
            ) : segment.text}
          </button>
        ) : (
          <span key={index} className="msg-mention" translate="no">
            {segment.text.startsWith("@") ? (
              <>
                <span className="msg-mention-sigil">@</span>
                {segment.text.slice(1)}
              </>
            ) : segment.text}
          </span>
        );
        if (leadingMentions?.length && index === lastMentionIndex && trailingIndex >= segments.length && commandChip) {
          return <span key={`m-${index}`}>{node} {commandChip}</span>;
        }
        return node;
      })}
    </p>
  );
}

export function Markdown({
  text,
  variant = "chat",
  demoteHeadings = false,
}: {
  text: string;
  variant?: MarkdownVariant;
  demoteHeadings?: boolean;
}) {
  const [loaded] = useState(() => loadedMarkdown);
  if (loaded) return <loaded.Markdown text={text} variant={variant} demoteHeadings={demoteHeadings} />;
  return (
    <Suspense
      fallback={(
        <div className={`md-body ${variant === "document" ? "doc-prose" : "agent-prose"}`}>
          <PlainText text={text} />
        </div>
      )}
    >
      <MarkdownImpl text={text} variant={variant} demoteHeadings={demoteHeadings} />
    </Suspense>
  );
}

export function MarkdownContent({
  text,
  live = false,
  leadingMentions,
  leadingGoal,
  leadingDelegate,
  leadingSkills,
  inlineMentionNames,
  mentionableNames,
  onMentionClick,
}: {
  text: string;
  live?: boolean;
  leadingMentions?: readonly string[];
  leadingGoal?: boolean;
  leadingDelegate?: boolean;
  leadingSkills?: readonly string[];
  inlineMentionNames?: readonly string[];
  mentionableNames?: ReadonlyMap<string, string>;
  onMentionClick?: (displayName: string) => void;
}) {
  const [loaded] = useState(() => loadedMarkdown);
  if (loaded) {
    return (
      <loaded.MarkdownContent
        text={text}
        live={live}
        leadingMentions={leadingMentions}
        leadingGoal={leadingGoal}
        leadingDelegate={leadingDelegate}
        leadingSkills={leadingSkills}
        inlineMentionNames={inlineMentionNames}
        mentionableNames={mentionableNames}
        onMentionClick={onMentionClick}
      />
    );
  }
  return (
    <Suspense
      fallback={(
        <PlainText
          text={text}
          leadingMentions={leadingMentions}
          leadingGoal={leadingGoal}
          leadingDelegate={leadingDelegate}
          leadingSkills={leadingSkills}
          inlineMentionNames={inlineMentionNames}
          mentionableNames={mentionableNames}
          onMentionClick={onMentionClick}
        />
      )}
    >
      <MarkdownContentImpl
        text={text}
        live={live}
        leadingMentions={leadingMentions}
        leadingGoal={leadingGoal}
        leadingDelegate={leadingDelegate}
        leadingSkills={leadingSkills}
        inlineMentionNames={inlineMentionNames}
        mentionableNames={mentionableNames}
        onMentionClick={onMentionClick}
      />
    </Suspense>
  );
}
