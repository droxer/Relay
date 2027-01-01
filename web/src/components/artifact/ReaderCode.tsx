import { createContext, useMemo } from "react";

export const WrapContext = createContext({ wrap: false, toggle: () => {} });

// Highlight.js emits escaped text and nested spans. Insert a marker inside
// the current span on each newline so multiline tokens keep their styling.
export function WrappedCode({ html }: { html: string }) {
  const numbered = useMemo(() => {
    let line = 0;
    const marker = () => `<span aria-hidden="true" class="reader-line" data-line="${++line}"></span>`;
    return marker() + html.replace(/\n/g, () => "\n" + marker());
  }, [html]);
  return (
    <pre className="code-body reader-wrapped">
      <code className="hljs" dangerouslySetInnerHTML={{ __html: numbered }} />
    </pre>
  );
}
