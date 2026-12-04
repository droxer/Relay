// Shared filename → kind classification for every file preview surface
// (workspace file preview, artifact render mode, format icons). Lives in lib/ —
// not in components/CodeView.tsx — so the NodeNext test build can import it;
// .tsx components are out of reach there.

// Map a file extension to a highlight.js language id (display label doubles as
// the grammar hint via the aliases in lib/syntax). Exported so tests can
// verify every value here actually resolves through lib/syntax's registry —
// the two tables are maintained independently and nothing else catches drift
// if one changes without the other.
export const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  ts: "typescript",
  tsx: "tsx",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "jsx",
  mjs: "javascript",
  cjs: "javascript",
  py: "python",
  pyi: "python",
  pyw: "python",
  go: "go",
  rs: "rust",
  rb: "ruby",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  cs: "csharp",
  php: "php",
  swift: "swift",
  scala: "scala",
  dart: "dart",
  lua: "lua",
  r: "r",
  pl: "perl",
  ex: "elixir",
  exs: "elixir",
  groovy: "groovy",
  gradle: "groovy",
  m: "objectivec",
  mm: "objectivec",
  json: "json",
  jsonc: "json",
  jsonl: "json",
  ndjson: "json",
  ipynb: "json",
  yml: "yaml",
  yaml: "yaml",
  ini: "ini",
  toml: "ini",
  cfg: "ini",
  conf: "ini",
  properties: "properties",
  env: "properties",
  md: "markdown",
  markdown: "markdown",
  mdx: "markdown",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  fish: "bash",
  ps1: "powershell",
  bat: "dos",
  cmd: "dos",
  css: "css",
  scss: "scss",
  sass: "scss",
  less: "less",
  html: "html",
  htm: "html",
  vue: "xml",
  svelte: "xml",
  astro: "xml",
  svg: "xml",
  xml: "xml",
  xsd: "xml",
  xsl: "xml",
  plist: "xml",
  sql: "sql",
  graphql: "graphql",
  gql: "graphql",
  proto: "protobuf",
  tex: "latex",
  dockerfile: "dockerfile",
  makefile: "makefile",
  mk: "makefile",
  cmake: "cmake",
  nix: "nix",
  diff: "diff",
  patch: "diff",
  clj: "clojure",
  cljs: "clojure",
  cljc: "clojure",
  edn: "clojure",
  erl: "erlang",
  hrl: "erlang",
  f: "fortran",
  f90: "fortran",
  f95: "fortran",
  hs: "haskell",
  lhs: "haskell",
  jl: "julia",
  ml: "ocaml",
  mli: "ocaml",
  vim: "vim",
  wat: "wasm",
  wast: "wasm",
  awk: "awk",
};

const LANGUAGE_BY_BASENAME: Record<string, string> = {
  dockerfile: "dockerfile",
  makefile: "makefile",
  gnumakefile: "makefile",
  cmakelists: "cmake",
  "cmakelists.txt": "cmake",
  jenkinsfile: "groovy",
  ".env": "properties",
  ".env.local": "properties",
  ".env.development": "properties",
  ".env.production": "properties",
  ".env.test": "properties",
  ".editorconfig": "ini",
  ".npmrc": "ini",
  ".pypirc": "ini",
  "nginx.conf": "nginx",
  ".htaccess": "ini",
  ".vimrc": "vim",
};

const LANGUAGE_BY_MIME: Record<string, string> = {
  "application/javascript": "javascript",
  "application/x-javascript": "javascript",
  "text/javascript": "javascript",
  "application/typescript": "typescript",
  "text/typescript": "typescript",
  "text/x-python": "python",
  "application/x-python-code": "python",
  "application/json": "json",
  "application/ld+json": "json",
  "application/x-ndjson": "json",
  "application/yaml": "yaml",
  "application/x-yaml": "yaml",
  "text/yaml": "yaml",
  "application/toml": "ini",
  "application/xml": "xml",
  "text/xml": "xml",
  "text/html": "html",
  "text/css": "css",
  "application/sql": "sql",
  "application/graphql": "graphql",
  "application/x-sh": "bash",
  "text/x-shellscript": "bash",
  "application/x-httpd-php": "php",
  "text/x-c": "c",
  "text/x-c++": "cpp",
  "text/x-java-source": "java",
  "text/x-go": "go",
  "text/x-rust": "rust",
  "text/x-ruby": "ruby",
  "text/x-diff": "diff",
  "text/x-patch": "diff",
  "text/markdown": "markdown",
};

const SHEBANG_LANGUAGE: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bpython[0-9.]*\b/i, "python"],
  [/\b(?:ba|z|da|k|fi)?sh\b/i, "bash"],
  [/\b(?:node|bun|deno)\b/i, "javascript"],
  [/\b(?:tsx|ts-node)\b/i, "typescript"],
  [/\bruby\b/i, "ruby"],
  [/\bperl\b/i, "perl"],
  [/\bphp\b/i, "php"],
  [/\blua\b/i, "lua"],
  [/\b(?:pwsh|powershell)\b/i, "powershell"],
  [/\b(?:rscript)\b/i, "r"],
  [/\bawk\b/i, "awk"],
];

const PLAIN_TEXT_EXTENSIONS: Record<string, true> = { txt: true, log: true, out: true };

const MARKDOWN_EXTENSIONS: Record<string, true> = { md: true, markdown: true, mdx: true };
const HTML_EXTENSIONS: Record<string, true> = { html: true, htm: true };
const TABULAR_EXTENSIONS: Record<string, true> = { csv: true, tsv: true };
const JSON_EXTENSIONS: Record<string, true> = { json: true, jsonc: true, jsonl: true, ndjson: true };
const MERMAID_EXTENSIONS: Record<string, true> = { mmd: true, mermaid: true };
const DIFF_EXTENSIONS: Record<string, true> = { diff: true, patch: true };
const NOTEBOOK_EXTENSIONS: Record<string, true> = { ipynb: true };

// MIME types for images the preview can render inline. SVG is text on the
// wire and safe as an <img> — scripts never run in that context.
const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  jfif: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
};

const AUDIO_MIME_BY_EXTENSION: Record<string, string> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  flac: "audio/flac",
  aac: "audio/aac",
  m4a: "audio/mp4",
  opus: "audio/opus",
  weba: "audio/webm",
};

const VIDEO_MIME_BY_EXTENSION: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  ogv: "video/ogg",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
};

const FONT_FORMAT_BY_EXTENSION: Record<string, string> = {
  woff2: "woff2",
  woff: "woff",
  ttf: "truetype",
  otf: "opentype",
};

export type OfficeDocumentKind = "docx" | "xlsx" | "pptx" | "odt" | "ods" | "odp";

const OFFICE_KIND_BY_EXTENSION: Record<string, OfficeDocumentKind> = {
  docx: "docx",
  xlsx: "xlsx",
  pptx: "pptx",
  odt: "odt",
  ods: "ods",
  odp: "odp",
};

const OFFICE_KIND_BY_MIME: Record<string, OfficeDocumentKind> = {
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "application/vnd.oasis.opendocument.text": "odt",
  "application/vnd.oasis.opendocument.spreadsheet": "ods",
  "application/vnd.oasis.opendocument.presentation": "odp",
};

const ZIP_ARCHIVE_EXTENSIONS: ReadonlySet<string> = new Set([
  "zip",
  "jar",
  "war",
  "ear",
  "whl",
  "epub",
  "apk",
  "xpi",
  "crx",
  "vsix",
]);

const ZIP_ARCHIVE_MIMES: ReadonlySet<string> = new Set([
  "application/zip",
  "application/x-zip-compressed",
  "application/java-archive",
  "application/epub+zip",
]);

export function baseNameOf(name: string): string {
  return name.slice(name.lastIndexOf("/") + 1);
}

export function extensionOf(name: string): string {
  const base = baseNameOf(name);
  if (base.toLowerCase() === "dockerfile") return "dockerfile";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

/** Highlight.js language id for a file, or null when unknown. */
export function languageForFile(name: string): string | null {
  const base = baseNameOf(name).toLowerCase();
  const byBase = LANGUAGE_BY_BASENAME[base];
  if (byBase) return byBase;
  return LANGUAGE_BY_EXTENSION[extensionOf(name)] ?? null;
}

/** Resolve a highlight.js language id from filename, MIME type, or a leading shebang line. */
export function languageForFileContent(
  name: string,
  content?: string | null,
  contentType?: string,
): string | null {
  const byName = languageForFile(name);
  if (byName) return byName;

  const mime = (contentType ?? "").toLowerCase().split(";")[0].trim();
  if (mime && LANGUAGE_BY_MIME[mime]) return LANGUAGE_BY_MIME[mime];

  if (content && content.startsWith("#!")) {
    const firstLineEnd = content.indexOf("\n");
    const firstLine = firstLineEnd >= 0 ? content.slice(0, firstLineEnd) : content;
    for (const [pattern, lang] of SHEBANG_LANGUAGE) {
      if (pattern.test(firstLine)) return lang;
    }
  }
  return null;
}

/** Whether a file is explicitly plain text / log output (should not be auto-highlighted). */
export function isPlainTextFile(name: string): boolean {
  return PLAIN_TEXT_EXTENSIONS[extensionOf(name)] === true;
}

/** Whether a file renders to a Markdown preview. */
export function isMarkdownFile(name: string): boolean {
  return MARKDOWN_EXTENSIONS[extensionOf(name)] === true;
}

/** Whether a file renders to an HTML document preview. */
export function isHtmlFile(name: string): boolean {
  return HTML_EXTENSIONS[extensionOf(name)] === true;
}

/** Whether a file renders to a delimited table preview (CSV/TSV). */
export function isTabularFile(name: string): boolean {
  return TABULAR_EXTENSIONS[extensionOf(name)] === true;
}

/** Whether a file renders to a formatted JSON/JSONL preview. */
export function isJsonFile(name: string): boolean {
  return JSON_EXTENSIONS[extensionOf(name)] === true;
}

/** Whether a file is newline-delimited JSON (JSONL/NDJSON). */
export function isJsonLinesFile(name: string): boolean {
  const ext = extensionOf(name);
  return ext === "jsonl" || ext === "ndjson";
}

/** Whether a file renders to a Mermaid diagram preview. */
export function isMermaidFile(name: string): boolean {
  return MERMAID_EXTENSIONS[extensionOf(name)] === true;
}

/** Whether a file renders to a unified diff preview. */
export function isDiffFile(name: string): boolean {
  return DIFF_EXTENSIONS[extensionOf(name)] === true;
}

/** Whether a file renders to a Jupyter notebook preview. */
export function isNotebookFile(name: string): boolean {
  return NOTEBOOK_EXTENSIONS[extensionOf(name)] === true;
}

/** Whether a file has a rendered ("presentation") preview in addition to source. */
export function isRenderableFile(name: string): boolean {
  return (
    isMarkdownFile(name)
    || isHtmlFile(name)
    || extensionOf(name) === "svg"
    || isTabularFile(name)
    || isJsonFile(name)
    || isMermaidFile(name)
    || isDiffFile(name)
    || isNotebookFile(name)
  );
}

/** MIME type for an image file the preview can show inline, or null. */
export function imageMimeForFile(name: string): string | null {
  return IMAGE_MIME_BY_EXTENSION[extensionOf(name)] ?? null;
}

/** MIME type for an audio file the preview can play inline, or null. */
export function audioMimeForFile(name: string): string | null {
  return AUDIO_MIME_BY_EXTENSION[extensionOf(name)] ?? null;
}

/** MIME type for a video file the preview can play inline, or null. */
export function videoMimeForFile(name: string): string | null {
  return VIDEO_MIME_BY_EXTENSION[extensionOf(name)] ?? null;
}

/** CSS FontFace format string for a font file, or null. */
export function fontFormatForFile(name: string): string | null {
  return FONT_FORMAT_BY_EXTENSION[extensionOf(name)] ?? null;
}

/** Whether a file renders to an inline PDF document preview. */
export function isPdfFile(name: string): boolean {
  return extensionOf(name) === "pdf";
}

/** Office / OpenDocument kind when previewable client-side, or null. */
export function officeDocumentKind(name: string, contentType?: string): OfficeDocumentKind | null {
  const normalizedType = (contentType ?? "").toLowerCase().split(";")[0].trim();
  if (normalizedType && OFFICE_KIND_BY_MIME[normalizedType]) {
    return OFFICE_KIND_BY_MIME[normalizedType];
  }
  return OFFICE_KIND_BY_EXTENSION[extensionOf(name)] ?? null;
}

/** Whether a file is a ZIP-format archive whose entries can be inspected inline. */
export function isZipArchiveFile(name: string, contentType?: string): boolean {
  const normalizedType = (contentType ?? "").toLowerCase().split(";")[0].trim();
  if (normalizedType && ZIP_ARCHIVE_MIMES.has(normalizedType)) return true;
  return ZIP_ARCHIVE_EXTENSIONS.has(extensionOf(name));
}
