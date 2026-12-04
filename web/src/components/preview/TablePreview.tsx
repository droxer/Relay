"use client";

import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  parseDelimitedTable,
  type ParsedSheet,
  type ParsedTable,
  type ParsedWorkbook,
} from "../../lib/filePreviewParsers";
import { extensionOf } from "../../lib/fileKinds";

export function TableGrid({ table }: { table: ParsedTable }) {
  const { t } = useTranslation();
  if (table.headers.length === 0) {
    return <p className="artifact-viewer-status">{t("workspace.empty_file")}</p>;
  }
  return (
    <div className="file-preview-table-wrap">
      <div className="file-preview-meta-bar tnum">
        <span>{t("preview.table_summary", { rows: table.totalRows, columns: table.headers.length })}</span>
        {table.truncated ? (
          <span>{t("preview.table_truncated", { shown: table.rows.length, total: table.totalRows })}</span>
        ) : null}
      </div>
      <div className="file-preview-table-scroll">
        <table className="file-preview-table">
          <thead>
            <tr>
              <th className="file-preview-table-rn" scope="col">#</th>
              {table.headers.map((header, colIdx) => (
                <th key={colIdx} scope="col">{header}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {table.rows.map((row, rowIdx) => (
              <tr key={rowIdx}>
                <td className="file-preview-table-rn tnum">{rowIdx + 1}</td>
                {row.map((cell, colIdx) => (
                  <td key={colIdx}>{cell}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function DelimitedTablePreview({ text, name }: { text: string; name: string }) {
  const delimiter = extensionOf(name) === "tsv" ? "\t" : ",";
  const table = useMemo(() => parseDelimitedTable(text, delimiter), [text, delimiter]);
  return <TableGrid table={table} />;
}

export function WorkbookTablePreview({ workbook }: { workbook: ParsedWorkbook }) {
  const { t } = useTranslation();
  const [activeSheet, setActiveSheet] = useState(0);
  const sheets: ParsedSheet[] = workbook.sheets;
  if (sheets.length === 0) {
    return <p className="artifact-viewer-status">{t("workspace.empty_file")}</p>;
  }
  const current = sheets[Math.min(activeSheet, sheets.length - 1)];
  return (
    <div className="file-preview-workbook">
      {sheets.length > 1 ? (
        <div className="file-preview-sheet-tabs" role="tablist" aria-label={t("preview.sheets_label")}>
          {sheets.map((sheet, index) => (
            <button
              key={`${sheet.name}-${index}`}
              type="button"
              role="tab"
              aria-selected={index === activeSheet}
              className={`file-preview-sheet-tab${index === activeSheet ? " is-active" : ""}`}
              onClick={() => setActiveSheet(index)}
            >
              {sheet.name}
            </button>
          ))}
        </div>
      ) : null}
      <TableGrid table={current} />
    </div>
  );
}
