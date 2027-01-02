import "../styles/features/message-meta.css";
import "../styles/features/msg-skill.css";
import "../styles/features/markdown.css";
import "../styles/features/syntax.css";
import { isValidElement, memo, useContext, useEffect, useMemo, useState, type ComponentProps, type ReactElement, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import rehypeSlug from "rehype-slug";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";

import {
  fenceLanguage,
  markdownLinkKind,
  normalizeMathDelimiters,
  normalizeOverEscapedQuotes,
  type MarkdownVariant,
} from "../lib/markdown";
import { omit } from "../lib/omit";
import { extensionOf } from "../lib/fileKinds";
import { artifactFileName, artifactPreviewMode } from "../lib/artifactPreview";
import { splitInlineMentions, splitLeadingMentionPrefix } from "../lib/mentions";
import { splitLeadingSkillPrefix } from "../lib/skillCommands";
import { threadFileLinkPath } from "../lib/threadFileLinks";
import { MarkdownFileLinks, MarkdownModeProvider, useMarkdownMode } from "./markdown/context";
import { TaskReferenceText } from "./ProjectTaskReferences";
import { MarkdownFence } from "./markdown/MarkdownFence";
import { MarkdownTable } from "./markdown/MarkdownTable";
import { ArtifactKindIcon, WorkspaceFileIcon } from "./artifact/ArtifactKindIcon";
import { InlineArtifactImage } from "./artifact/InlineArtifactImage";
import { ActionGoal, ActionRoute, ICON, NavSkills } from "./icons";
import { useTranslation } from "react-i18next";

function renderMentionLabel(text: string): ReactNode {
  if (!text.startsWith("@")) return text;
  return (
    <>
      <span className="msg-mention-sigil">@</span>
      {text.slice(1)}
    </>
  );
}

function renderMentionSegments(
  segments: Array<{ text: string; mention: boolean }>,
  keyPrefix = "",
  mentionableNames?: ReadonlyMap<string, string>,
  onMentionClick?: (displayName: string) => void,
): ReactNode {
  return segments.map((segment, index) => {
    if (!segment.mention) return segment.text;
    const targetName = mentionableNames?.get(segment.text.slice(1).toLowerCase());
    if (onMentionClick && targetName) {
      return (
        <button
          key={`${keyPrefix}${index}`}
          type="button"
          className="msg-mention msg-mention-interactive"
          aria-label={segment.text}
          translate="no"
          onClick={() => onMentionClick(targetName)}
        >
          {renderMentionLabel(segment.text)}
        </button>
      );
    }
    return (
      <span key={`${keyPrefix}${index}`} className="msg-mention" translate="no">
        {renderMentionLabel(segment.text)}
      </span>
    );
  });
}

function highlightParagraphMentions(
  children: ReactNode,
  tokens: readonly string[],
  mentionableNames?: ReadonlyMap<string, string>,
  onMentionClick?: (displayName: string) => void,
): ReactNode {
  if (typeof children === "string") {
    const segments = splitLeadingMentionPrefix(children, tokens);
    return segments.some((segment) => segment.mention)
      ? renderMentionSegments(segments, "", mentionableNames, onMentionClick)
      : children;
  }
  if (Array.isArray(children) && children.length > 0 && typeof children[0] === "string") {
    const segments = splitLeadingMentionPrefix(children[0], tokens);
    if (!segments.some((segment) => segment.mention)) return children;
    return [renderMentionSegments(segments, "m-", mentionableNames, onMentionClick), ...children.slice(1)];
  }
  return children;
}

function highlightInlineMentions(
  children: ReactNode,
  names: readonly string[],
  mentionableNames?: ReadonlyMap<string, string>,
  onMentionClick?: (displayName: string) => void,
): ReactNode {
  if (typeof children === "string") {
    if (!children.includes("@")) return children;
    const segments = splitInlineMentions(children, names);
    return segments.some((segment) => segment.mention)
      ? renderMentionSegments(segments, "", mentionableNames, onMentionClick)
      : children;
  }
  if (Array.isArray(children)) {
    let changed = false;
    const next = children.map((child, index) => {
      if (typeof child !== "string" || !child.includes("@")) return child;
      const segments = splitInlineMentions(child, names);
      if (!segments.some((segment) => segment.mention)) return child;
      changed = true;
      return renderMentionSegments(segments, `i-${index}-`, mentionableNames, onMentionClick);
    });
    return changed ? next : children;
  }
  return children;
}

function renderGoalChip(key: string): ReactNode {
  return (
    <span key={key} className="msg-goal" translate="no">
      <ActionGoal size={ICON.xs} aria-hidden="true" />
      /goal
    </span>
  );
}

function renderDelegateChip(key: string): ReactNode {
  return (
    <span key={key} className="msg-delegate" translate="no">
      <ActionRoute size={ICON.xs} aria-hidden="true" />
      /delegate
    </span>
  );
}

function renderSkillChip(token: string, key: string): ReactNode {
  return (
    <span key={key} className="msg-skill" translate="no">
      <NavSkills size={ICON.xs} aria-hidden="true" />
      {token}
    </span>
  );
}

function isMentionElement(node: ReactNode): boolean {
  return isValidElement<{ className?: string }>(node)
    && typeof node.props.className === "string"
    && node.props.className.split(/\s+/).includes("msg-mention");
}

function insertCommandChip(
  children: ReactNode,
  afterLeadingMentions: boolean,
  kind: "goal" | "delegate",
): ReactNode {
  const chip = kind === "goal" ? renderGoalChip("goal") : renderDelegateChip("delegate");
  if (!afterLeadingMentions) return [chip, " ", children];
  const flat: ReactNode[] = [];
  const collect = (node: ReactNode) => {
    if (Array.isArray(node)) node.forEach(collect);
    else flat.push(node);
  };
  collect(children);
  let lastMention = -1;
  for (let i = 0; i < flat.length; i += 1) {
    const item = flat[i];
    if (isMentionElement(item)) lastMention = i;
    else if (typeof item === "string" && item.trim() !== "") break;
  }
  if (lastMention < 0) return [chip, " ", children];
  const after = flat[lastMention + 1];
  const needsLeadingSpace = !(typeof after === "string" && /^\s/.test(after));
  return [
    ...flat.slice(0, lastMention + 1),
    " ",
    chip,
    ...(needsLeadingSpace ? [" "] : []),
    ...flat.slice(lastMention + 1),
  ];
}

function highlightParagraphSkills(
  children: ReactNode,
  tokens: readonly string[],
  allowLeadingElements: boolean,
): ReactNode {
  let remaining = [...tokens];
  let matchedAny = false;
  let seq = 0;
  const consume = (node: ReactNode): ReactNode => {
    if (!remaining.length) return node;
    if (typeof node === "string") {
      const segments = splitLeadingSkillPrefix(node, remaining);
      const count = segments.filter((segment) => segment.skill).length;
      if (!count) {
        if (node.trim() !== "") remaining = [];
        return node;
      }
      matchedAny = true;
      remaining = remaining.slice(count);
      const tail = segments[segments.length - 1];
      if (!tail.skill && tail.text.trim() !== "") remaining = [];
      const prefixKey = `sk-${seq++}-`;
      return segments.map((segment, index) => (
        segment.skill ? renderSkillChip(segment.text, `${prefixKey}${index}`) : segment.text
      ));
    }
    if (Array.isArray(node)) {
      return node.map((item) => consume(item));
    }
    if (!matchedAny && allowLeadingElements) return node;
    remaining = [];
    return node;
  };
  return consume(children);
}

function MarkdownParagraph({
  children,
  node,
  ...props
}: ComponentProps<"p"> & { node?: { position?: { start?: { line?: number } } } }) {
  const { leadingMentions, leadingGoal, leadingDelegate, leadingSkills, inlineMentionNames, mentionableNames, onMentionClick } = useMarkdownMode();
  let content = children;
  if (leadingMentions?.length && node?.position?.start?.line === 1) {
    content = highlightParagraphMentions(content, leadingMentions, mentionableNames, onMentionClick);
  } else if (inlineMentionNames?.length) {
    content = highlightInlineMentions(content, inlineMentionNames, mentionableNames, onMentionClick);
  }
  if (leadingSkills?.length && node?.position?.start?.line === 1) {
    content = highlightParagraphSkills(content, leadingSkills, Boolean(leadingMentions?.length));
  }
  if (leadingGoal && node?.position?.start?.line === 1) {
    content = insertCommandChip(content, Boolean(leadingMentions?.length), "goal");
  } else if (leadingDelegate && node?.position?.start?.line === 1) {
    content = insertCommandChip(content, Boolean(leadingMentions?.length), "delegate");
  }
  return <p {...props}><TaskReferenceText>{content}</TaskReferenceText></p>;
}

function MarkdownListItem({ children, ...props }: ComponentProps<"li">) {
  const { inlineMentionNames, mentionableNames, onMentionClick } = useMarkdownMode();
  const rest = omit(props as Record<string, unknown>, "node") as ComponentProps<"li">;
  const content = inlineMentionNames?.length
    ? highlightInlineMentions(children, inlineMentionNames, mentionableNames, onMentionClick)
    : children;
  return <li {...rest}><TaskReferenceText>{content}</TaskReferenceText></li>;
}

function MarkdownBlockquote({ children, ...props }: ComponentProps<"blockquote">) {
  const { inlineMentionNames, mentionableNames, onMentionClick } = useMarkdownMode();
  const rest = omit(props as Record<string, unknown>, "node") as ComponentProps<"blockquote">;
  const content = inlineMentionNames?.length
    ? highlightInlineMentions(children, inlineMentionNames, mentionableNames, onMentionClick)
    : children;
  return <blockquote {...rest}>{content}</blockquote>;
}

type CodeProps = { className?: string; children?: ReactNode };

function nodeText(children: ReactNode): string {
  if (typeof children === "string") return children;
  if (Array.isArray(children)) return children.map(nodeText).join("");
  return "";
}

// Plugin arrays are module constants on purpose. A fresh array literal is a new
// identity on every render, which makes react-markdown rebuild the whole
// processor — once per streamed token, on the hot path.
type MarkdownOptions = ComponentProps<typeof ReactMarkdown>;

function markdownUrlTransform(url: string, key: string): string {
  // Preserve local file references for the overrides' lookup. Both overrides
  // only give actual navigation or image sources to external URLs.
  if ((key === "href" || key === "src") && /^(?:file:\/\/\/|sandbox:\/|[a-z]:[/\\])/i.test(url) && threadFileLinkPath(url)) {
    return url;
  }
  return defaultUrlTransform(url);
}

function useFileLink(href: string | undefined) {
  const links = useContext(MarkdownFileLinks);
  const path = href && links ? threadFileLinkPath(href) : undefined;
  if (!href || !links || !path) return undefined;
  const artifact = links.resolve(href);
  if (!artifact && (!links.preparing || !extensionOf(path))) return undefined;
  return { ...links, path, artifact };
}

function MarkdownFileReference({ file, label, imageAlt }: {
  file: NonNullable<ReturnType<typeof useFileLink>>;
  label: ReactNode;
  imageAlt?: string;
}) {
  const { t } = useTranslation();
  const { artifact } = file;
  const thumbnail = artifact && imageAlt !== undefined && artifactPreviewMode(artifact) === "image" ? (
    <InlineArtifactImage key={artifact.id} artifact={artifact} sessionId={file.sessionId} alt={imageAlt} />
  ) : null;
  const icon = (
    <span className="md-file-icon" aria-hidden="true">
      {artifact
        ? <ArtifactKindIcon kind={artifact.kind} name={artifactFileName(artifact)} contentType={artifact.contentType} size={ICON.sm} />
        : <WorkspaceFileIcon name={file.path} size={ICON.sm} />}
    </span>
  );
  // Live prose is read through a debounced announcement. Ready files also
  // have a focusable attachment control outside that aria-hidden subtree.
  if (!artifact || file.streaming) {
    return (
      <span className="md-file-reference">
        {thumbnail}
        {icon}{label}{!artifact ? <span className="md-file-pending"> · {t("artifact.preparing_file")}</span> : null}
      </span>
    );
  }
  return (
    <button
      type="button"
      className={`md-file-link${thumbnail ? " md-file-thumbnail" : ""}`}
      onClick={() => file.open(artifact)}
      aria-label={thumbnail ? imageAlt || artifact.title : undefined}
    >
      {thumbnail}
      <span>{icon}{label}</span>
    </button>
  );
}

const MarkdownLink: NonNullable<Components["a"]> = ({ href, children, ...props }) => {
  const rest = omit(props, "node");
  const kind = markdownLinkKind(href);
  const file = useFileLink(href);
  // A linked image uses the outer link's destination and must not render a
  // second interactive control inside it.
  const label = <MarkdownFileLinks.Provider value={null}>{children}</MarkdownFileLinks.Provider>;
  if (kind === "external") {
    return <a href={href} target="_blank" rel="noreferrer noopener" {...rest}>{label}</a>;
  }
  if (kind === "fragment") return <a href={href} {...rest}>{label}</a>;
  if (file) {
    return <MarkdownFileReference file={file} label={label} />;
  }
  return <span className="md-link-inert" title={href || undefined}>{label}</span>;
};

const MarkdownImage: NonNullable<Components["img"]> = ({ src, alt, ...props }) => {
  const rest = omit(props, "node");
  const href = typeof src === "string" ? src : undefined;
  const file = useFileLink(href);
  if (markdownLinkKind(href) !== "external") {
    if (file) {
      const label = alt || file.artifact?.title || file.path.split("/").at(-1);
      return <MarkdownFileReference file={file} label={label} imageAlt={alt ?? ""} />;
    }
    return <span className="md-image-inert" title={href || undefined}>{alt || href}</span>;
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element -- static export (no next/image optimizer); markdown images have no known size
    <img src={href} alt={alt ?? ""} loading="lazy" decoding="async" {...rest} />
  );
};

const REMARK_PLUGINS: MarkdownOptions["remarkPlugins"] = [
  remarkGfm,
  // Agent CLIs emit hard-wrapped prose and expect the wrap to show. CommonMark
  // folds a single newline into a space; remark-breaks keeps it a line break.
  remarkBreaks,
  // `$$` only. remark-math's own `$…$` typeset "costs $5 per seat and $10 for
  // pro" as an equation; normalizeMathDelimiters decides which `$…$`, `\(…\)`
  // and `\[…\]` are math and rewrites just those to `$$`.
  [remarkMath, { singleDollarTextMath: false }],
];

type RehypePlugins = NonNullable<MarkdownOptions["rehypePlugins"]>;
// Keep raw HTML escaped, and give headings stable links in document previews.
const REHYPE_PLUGINS: RehypePlugins = [rehypeSlug];
const POSSIBLE_MATH_FENCE = /(?:^|[^`~])(?:`{3,}|~{3,})[ \t]*(?:math(?=[\s&]|$)|[^\s`~]*&)/;
let mathPlugins: RehypePlugins | undefined;
let mathRequest: Promise<RehypePlugins> | undefined;

function useMathPlugins(text: string) {
  // remark-math sees normalized dollar delimiters. rehype-katex also accepts
  // ```math fences, including info strings with an HTML character reference.
  const hasMath = text.includes("$$") || POSSIBLE_MATH_FENCE.test(text);
  const [plugins, setPlugins] = useState(() => mathPlugins);
  useEffect(() => {
    if (!hasMath || plugins) return;
    let current = true;
    mathRequest ??= import("./markdown/katex").then(
      ({ default: katex }) => (mathPlugins = [
        [katex, { throwOnError: false, trust: false, output: "htmlAndMathml" }],
        ...REHYPE_PLUGINS,
      ]),
      (error: unknown) => {
        mathRequest = undefined;
        throw error;
      },
    );
    void mathRequest.then(
      (loaded) => { if (current) setPlugins(loaded); },
      () => { /* Keep the source readable if the math chunk is unavailable. */ },
    );
    return () => { current = false; };
  }, [hasMath, plugins]);
  return hasMath ? plugins ?? REHYPE_PLUGINS : REHYPE_PLUGINS;
}

// Shared GitHub-flavored Markdown renderer. A fenced code block always arrives
// as <pre><code>, inline code as a bare <code> — so the block chrome lives in
// the `pre` component. Sniffing newlines in `code` instead would misrender
// single-line fences as inline chips and multi-line code spans as blocks.
const MARKDOWN_COMPONENTS: Components = {
  p: MarkdownParagraph,
  li: MarkdownListItem,
  blockquote: MarkdownBlockquote,
  pre: ({ children }) => {
    const code = isValidElement<CodeProps>(children)
      ? (children as ReactElement<CodeProps>)
      : null;
    // Expose the TeX source while its renderer is loading.
    if (code?.props.className?.split(" ").includes("language-math")) return <pre>{children}</pre>;
    const text = normalizeOverEscapedQuotes(nodeText(code?.props.children).replace(/\n$/, ""));
    return <MarkdownFence code={text} language={fenceLanguage(code?.props.className)} />;
  },
  // A GFM table is the one block that cannot be made to fit a narrow column by
  // wrapping: past a few columns it either overflows the transcript or crushes
  // its cells. Give it its own scroll region so the page never scrolls sideways.
  table: MarkdownTable,
  a: MarkdownLink,
  img: MarkdownImage,
};

const DEMOTED_MARKDOWN_COMPONENTS: Components = {
  ...MARKDOWN_COMPONENTS,
  h1: ({ children, ...props }) => <h2 {...omit(props, "node")}>{children}</h2>,
  h2: ({ children, ...props }) => <h3 {...omit(props, "node")}>{children}</h3>,
  h3: ({ children, ...props }) => <h4 {...omit(props, "node")}>{children}</h4>,
  h4: ({ children, ...props }) => <h5 {...omit(props, "node")}>{children}</h5>,
  h5: ({ children, ...props }) => <h6 {...omit(props, "node")}>{children}</h6>,
};

/**
 * Renders agent-authored Markdown: GFM tables/strikethrough/task lists/
 * footnotes, highlighted code fences with a copy control, TeX math via KaTeX
 * (`$$…$$`, `\[…\]`, `\(…\)`, and `$…$` that reads as TeX — see
 * normalizeMathDelimiters), and ```mermaid fences as diagrams.
 *
 * Output is HTML-escaped — raw HTML is not parsed, highlight.js escapes fence
 * bodies, and Mermaid renders under its strict security level. Absolute links
 * open in a new tab with `noopener`, and `#` links stay in place. In agent
 * replies, indexed workspace files open in Files. Remote images load from
 * their origin.
 *
 * `variant` picks the reading: `chat` matches the transcript's body rhythm,
 * `document` gives the thread space preview document scale and a measure.
 */
export function Markdown({
  text,
  variant = "chat",
  demoteHeadings = false,
}: {
  text: string;
  variant?: MarkdownVariant;
  demoteHeadings?: boolean;
}) {
  return (
    <div className={`md-body ${variant === "document" ? "doc-prose" : "agent-prose"}`}>
      <MarkdownContent text={text} demoteHeadings={demoteHeadings} />
    </div>
  );
}

/** Markdown content without the prose wrapper, for composition in live output.
 *
 *  `live` marks the text as a prefix of an in-flight stream: a half-written
 *  fence is not yet a diagram and not yet worth copying.
 *
 *  Memoized: a full react-markdown parse runs every plugin over the whole
 *  text, so a parent re-render with the same text must not repeat it. Streamed
 *  output renders as one of these per block (lib/markdownBlocks), so settled
 *  blocks skip the parse while only the growing tail re-runs it. */
export const MarkdownContent = memo(function MarkdownContent({
  text,
  live = false,
  demoteHeadings = false,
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
  demoteHeadings?: boolean;
  leadingMentions?: readonly string[];
  leadingGoal?: boolean;
  leadingDelegate?: boolean;
  leadingSkills?: readonly string[];
  inlineMentionNames?: readonly string[];
  mentionableNames?: ReadonlyMap<string, string>;
  onMentionClick?: (displayName: string) => void;
}) {
  const normalized = normalizeMathDelimiters(text);
  const rehypePlugins = useMathPlugins(normalized);
  const mode = useMemo(
    () => ({ live, leadingMentions, leadingGoal, leadingDelegate, leadingSkills, inlineMentionNames, mentionableNames, onMentionClick }),
    [live, leadingMentions, leadingGoal, leadingDelegate, leadingSkills, inlineMentionNames, mentionableNames, onMentionClick],
  );
  return (
    <MarkdownModeProvider value={mode}>
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={rehypePlugins}
        components={demoteHeadings ? DEMOTED_MARKDOWN_COMPONENTS : MARKDOWN_COMPONENTS}
        urlTransform={markdownUrlTransform}
      >
        {normalized}
      </ReactMarkdown>
    </MarkdownModeProvider>
  );
});
