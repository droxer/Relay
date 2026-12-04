// Pure, zero-dependency parsers for rich file previews:
// CSV/TSV tables, JSON/JSONL, Jupyter Notebooks, DOCX, XLSX, PPTX, ODT/ODS/ODP,
// ZIP archives, and binary Hex/ASCII inspection.

import { imageMimeForFile, type OfficeDocumentKind } from "./fileKinds.ts";
import { attrValue, childElements, findDescendants, firstDescendant, parseXml, textContent, type XmlElement } from "./xmlMini.ts";
import { readZipEntries, type ZipEntry } from "./zipReader.ts";

// ---------------------------------------------------------------------------
// Base64 helpers
// ---------------------------------------------------------------------------

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

// ---------------------------------------------------------------------------
// CSV / TSV table parser (RFC 4180)
// ---------------------------------------------------------------------------

export interface ParsedTable {
  headers: string[];
  rows: string[][];
  totalRows: number;
  truncated: boolean;
}

const MAX_TABLE_ROWS = 500;

export function parseDelimitedTable(text: string, delimiter: "," | "\t", maxRows = MAX_TABLE_ROWS): ParsedTable {
  const source = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const allRows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let totalRows = 0;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (inQuotes) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && source[i + 1] === "\n") i += 1;
      row.push(field);
      field = "";
      if (row.length > 1 || row[0] !== "") {
        totalRows += 1;
        if (allRows.length <= maxRows) allRows.push(row);
      }
      row = [];
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.length > 1 || row[0] !== "") {
      totalRows += 1;
      if (allRows.length <= maxRows) allRows.push(row);
    }
  }

  if (allRows.length === 0) {
    return { headers: [], rows: [], totalRows: 0, truncated: false };
  }

  const headers = allRows[0];
  const dataRows = allRows.slice(1, maxRows + 1);
  const columnCount = Math.max(headers.length, ...dataRows.map((r) => r.length));
  const paddedHeaders = Array.from({ length: columnCount }, (_, idx) => headers[idx] ?? `Col ${idx + 1}`);
  const paddedRows = dataRows.map((r) => Array.from({ length: columnCount }, (_, idx) => r[idx] ?? ""));

  return {
    headers: paddedHeaders,
    rows: paddedRows,
    totalRows: Math.max(0, totalRows - 1),
    truncated: totalRows - 1 > maxRows,
  };
}

// ---------------------------------------------------------------------------
// JSON / JSONL parser
// ---------------------------------------------------------------------------

export type ParsedJsonResult =
  | { ok: true; value: unknown; isLines: boolean; lineCount?: number }
  | { ok: false; error: string };

export function parseJsonPreview(text: string, isJsonLines: boolean): ParsedJsonResult {
  if (isJsonLines) {
    const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
    const items: unknown[] = [];
    for (let i = 0; i < Math.min(lines.length, 500); i += 1) {
      try {
        items.push(JSON.parse(lines[i]));
      } catch (err) {
        return { ok: false, error: `Line ${i + 1}: ${err instanceof Error ? err.message : String(err)}` };
      }
    }
    return { ok: true, value: items, isLines: true, lineCount: lines.length };
  }
  try {
    return { ok: true, value: JSON.parse(text), isLines: false };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// ---------------------------------------------------------------------------
// Jupyter Notebook (.ipynb) parser
// ---------------------------------------------------------------------------

export interface NotebookOutput {
  kind: "text" | "image" | "error";
  text?: string;
  mime?: string;
  dataUrl?: string;
}

export interface NotebookCell {
  cellType: "markdown" | "code" | "raw";
  source: string;
  executionCount: number | null;
  outputs: NotebookOutput[];
}

export interface ParsedNotebook {
  language: string;
  cells: NotebookCell[];
}

function joinNotebookSource(source: unknown): string {
  if (typeof source === "string") return source;
  if (Array.isArray(source)) return source.map((part) => String(part)).join("");
  return "";
}

function parseCellOutputs(rawOutputs: unknown): NotebookOutput[] {
  if (!Array.isArray(rawOutputs)) return [];
  const outputs: NotebookOutput[] = [];
  for (const raw of rawOutputs) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const type = item.output_type;
    if (type === "stream") {
      const text = joinNotebookSource(item.text);
      if (text) outputs.push({ kind: "text", text });
    } else if (type === "error") {
      const ename = typeof item.ename === "string" ? item.ename : "Error";
      const evalue = typeof item.evalue === "string" ? item.evalue : "";
      outputs.push({ kind: "error", text: `${ename}: ${evalue}`.trim() });
    } else if (type === "execute_result" || type === "display_data") {
      const data = item.data as Record<string, unknown> | undefined;
      if (!data) continue;
      if (data["image/png"]) {
        const b64 = joinNotebookSource(data["image/png"]).replace(/\s+/g, "");
        outputs.push({ kind: "image", mime: "image/png", dataUrl: `data:image/png;base64,${b64}` });
      } else if (data["image/jpeg"]) {
        const b64 = joinNotebookSource(data["image/jpeg"]).replace(/\s+/g, "");
        outputs.push({ kind: "image", mime: "image/jpeg", dataUrl: `data:image/jpeg;base64,${b64}` });
      } else if (data["image/svg+xml"]) {
        const svg = joinNotebookSource(data["image/svg+xml"]);
        outputs.push({ kind: "image", mime: "image/svg+xml", dataUrl: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}` });
      } else if (data["text/plain"]) {
        const text = joinNotebookSource(data["text/plain"]);
        if (text) outputs.push({ kind: "text", text });
      }
    }
  }
  return outputs;
}

export function parseNotebook(text: string): ParsedNotebook | null {
  try {
    const doc = JSON.parse(text) as Record<string, unknown>;
    if (!Array.isArray(doc.cells)) return null;
    const metadata = (doc.metadata ?? {}) as Record<string, unknown>;
    const kernelspec = (metadata.kernelspec ?? {}) as Record<string, unknown>;
    const langInfo = (metadata.language_info ?? {}) as Record<string, unknown>;
    const language = typeof langInfo.name === "string"
      ? langInfo.name
      : typeof kernelspec.language === "string"
        ? kernelspec.language
        : "python";

    const cells: NotebookCell[] = doc.cells.map((raw) => {
      const cell = (raw ?? {}) as Record<string, unknown>;
      const cellType = cell.cell_type === "markdown" || cell.cell_type === "code" ? cell.cell_type : "raw";
      return {
        cellType,
        source: joinNotebookSource(cell.source),
        executionCount: typeof cell.execution_count === "number" ? cell.execution_count : null,
        outputs: parseCellOutputs(cell.outputs),
      };
    });
    return { language, cells };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Office & OpenDocument parsers (DOCX, XLSX, PPTX, ODT, ODS, ODP)
// ---------------------------------------------------------------------------

export interface DocxRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  code?: boolean;
}

export type DocxBlock =
  | { kind: "heading"; level: number; runs: DocxRun[] }
  | { kind: "paragraph"; runs: DocxRun[]; isListItem?: boolean }
  | { kind: "table"; rows: string[][] }
  | { kind: "image"; dataUrl: string; alt: string };

export interface ParsedDocument {
  blocks: DocxBlock[];
}

export interface ParsedSheet extends ParsedTable {
  name: string;
}

export interface ParsedWorkbook {
  sheets: ParsedSheet[];
}

export interface ParsedSlide {
  index: number;
  title: string;
  paragraphs: string[];
  tables: string[][][];
  images: string[];
  notes: string;
}

export interface ParsedPresentation {
  slides: ParsedSlide[];
}

export type ParsedOfficeContent =
  | { kind: "document"; document: ParsedDocument }
  | { kind: "workbook"; workbook: ParsedWorkbook }
  | { kind: "presentation"; presentation: ParsedPresentation };

function indexZip(entries: ZipEntry[]): Map<string, ZipEntry> {
  const map = new Map<string, ZipEntry>();
  for (const entry of entries) {
    map.set(entry.path.replace(/^\/+/, ""), entry);
  }
  return map;
}

function resolveZipTarget(baseDir: string, target: string): string {
  const clean = target.replace(/^\/+/, "");
  if (target.startsWith("/")) return clean;
  const parts = [...(baseDir ? baseDir.split("/") : []), ...clean.split("/")];
  const resolved: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") resolved.pop();
    else resolved.push(part);
  }
  return resolved.join("/");
}

async function parseRelationships(map: Map<string, ZipEntry>, relsPath: string): Promise<Map<string, string>> {
  const rels = new Map<string, string>();
  const entry = map.get(relsPath);
  if (!entry) return rels;
  const xml = parseXml(await entry.readText());
  for (const rel of findDescendants(xml, "Relationship")) {
    const id = attrValue(rel, "Id");
    const target = attrValue(rel, "Target");
    if (id && target) rels.set(id, target);
  }
  return rels;
}

async function readEmbeddedImageDataUrl(map: Map<string, ZipEntry>, path: string): Promise<string | null> {
  const entry = map.get(path);
  if (!entry) return null;
  const mime = imageMimeForFile(path);
  if (!mime) return null;
  const bytes = await entry.readBytes();
  return `data:${mime};base64,${bytesToBase64(bytes)}`;
}

function headingLevelFromStyle(style: string | undefined): number {
  if (!style) return 0;
  const lower = style.toLowerCase();
  if (lower === "title") return 1;
  if (lower === "subtitle") return 2;
  const match = lower.match(/heading\s*([1-6])/);
  return match ? Number(match[1]) : 0;
}

function extractDocxRuns(paragraph: XmlElement): DocxRun[] {
  const runs: DocxRun[] = [];
  for (const r of findDescendants(paragraph, "r")) {
    const rPr = childElements(r, "rPr")[0];
    const bold = Boolean(rPr && childElements(rPr, "b").length > 0);
    const italic = Boolean(rPr && childElements(rPr, "i").length > 0);
    const underline = Boolean(rPr && childElements(rPr, "u").length > 0);
    const strike = Boolean(rPr && childElements(rPr, "strike").length > 0);
    const rFonts = rPr ? childElements(rPr, "rFonts")[0] : undefined;
    const fontName = (rFonts ? attrValue(rFonts, "ascii") ?? attrValue(rFonts, "hAnsi") : "")?.toLowerCase() ?? "";
    const code = fontName.includes("mono") || fontName.includes("courier") || fontName.includes("consolas");

    let text = "";
    for (const child of childElements(r)) {
      if (child.localName === "t") text += textContent(child);
      else if (child.localName === "tab") text += "\t";
      else if (child.localName === "br" || child.localName === "cr") text += "\n";
    }
    if (text) {
      runs.push({ text, bold, italic, underline, strike, code });
    }
  }
  return runs;
}

export async function parseDocx(bytes: Uint8Array): Promise<ParsedDocument> {
  const map = indexZip(readZipEntries(bytes));
  const docEntry = map.get("word/document.xml");
  if (!docEntry) throw new Error("Missing word/document.xml in DOCX archive.");

  const rels = await parseRelationships(map, "word/_rels/document.xml.rels");
  const xml = parseXml(await docEntry.readText());
  const body = firstDescendant(xml, "body") ?? xml;
  const blocks: DocxBlock[] = [];

  for (const child of childElements(body)) {
    if (child.localName === "p") {
      const pPr = childElements(child, "pPr")[0];
      const pStyle = pPr ? childElements(pPr, "pStyle")[0] : undefined;
      const styleVal = pStyle ? attrValue(pStyle, "val") : undefined;
      const level = headingLevelFromStyle(styleVal);
      const isListItem = Boolean(pPr && childElements(pPr, "numPr").length > 0);

      for (const blip of findDescendants(child, "blip")) {
        const embedId = attrValue(blip, "embed");
        const target = embedId ? rels.get(embedId) : undefined;
        if (target) {
          const dataUrl = await readEmbeddedImageDataUrl(map, resolveZipTarget("word", target));
          if (dataUrl) blocks.push({ kind: "image", dataUrl, alt: target.split("/").at(-1) ?? "image" });
        }
      }

      const runs = extractDocxRuns(child);
      if (runs.length > 0) {
        if (level > 0) blocks.push({ kind: "heading", level, runs });
        else blocks.push({ kind: "paragraph", runs, isListItem });
      }
    } else if (child.localName === "tbl") {
      const rows: string[][] = [];
      for (const tr of childElements(child, "tr")) {
        const cells = childElements(tr, "tc").map((tc) =>
          findDescendants(tc, "p")
            .map((p) => extractDocxRuns(p).map((run) => run.text).join(""))
            .filter(Boolean)
            .join("\n"),
        );
        if (cells.length > 0) rows.push(cells);
      }
      if (rows.length > 0) blocks.push({ kind: "table", rows });
    }
  }

  return { blocks };
}

function columnLettersToIndex(ref: string): number {
  const letters = ref.replace(/[^A-Za-z]/g, "").toUpperCase();
  let index = 0;
  for (let i = 0; i < letters.length; i += 1) {
    index = index * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, index - 1);
}

export async function parseXlsx(bytes: Uint8Array, maxRows = MAX_TABLE_ROWS): Promise<ParsedWorkbook> {
  const map = indexZip(readZipEntries(bytes));
  const sharedStrings: string[] = [];
  const ssEntry = map.get("xl/sharedStrings.xml");
  if (ssEntry) {
    const ssXml = parseXml(await ssEntry.readText());
    for (const si of findDescendants(ssXml, "si")) {
      sharedStrings.push(findDescendants(si, "t").map((t) => textContent(t)).join(""));
    }
  }

  const rels = await parseRelationships(map, "xl/_rels/workbook.xml.rels");
  const wbEntry = map.get("xl/workbook.xml");
  const sheetSpecs: { name: string; path: string }[] = [];

  if (wbEntry) {
    const wbXml = parseXml(await wbEntry.readText());
    for (const sheet of findDescendants(wbXml, "sheet")) {
      const name = attrValue(sheet, "name") ?? `Sheet ${sheetSpecs.length + 1}`;
      const relId = attrValue(sheet, "id");
      const target = relId ? rels.get(relId) : undefined;
      if (target) {
        sheetSpecs.push({ name, path: resolveZipTarget("xl", target) });
      }
    }
  }

  if (sheetSpecs.length === 0) {
    const fallback = [...map.keys()]
      .filter((key) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(key))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    for (let i = 0; i < fallback.length; i += 1) {
      sheetSpecs.push({ name: `Sheet ${i + 1}`, path: fallback[i] });
    }
  }

  const sheets: ParsedSheet[] = [];
  for (const spec of sheetSpecs) {
    const entry = map.get(spec.path);
    if (!entry) continue;
    const sheetXml = parseXml(await entry.readText());
    const xmlRows = findDescendants(sheetXml, "row");
    const parsedRows: string[][] = [];
    let maxCols = 0;

    for (let rIdx = 0; rIdx < Math.min(xmlRows.length, maxRows + 1); rIdx += 1) {
      const cells = childElements(xmlRows[rIdx], "c");
      const rowValues: string[] = [];
      for (const cell of cells) {
        const ref = attrValue(cell, "r") ?? "";
        const colIdx = ref ? columnLettersToIndex(ref) : rowValues.length;
        const type = attrValue(cell, "t");
        let value = "";
        if (type === "s") {
          const idx = Number.parseInt(textContent(childElements(cell, "v")[0] ?? cell), 10);
          value = Number.isFinite(idx) ? (sharedStrings[idx] ?? "") : "";
        } else if (type === "inlineStr") {
          value = findDescendants(cell, "t").map((t) => textContent(t)).join("");
        } else if (type === "b") {
          value = textContent(childElements(cell, "v")[0] ?? cell) === "1" ? "TRUE" : "FALSE";
        } else {
          const vNode = childElements(cell, "v")[0];
          value = vNode ? textContent(vNode) : "";
        }
        while (rowValues.length < colIdx) rowValues.push("");
        rowValues[colIdx] = value;
      }
      maxCols = Math.max(maxCols, rowValues.length);
      parsedRows.push(rowValues);
    }

    if (parsedRows.length === 0) {
      sheets.push({ name: spec.name, headers: [], rows: [], totalRows: 0, truncated: false });
      continue;
    }

    const headers = Array.from({ length: maxCols }, (_, idx) => parsedRows[0][idx] || `Col ${idx + 1}`);
    const rows = parsedRows.slice(1).map((r) => Array.from({ length: maxCols }, (_, idx) => r[idx] ?? ""));
    sheets.push({
      name: spec.name,
      headers,
      rows,
      totalRows: Math.max(0, xmlRows.length - 1),
      truncated: xmlRows.length - 1 > maxRows,
    });
  }

  return { sheets };
}

export async function parsePptx(bytes: Uint8Array): Promise<ParsedPresentation> {
  const map = indexZip(readZipEntries(bytes));
  const slidePaths: string[] = [];

  const presEntry = map.get("ppt/presentation.xml");
  if (presEntry) {
    const rels = await parseRelationships(map, "ppt/_rels/presentation.xml.rels");
    const presXml = parseXml(await presEntry.readText());
    for (const sldId of findDescendants(presXml, "sldId")) {
      const relId = attrValue(sldId, "id");
      const target = relId ? rels.get(relId) : undefined;
      if (target) slidePaths.push(resolveZipTarget("ppt", target));
    }
  }

  if (slidePaths.length === 0) {
    slidePaths.push(
      ...[...map.keys()]
        .filter((key) => /^ppt\/slides\/slide\d+\.xml$/i.test(key))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
    );
  }

  const slides: ParsedSlide[] = [];
  for (let i = 0; i < slidePaths.length; i += 1) {
    const slidePath = slidePaths[i];
    const entry = map.get(slidePath);
    if (!entry) continue;

    const slideXml = parseXml(await entry.readText());
    const slideFile = slidePath.split("/").at(-1) ?? "";
    const slideRels = await parseRelationships(map, `ppt/slides/_rels/${slideFile}.rels`);

    let title = "";
    const paragraphs: string[] = [];
    for (const sp of findDescendants(slideXml, "sp")) {
      const ph = firstDescendant(sp, "ph");
      const phType = ph ? attrValue(ph, "type") : undefined;
      const isTitle = phType === "title" || phType === "ctrTitle";
      const lines = findDescendants(sp, "p")
        .map((p) => findDescendants(p, "t").map((t) => textContent(t)).join("").trim())
        .filter(Boolean);
      if (isTitle && !title && lines.length > 0) {
        title = lines.join(" ");
      } else {
        paragraphs.push(...lines);
      }
    }

    const tables: string[][][] = [];
    for (const tbl of findDescendants(slideXml, "tbl")) {
      const rows = childElements(tbl, "tr").map((tr) =>
        childElements(tr, "tc").map((tc) =>
          findDescendants(tc, "t").map((t) => textContent(t)).join("").trim(),
        ),
      );
      if (rows.length > 0) tables.push(rows);
    }

    const images: string[] = [];
    for (const blip of findDescendants(slideXml, "blip")) {
      const embedId = attrValue(blip, "embed");
      const target = embedId ? slideRels.get(embedId) : undefined;
      if (target) {
        const dataUrl = await readEmbeddedImageDataUrl(map, resolveZipTarget("ppt/slides", target));
        if (dataUrl) images.push(dataUrl);
      }
    }

    let notes = "";
    for (const target of slideRels.values()) {
      if (target.includes("notesSlide")) {
        const notesEntry = map.get(resolveZipTarget("ppt/slides", target));
        if (notesEntry) {
          const notesXml = parseXml(await notesEntry.readText());
          notes = findDescendants(notesXml, "p")
            .map((p) => findDescendants(p, "t").map((t) => textContent(t)).join("").trim())
            .filter(Boolean)
            .join("\n");
        }
      }
    }

    slides.push({ index: i + 1, title, paragraphs, tables, images, notes });
  }

  return { slides };
}

async function parseOdf(bytes: Uint8Array, kind: "odt" | "ods" | "odp"): Promise<ParsedOfficeContent> {
  const map = indexZip(readZipEntries(bytes));
  const contentEntry = map.get("content.xml");
  if (!contentEntry) throw new Error("Missing content.xml in OpenDocument archive.");
  const xml = parseXml(await contentEntry.readText());

  if (kind === "ods") {
    const tables = findDescendants(xml, "table");
    const sheets: ParsedSheet[] = tables.map((tbl, idx) => {
      const name = attrValue(tbl, "name") ?? `Sheet ${idx + 1}`;
      const rawRows = childElements(tbl, "table-row").slice(0, MAX_TABLE_ROWS + 1).map((tr) =>
        childElements(tr, "table-cell").map((tc) => textContent(tc).trim()),
      ).filter((r) => r.some(Boolean));
      if (rawRows.length === 0) return { name, headers: [], rows: [], totalRows: 0, truncated: false };
      const maxCols = Math.max(...rawRows.map((r) => r.length));
      const headers = Array.from({ length: maxCols }, (_, i) => rawRows[0][i] || `Col ${i + 1}`);
      const rows = rawRows.slice(1).map((r) => Array.from({ length: maxCols }, (_, i) => r[i] ?? ""));
      return { name, headers, rows, totalRows: rows.length, truncated: false };
    });
    return { kind: "workbook", workbook: { sheets } };
  }

  if (kind === "odp") {
    const pages = findDescendants(xml, "page");
    const slides: ParsedSlide[] = pages.map((page, idx) => {
      const lines = findDescendants(page, "p").map((p) => textContent(p).trim()).filter(Boolean);
      return {
        index: idx + 1,
        title: lines[0] ?? "",
        paragraphs: lines.slice(1),
        tables: [],
        images: [],
        notes: "",
      };
    });
    return { kind: "presentation", presentation: { slides } };
  }

  const blocks: DocxBlock[] = [];
  const textRoot = firstDescendant(xml, "text") ?? xml;
  for (const child of childElements(textRoot)) {
    if (child.localName === "h") {
      const level = Math.min(6, Math.max(1, Number(attrValue(child, "outline-level") ?? "1")));
      const text = textContent(child).trim();
      if (text) blocks.push({ kind: "heading", level, runs: [{ text }] });
    } else if (child.localName === "p") {
      const text = textContent(child).trim();
      if (text) blocks.push({ kind: "paragraph", runs: [{ text }] });
    } else if (child.localName === "table") {
      const rows = childElements(child, "table-row").map((tr) =>
        childElements(tr, "table-cell").map((tc) => textContent(tc).trim()),
      );
      if (rows.length > 0) blocks.push({ kind: "table", rows });
    }
  }
  return { kind: "document", document: { blocks } };
}

export async function parseOfficeFile(bytes: Uint8Array, kind: OfficeDocumentKind): Promise<ParsedOfficeContent> {
  switch (kind) {
    case "docx":
      return { kind: "document", document: await parseDocx(bytes) };
    case "xlsx":
      return { kind: "workbook", workbook: await parseXlsx(bytes) };
    case "pptx":
      return { kind: "presentation", presentation: await parsePptx(bytes) };
    case "odt":
    case "ods":
    case "odp":
      return parseOdf(bytes, kind);
  }
}

// ---------------------------------------------------------------------------
// Hex / ASCII inspector for opaque binary files
// ---------------------------------------------------------------------------

export interface HexDumpRow {
  offset: string;
  hex: string;
  ascii: string;
}

export function formatHexDump(bytes: Uint8Array, maxBytes = 512): HexDumpRow[] {
  const length = Math.min(bytes.length, maxBytes);
  const rows: HexDumpRow[] = [];
  for (let offset = 0; offset < length; offset += 16) {
    const slice = bytes.subarray(offset, Math.min(offset + 16, length));
    const hexParts: string[] = [];
    let ascii = "";
    for (let i = 0; i < 16; i += 1) {
      if (i < slice.length) {
        const b = slice[i];
        hexParts.push(b.toString(16).padStart(2, "0"));
        ascii += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : ".";
      } else {
        hexParts.push("  ");
        ascii += " ";
      }
    }
    rows.push({
      offset: offset.toString(16).padStart(8, "0"),
      hex: `${hexParts.slice(0, 8).join(" ")}  ${hexParts.slice(8).join(" ")}`,
      ascii,
    });
  }
  return rows;
}
