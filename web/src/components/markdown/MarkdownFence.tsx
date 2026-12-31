"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { shouldRenderDiagram } from "../../lib/markdown";
import { useSyntax } from "../../hooks/useHighlightedHtml";
import {
  ActionCopy,
  CheckIcon,
  ICON,
} from "../icons";
import { useMarkdownMode } from "./context";
import { MermaidDiagram } from "./MermaidDiagram";
import { Button } from "@/components/ui/button";

function CopyFenceButton({ text }: { text: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);

  const handleCopy = useCallback(async () => {
    const settle = (ok: boolean) => {
      setCopied(ok);
      setFailed(!ok);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => { setCopied(false); setFailed(false); }, 1800);
    };
    try {
      await navigator.clipboard.writeText(text);
      settle(true);
    } catch {
      // Non-secure context or denied permission. The block is selectable, so
      // say so on the control rather than failing silently.
      settle(false);
    }
  }, [text]);

  const label = failed
    ? t("message.copy_code_failed")
    : copied
      ? t("artifact.copied")
      : t("message.copy_code");

  return (
    <Button variant="ghost" type="button" className="md-fence-copy" onClick={handleCopy} aria-label={label}>
      {copied ? <CheckIcon size={ICON.sm} aria-hidden="true" /> : <ActionCopy size={ICON.sm} aria-hidden="true" />}
      <span className="md-fence-copy-label">{label}</span>
    </Button>
  );
}

function FenceBody({ code, language, live }: { code: string; language: string | null; live: boolean }) {
  const syntax = useSyntax();
  if (!syntax) return <code className="hljs">{code}</code>;
  if (!live) return <code className="hljs" dangerouslySetInnerHTML={{ __html: syntax.highlightToHtml(code, language) }} />;
  const { settled, tail } = syntax.highlightLiveToHtml(code, language);
  return (
    <code className="hljs">
      <span dangerouslySetInnerHTML={{ __html: settled }} />
      {tail}
    </code>
  );
}

/**
 * A fenced code block: language caption, syntax highlighting, and a copy
 * control — or, for a diagram dialect, the rendered diagram.
 *
 * The wrapper element is unconditional. Adding it only once a run settles
 * would reshuffle the DOM at exactly the moment the reader is looking at it,
 * and the streaming caret in agent-stream.css hangs off this structure.
 */
export function MarkdownFence({ code, language }: { code: string; language: string | null }) {
  const { live } = useMarkdownMode();

  // Short live fences cache their complete lines while the tail grows. Long
  // fences stay plain while streaming to bound parser work; settled fences
  // receive one full highlight.
  const fence = (
    <pre className="agent-code code" tabIndex={0}>
      <FenceBody code={code} language={language} live={live} />
    </pre>
  );

  if (shouldRenderDiagram(language, live)) {
    return (
      <div className="md-fence">
        <MermaidDiagram code={code} fallback={fence} />
      </div>
    );
  }

  // A header bar carries the language and the copy control, so neither sits
  // over the first line of code. A live fence is still growing — a copy would
  // capture a partial snippet — so it shows the language alone.
  const showHead = Boolean(language) || !live;
  return (
    <div className="md-fence" data-head={showHead || undefined}>
      {showHead ? (
        <div className="md-fence-head">
          <span className="agent-code-lang">{language ?? ""}</span>
          {live ? null : <CopyFenceButton text={code} />}
        </div>
      ) : null}
      {fence}
    </div>
  );
}
