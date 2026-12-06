import { useEffect, useMemo, useState } from "react";
import { escapeCodeHtml, getLoadedSyntax, loadSyntax } from "../lib/syntaxLoader";

export function useSyntax() {
  const [syntax, setSyntax] = useState(getLoadedSyntax);
  useEffect(() => {
    if (syntax) return;
    let current = true;
    void loadSyntax().then(
      (module) => { if (current) setSyntax(module); },
      () => { /* Keep the code readable as plain text. */ },
    );
    return () => { current = false; };
  }, [syntax]);
  return syntax;
}

/** Syntax-highlighted HTML for `code`, rendered as escaped plain text for the
 *  one paint before highlight.js loads (see lib/syntaxLoader). */
export function useHighlightedHtml(code: string, language?: string | null): string {
  const syntax = useSyntax();
  return useMemo(
    () => syntax ? syntax.highlightToHtml(code, language) : escapeCodeHtml(code),
    [code, language, syntax],
  );
}
