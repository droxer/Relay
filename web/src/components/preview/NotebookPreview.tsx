"use client";

import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { parseNotebook } from "../../lib/filePreviewParsers";
import { CodeView } from "../CodeView";
import { Markdown } from "../LazyMarkdown";

export function NotebookPreview({ text }: { text: string }) {
  const { t } = useTranslation();
  const notebook = useMemo(() => parseNotebook(text), [text]);

  if (!notebook) {
    return <CodeView code={text} language="json" />;
  }

  return (
    <div className="file-preview-notebook flex flex-col gap-(--sp-3)">
      <div className="file-preview-meta-bar tnum">
        <span>{t("preview.notebook_summary", { cells: notebook.cells.length, language: notebook.language })}</span>
      </div>
      <div className="file-preview-notebook-cells flex flex-col gap-(--sp-3)">
        {notebook.cells.map((cell, index) => (
          <div key={index} className={`file-preview-notebook-cell is-${cell.cellType}`}>
            {cell.cellType === "markdown" ? (
              <Markdown text={cell.source} variant="document" />
            ) : cell.cellType === "code" ? (
              <>
                <div className="file-preview-notebook-gutter tnum">
                  In [{cell.executionCount ?? " "}]:
                </div>
                <CodeView code={cell.source} language={notebook.language} />
                {cell.outputs.length > 0 ? (
                  <div className="file-preview-notebook-outputs">
                    {cell.outputs.map((output, outIdx) => (
                      <div key={outIdx} className={`file-preview-notebook-output is-${output.kind}`}>
                        {output.kind === "image" && output.dataUrl ? (
                          // eslint-disable-next-line @next/next/no-img-element -- embedded notebook output
                          <img className="artifact-image-preview" src={output.dataUrl} alt={t("preview.notebook_output_image")} />
                        ) : (
                          <pre className="artifact-plain">{output.text}</pre>
                        )}
                      </div>
                    ))}
                  </div>
                ) : null}
              </>
            ) : (
              <pre className="artifact-plain">{cell.source}</pre>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
