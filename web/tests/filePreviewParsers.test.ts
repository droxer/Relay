import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  formatHexDump,
  parseDelimitedTable,
  parseDocx,
  parseJsonPreview,
  parseNotebook,
  parsePptx,
  parseXlsx,
} from "../src/lib/filePreviewParsers.js";
import { readZipEntries } from "../src/lib/zipReader.js";

/** Build a valid uncompressed (method 0) ZIP archive in memory for testing. */
function buildStoredZip(files: Record<string, string | Uint8Array>): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;
  let count = 0;

  for (const [name, content] of Object.entries(files)) {
    const nameBytes = encoder.encode(name);
    const data = typeof content === "string" ? encoder.encode(content) : content;

    const local = new Uint8Array(30 + nameBytes.length + data.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, 0, true); // stored
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(data, 30 + nameBytes.length);
    localParts.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += local.length;
    count += 1;
  }

  const cdSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, count, true);
  ev.setUint16(10, count, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const total = offset + cdSize + eocd.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of [...localParts, ...centralParts, eocd]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

describe("parseDelimitedTable", () => {
  it("parses RFC 4180 CSV with quoted fields, escaped quotes, and embedded newlines", () => {
    const csv = 'Name,Note,Count\r\n"Alice, A.","Says ""hello""\nline2",42\r\nBob,Plain,7\r\n';
    const table = parseDelimitedTable(csv, ",");
    assert.deepEqual(table.headers, ["Name", "Note", "Count"]);
    assert.deepEqual(table.rows, [
      ["Alice, A.", 'Says "hello"\nline2', "42"],
      ["Bob", "Plain", "7"],
    ]);
    assert.equal(table.totalRows, 2);
    assert.equal(table.truncated, false);
  });

  it("parses TSV with tab delimiters", () => {
    const tsv = "k\tv\na\t1\nb\t2";
    const table = parseDelimitedTable(tsv, "\t");
    assert.deepEqual(table.headers, ["k", "v"]);
    assert.deepEqual(table.rows, [["a", "1"], ["b", "2"]]);
  });
});

describe("parseJsonPreview", () => {
  it("parses standard JSON and JSONL", () => {
    const obj = parseJsonPreview('{"a": 1, "b": [true]}', false);
    assert.equal(obj.ok, true);
    if (obj.ok) assert.deepEqual(obj.value, { a: 1, b: [true] });

    const lines = parseJsonPreview('{"id":1}\n{"id":2}\n', true);
    assert.equal(lines.ok, true);
    if (lines.ok) {
      assert.equal(lines.lineCount, 2);
      assert.deepEqual(lines.value, [{ id: 1 }, { id: 2 }]);
    }
  });
});

describe("parseNotebook", () => {
  it("extracts language, markdown/code cells, and outputs", () => {
    const raw = JSON.stringify({
      metadata: { kernelspec: { language: "python" } },
      cells: [
        { cell_type: "markdown", source: ["# Title"] },
        {
          cell_type: "code",
          execution_count: 1,
          source: ["print(42)"],
          outputs: [{ output_type: "stream", text: ["42\n"] }],
        },
      ],
    });
    const nb = parseNotebook(raw);
    assert.ok(nb);
    assert.equal(nb.language, "python");
    assert.equal(nb.cells.length, 2);
    assert.equal(nb.cells[1].outputs[0].text, "42\n");
  });
});

describe("ZIP and Office parsers", () => {
  it("reads ZIP archive entries and contents", async () => {
    const zip = buildStoredZip({
      "docs/readme.md": "# Hello",
      "data.json": '{"ok":true}',
    });
    const entries = readZipEntries(zip);
    assert.deepEqual(entries.map((e) => e.path), ["docs/readme.md", "data.json"]);
    assert.equal(await entries[0].readText(), "# Hello");
  });

  it("parses DOCX headings, paragraphs, and tables", async () => {
    const docx = buildStoredZip({
      "word/document.xml": `<?xml version="1.0"?>
        <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
          <w:body>
            <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Quarterly Plan</w:t></w:r></w:p>
            <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Summary</w:t></w:r></w:p>
            <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Metric</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>100%</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
          </w:body>
        </w:document>`,
    });
    const parsed = await parseDocx(docx);
    assert.equal(parsed.blocks.length, 3);
    assert.equal(parsed.blocks[0].kind, "heading");
    assert.equal(parsed.blocks[1].kind, "paragraph");
    assert.equal(parsed.blocks[2].kind, "table");
  });

  it("parses XLSX sheets and shared strings", async () => {
    const xlsx = buildStoredZip({
      "xl/workbook.xml": `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sales" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
      "xl/sharedStrings.xml": `<sst><si><t>Product</t></si><si><t>Revenue</t></si><si><t>Relay</t></si></sst>`,
      "xl/worksheets/sheet1.xml": `<worksheet><sheetData>
        <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
        <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>999</v></c></row>
      </sheetData></worksheet>`,
    });
    const wb = await parseXlsx(xlsx);
    assert.equal(wb.sheets.length, 1);
    assert.equal(wb.sheets[0].name, "Sales");
    assert.deepEqual(wb.sheets[0].headers, ["Product", "Revenue"]);
    assert.deepEqual(wb.sheets[0].rows, [["Relay", "999"]]);
  });

  it("parses PPTX slides and titles", async () => {
    const pptx = buildStoredZip({
      "ppt/presentation.xml": `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`,
      "ppt/_rels/presentation.xml.rels": `<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>`,
      "ppt/slides/slide1.xml": `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>
        <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Launch Deck</a:t></a:r></a:p></p:txBody></p:sp>
        <p:sp><p:nvSpPr><p:nvPr/></p:nvSpPr><p:txBody><a:p><a:r><a:t>Key milestone</a:t></a:r></a:p></p:txBody></p:sp>
      </p:spTree></p:cSld></p:sld>`,
    });
    const deck = await parsePptx(pptx);
    assert.equal(deck.slides.length, 1);
    assert.equal(deck.slides[0].title, "Launch Deck");
    assert.deepEqual(deck.slides[0].paragraphs, ["Key milestone"]);
  });
});

describe("formatHexDump", () => {
  it("formats offsets, hex bytes, and printable ASCII", () => {
    const rows = formatHexDump(new Uint8Array([0x48, 0x69, 0x00, 0x21]));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].offset, "00000000");
    assert.match(rows[0].hex, /^48 69 00 21/);
    assert.match(rows[0].ascii, /^Hi\.!/);
  });
});
