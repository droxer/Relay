import { useMemo } from "react";
import { useTranslation } from "react-i18next";

type DiffLineKind = "add" | "del" | "meta" | "hunk" | "context";

function classifyDiffLine(line: string): DiffLineKind {
  if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("index ")) {
    return "meta";
  }
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "context";
}

/** Unified diff with per-line add/delete coloring and a gutter. */
export function DiffView({ text }: { text: string }) {
  const { t } = useTranslation();
  const lines = useMemo(() => text.split(/\r?\n/), [text]);
  return (
    <div className="artifact-diff" role="group" aria-label={t("artifact.kind.diff")}>
      {lines.map((line, index) => {
        const kind = classifyDiffLine(line);
        const sign = kind === "add" ? "+" : kind === "del" ? "-" : " ";
        // The gutter draws the sign, so the text drops its own leading
        // +/-/space — it printed twice ("- -") and indented every line.
        const body = kind === "add" || kind === "del" || (kind === "context" && line.startsWith(" "))
          ? line.slice(1)
          : line;
        return (
          <div key={index} className={`artifact-diff-line is-${kind}`}>
            <span className="artifact-diff-ln" aria-hidden="true">{index + 1}</span>
            <span className="artifact-diff-sign" aria-hidden="true">{sign}</span>
            <span className="artifact-diff-text">{body || " "}</span>
          </div>
        );
      })}
    </div>
  );
}
