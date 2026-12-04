"use client";

import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { isJsonLinesFile } from "../../lib/fileKinds";
import { parseJsonPreview } from "../../lib/filePreviewParsers";
import { CodeView } from "../CodeView";
import { DisclosureChevron, ICON } from "../icons";

function JsonValueNode({
  label,
  value,
  depth,
}: {
  label?: string;
  value: unknown;
  depth: number;
}) {
  const [expanded, setExpanded] = useState(depth < 2);

  if (value === null) {
    return (
      <div className="file-preview-json-leaf">
        {label !== undefined ? <span className="file-preview-json-key">{label}: </span> : null}
        <span className="file-preview-json-null">null</span>
      </div>
    );
  }
  if (typeof value === "boolean") {
    return (
      <div className="file-preview-json-leaf">
        {label !== undefined ? <span className="file-preview-json-key">{label}: </span> : null}
        <span className="file-preview-json-bool">{String(value)}</span>
      </div>
    );
  }
  if (typeof value === "number") {
    return (
      <div className="file-preview-json-leaf">
        {label !== undefined ? <span className="file-preview-json-key">{label}: </span> : null}
        <span className="file-preview-json-num">{value}</span>
      </div>
    );
  }
  if (typeof value === "string") {
    return (
      <div className="file-preview-json-leaf">
        {label !== undefined ? <span className="file-preview-json-key">{label}: </span> : null}
        <span className="file-preview-json-str">&quot;{value}&quot;</span>
      </div>
    );
  }

  const isArray = Array.isArray(value);
  const entries: [string, unknown][] = isArray
    ? value.map((item, idx) => [String(idx), item])
    : Object.entries(value as Record<string, unknown>);
  const openBracket = isArray ? "[" : "{";
  const closeBracket = isArray ? "]" : "}";

  if (entries.length === 0) {
    return (
      <div className="file-preview-json-leaf">
        {label !== undefined ? <span className="file-preview-json-key">{label}: </span> : null}
        <span className="file-preview-json-punct">{openBracket}{closeBracket}</span>
      </div>
    );
  }

  return (
    <div className="file-preview-json-branch">
      <button
        type="button"
        className="file-preview-json-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className={`file-preview-json-chevron${expanded ? " is-open" : ""}`} aria-hidden="true">
          <DisclosureChevron size={ICON.xs} />
        </span>
        {label !== undefined ? <span className="file-preview-json-key">{label}: </span> : null}
        <span className="file-preview-json-punct">
          {expanded ? openBracket : `${openBracket} … ${entries.length} ${closeBracket}`}
        </span>
      </button>
      {expanded ? (
        <div className="file-preview-json-children">
          {entries.slice(0, 200).map(([k, v]) => (
            <JsonValueNode key={k} label={isArray ? `[${k}]` : k} value={v} depth={depth + 1} />
          ))}
          {entries.length > 200 ? (
            <div className="file-preview-json-more">… +{entries.length - 200}</div>
          ) : null}
          <div className="file-preview-json-punct">{closeBracket}</div>
        </div>
      ) : null}
    </div>
  );
}

export function JsonPreview({ text, name }: { text: string; name: string }) {
  const { t } = useTranslation();
  const isLines = isJsonLinesFile(name);
  const parsed = useMemo(() => parseJsonPreview(text, isLines), [text, isLines]);

  if (!parsed.ok) {
    return <CodeView code={text} language="json" />;
  }

  return (
    <div className="file-preview-json">
      {parsed.isLines && parsed.lineCount !== undefined ? (
        <div className="file-preview-meta-bar tnum">
          <span>{t("preview.jsonl_summary", { count: parsed.lineCount })}</span>
        </div>
      ) : null}
      <div className="file-preview-json-tree">
        <JsonValueNode value={parsed.value} depth={0} />
      </div>
    </div>
  );
}
