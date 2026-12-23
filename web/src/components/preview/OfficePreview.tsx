"use client";

import { Fragment, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { DetailSkeleton } from "../DetailSkeleton";
import type { OfficeDocumentKind } from "../../lib/fileKinds";
import {
  parseOfficeFile,
  type DocxBlock,
  type DocxRun,
  type ParsedDocument,
  type ParsedOfficeContent,
  type ParsedPresentation,
} from "../../lib/filePreviewParsers";
import { WorkbookTablePreview } from "./TablePreview";

function StyledRuns({ runs }: { runs: DocxRun[] }) {
  return (
    <>
      {runs.map((run, idx) => {
        const lines = run.text.split("\n");
        let content: React.ReactNode = lines.map((line, lineIdx) => (
          <Fragment key={lineIdx}>
            {lineIdx > 0 ? <br /> : null}
            {line}
          </Fragment>
        ));
        if (run.code) content = <code>{content}</code>;
        if (run.bold) content = <strong>{content}</strong>;
        if (run.italic) content = <em>{content}</em>;
        if (run.underline) content = <u>{content}</u>;
        if (run.strike) content = <s>{content}</s>;
        return <Fragment key={idx}>{content}</Fragment>;
      })}
    </>
  );
}

function DocumentBlocks({ document }: { document: ParsedDocument }) {
  const { t } = useTranslation();
  if (document.blocks.length === 0) {
    return <p className="artifact-viewer-status">{t("workspace.empty_file")}</p>;
  }
  return (
    <article className="file-preview-doc">
      {document.blocks.map((block: DocxBlock, index) => {
        if (block.kind === "heading") {
          const level = Math.min(6, Math.max(1, block.level));
          const className = `file-preview-doc-h${level}`;
          return (
            <div key={index} role="heading" aria-level={level} className={className}>
              <StyledRuns runs={block.runs} />
            </div>
          );
        }
        if (block.kind === "paragraph") {
          return (
            <p key={index} className={`file-preview-doc-p${block.isListItem ? " is-list-item" : ""}`}>
              <StyledRuns runs={block.runs} />
            </p>
          );
        }
        if (block.kind === "image") {
          return (
            // eslint-disable-next-line @next/next/no-img-element -- embedded document image
            <img key={index} className="file-preview-doc-img" src={block.dataUrl} alt={block.alt} />
          );
        }
        return (
          <div key={index} className="file-preview-table-scroll">
            <table className="file-preview-table">
              <tbody>
                {block.rows.map((row, rIdx) => (
                  <tr key={rIdx}>
                    {row.map((cell, cIdx) => (
                      <td key={cIdx}>{cell}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      })}
    </article>
  );
}

function PresentationSlides({ presentation }: { presentation: ParsedPresentation }) {
  const { t } = useTranslation();
  if (presentation.slides.length === 0) {
    return <p className="artifact-viewer-status">{t("workspace.empty_file")}</p>;
  }
  return (
    <div className="file-preview-slides flex flex-col gap-(--sp-3)">
      <div className="file-preview-meta-bar tnum">
        <span>{t("preview.slides_summary", { count: presentation.slides.length })}</span>
      </div>
      {presentation.slides.map((slide) => (
        <section key={slide.index} className="file-preview-slide-card">
          <header className="file-preview-slide-head">
            <span className="file-preview-slide-num tnum">
              {t("preview.slide_number", { number: slide.index })}
            </span>
            {slide.title ? <h3 className="file-preview-slide-title">{slide.title}</h3> : null}
          </header>
          <div className="file-preview-slide-body">
            {slide.paragraphs.length > 0 ? (
              <ul className="file-preview-slide-list">
                {slide.paragraphs.map((line, idx) => (
                  <li key={idx}>{line}</li>
                ))}
              </ul>
            ) : null}
            {slide.tables.map((table, tIdx) => (
              <div key={tIdx} className="file-preview-table-scroll">
                <table className="file-preview-table">
                  <tbody>
                    {table.map((row, rIdx) => (
                      <tr key={rIdx}>
                        {row.map((cell, cIdx) => (
                          <td key={cIdx}>{cell}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ))}
            {slide.images.map((src, imgIdx) => (
              // eslint-disable-next-line @next/next/no-img-element -- embedded slide image
              <img key={imgIdx} className="file-preview-doc-img" src={src} alt={t("preview.slide_number", { number: slide.index })} />
            ))}
            {slide.notes ? (
              <details className="file-preview-slide-notes">
                <summary>{t("preview.slide_notes")}</summary>
                <p>{slide.notes}</p>
              </details>
            ) : null}
          </div>
        </section>
      ))}
    </div>
  );
}

export function OfficePreview({
  bytes,
  kind,
  truncated = false,
}: {
  bytes: Uint8Array;
  kind: OfficeDocumentKind;
  truncated?: boolean;
}) {
  const { t } = useTranslation();
  const [result, setResult] = useState<
    | { bytes: Uint8Array; kind: OfficeDocumentKind; status: "ready"; content: ParsedOfficeContent }
    | { bytes: Uint8Array; kind: OfficeDocumentKind; status: "error"; message: string }
    | null
  >(null);

  useEffect(() => {
    if (truncated) return;
    let cancelled = false;
    parseOfficeFile(bytes, kind)
      .then((content) => {
        if (!cancelled) setResult({ bytes, kind, status: "ready", content });
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setResult({
            bytes,
            kind,
            status: "error",
            message: error instanceof Error ? error.message : t("artifact.preview_unavailable"),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [bytes, kind, truncated, t]);

  if (truncated) {
    return <p className="artifact-viewer-status">{t("preview.truncated_binary")}</p>;
  }
  const current = result && result.bytes === bytes && result.kind === kind ? result : null;
  if (!current) {
    return <DetailSkeleton variant="file" label={t("artifact.loading_preview")} />;
  }
  if (current.status === "error") {
    return <p className="artifact-viewer-status" role="alert">{current.message}</p>;
  }
  if (current.content.kind === "document") {
    return <DocumentBlocks document={current.content.document} />;
  }
  if (current.content.kind === "workbook") {
    return <WorkbookTablePreview workbook={current.content.workbook} />;
  }
  return <PresentationSlides presentation={current.content.presentation} />;
}
