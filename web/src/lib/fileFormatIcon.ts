// Pure filename / MIME → official file-format icon id resolver.
// Kept in lib/ so NodeNext unit tests can verify every format mapping
// without importing React or TSX.

import { baseNameOf, extensionOf, languageForFile } from "./fileKinds.ts";

export type FileFormatIconId =
  | "pdf"
  | "word"
  | "excel"
  | "powerpoint"
  | "csv"
  | "markdown"
  | "typescript"
  | "javascript"
  | "react"
  | "python"
  | "html"
  | "css"
  | "sass"
  | "json"
  | "yaml"
  | "xml"
  | "go"
  | "rust"
  | "java"
  | "kotlin"
  | "swift"
  | "ruby"
  | "php"
  | "c"
  | "cpp"
  | "csharp"
  | "shell"
  | "sql"
  | "docker"
  | "git"
  | "graphql"
  | "vue"
  | "svelte"
  | "astro"
  | "jupyter"
  | "mermaid"
  | "svg"
  | "image"
  | "audio"
  | "video"
  | "archive"
  | "font"
  | "config"
  | "diff"
  | "text"
  | "code"
  | "generic";

const ICON_BY_BASENAME: Record<string, FileFormatIconId> = {
  dockerfile: "docker",
  "docker-compose.yml": "docker",
  "docker-compose.yaml": "docker",
  "compose.yml": "docker",
  "compose.yaml": "docker",
  ".dockerignore": "docker",
  ".gitignore": "git",
  ".gitattributes": "git",
  ".gitmodules": "git",
  ".gitkeep": "git",
  makefile: "config",
  gnumakefile: "config",
  "cmakelists.txt": "config",
  ".editorconfig": "config",
  ".env": "config",
  ".env.local": "config",
  ".env.development": "config",
  ".env.production": "config",
  ".env.test": "config",
  ".env.example": "config",
  ".npmrc": "config",
  ".nvmrc": "config",
  ".eslintrc": "json",
  ".prettierrc": "json",
  "tsconfig.json": "typescript",
  "jsconfig.json": "javascript",
  "package.json": "json",
  "package-lock.json": "json",
  "pyproject.toml": "python",
  "requirements.txt": "python",
  "pipfile": "python",
  "cargo.toml": "rust",
  "cargo.lock": "rust",
  "go.mod": "go",
  "go.sum": "go",
  "gemfile": "ruby",
  "podfile": "ruby",
  license: "text",
  readme: "markdown",
  changelog: "markdown",
};

const ICON_BY_EXTENSION: Record<string, FileFormatIconId> = {
  // Documents & Office
  pdf: "pdf",
  doc: "word",
  docx: "word",
  rtf: "word",
  odt: "word",
  pages: "word",
  xls: "excel",
  xlsx: "excel",
  xlsm: "excel",
  xlsb: "excel",
  ods: "excel",
  numbers: "excel",
  ppt: "powerpoint",
  pptx: "powerpoint",
  odp: "powerpoint",
  key: "powerpoint",
  csv: "csv",
  tsv: "csv",
  md: "markdown",
  markdown: "markdown",
  mdx: "markdown",
  txt: "text",
  log: "text",
  out: "text",
  rst: "text",
  adoc: "text",
  tex: "text",
  bib: "text",

  // Web & JS/TS ecosystem
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  "d.ts": "typescript",
  tsx: "react",
  jsx: "react",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  html: "html",
  htm: "html",
  css: "css",
  scss: "sass",
  sass: "sass",
  less: "css",
  vue: "vue",
  svelte: "svelte",
  astro: "astro",
  json: "json",
  jsonc: "json",
  jsonl: "json",
  ndjson: "json",
  yml: "yaml",
  yaml: "yaml",
  xml: "xml",
  xsd: "xml",
  xsl: "xml",
  plist: "xml",
  graphql: "graphql",
  gql: "graphql",

  // Systems & Backend Languages
  py: "python",
  pyi: "python",
  pyw: "python",
  ipynb: "jupyter",
  go: "go",
  rs: "rust",
  java: "java",
  class: "java",
  kt: "kotlin",
  kts: "kotlin",
  swift: "swift",
  rb: "ruby",
  erb: "ruby",
  gemspec: "ruby",
  php: "php",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  cs: "csharp",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  fish: "shell",
  ps1: "shell",
  bat: "shell",
  cmd: "shell",
  sql: "sql",
  sqlite: "sql",
  sqlite3: "sql",
  db: "sql",
  dockerfile: "docker",
  diff: "diff",
  patch: "diff",
  mmd: "mermaid",
  mermaid: "mermaid",

  // Config
  toml: "config",
  ini: "config",
  cfg: "config",
  conf: "config",
  env: "config",
  properties: "config",
  mk: "config",
  cmake: "config",
  nix: "config",
  lock: "config",

  // Images & Vector
  svg: "svg",
  png: "image",
  jpg: "image",
  jpeg: "image",
  jfif: "image",
  gif: "image",
  webp: "image",
  avif: "image",
  bmp: "image",
  ico: "image",
  tif: "image",
  tiff: "image",
  heic: "image",
  heif: "image",
  psd: "image",

  // Audio
  mp3: "audio",
  wav: "audio",
  ogg: "audio",
  oga: "audio",
  flac: "audio",
  aac: "audio",
  m4a: "audio",
  opus: "audio",
  weba: "audio",

  // Video
  mp4: "video",
  m4v: "video",
  webm: "video",
  ogv: "video",
  mov: "video",
  mkv: "video",
  avi: "video",

  // Archives
  zip: "archive",
  tar: "archive",
  gz: "archive",
  tgz: "archive",
  bz2: "archive",
  xz: "archive",
  "7z": "archive",
  rar: "archive",
  zst: "archive",
  jar: "archive",
  war: "archive",
  whl: "archive",
  epub: "archive",
  apk: "archive",
  vsix: "archive",

  // Fonts
  woff: "font",
  woff2: "font",
  ttf: "font",
  otf: "font",
  eot: "font",
};

const ICON_BY_MIME: Record<string, FileFormatIconId> = {
  "application/pdf": "pdf",
  "application/msword": "word",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "word",
  "application/vnd.oasis.opendocument.text": "word",
  "application/vnd.ms-excel": "excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "excel",
  "application/vnd.oasis.opendocument.spreadsheet": "excel",
  "application/vnd.ms-powerpoint": "powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "powerpoint",
  "application/vnd.oasis.opendocument.presentation": "powerpoint",
  "text/csv": "csv",
  "text/tab-separated-values": "csv",
  "text/markdown": "markdown",
  "text/html": "html",
  "text/css": "css",
  "application/json": "json",
  "application/x-ndjson": "json",
  "application/yaml": "yaml",
  "application/x-yaml": "yaml",
  "text/yaml": "yaml",
  "application/xml": "xml",
  "text/xml": "xml",
  "image/svg+xml": "svg",
  "application/zip": "archive",
  "application/x-zip-compressed": "archive",
  "application/gzip": "archive",
  "application/x-tar": "archive",
  "text/x-diff": "diff",
  "text/x-patch": "diff",
};

/** Resolve a file's official format icon identifier from its filename and optional MIME type. */
export function resolveFileFormatIcon(name: string, contentType?: string): FileFormatIconId {
  const base = baseNameOf(name).toLowerCase();
  if (base && ICON_BY_BASENAME[base]) {
    return ICON_BY_BASENAME[base];
  }
  if (base.startsWith("dockerfile.")) return "docker";
  if (base.startsWith(".env.")) return "config";

  const ext = extensionOf(name);
  if (ext && ICON_BY_EXTENSION[ext]) {
    return ICON_BY_EXTENSION[ext];
  }

  const mime = (contentType ?? "").toLowerCase().split(";")[0].trim();
  if (mime) {
    if (ICON_BY_MIME[mime]) return ICON_BY_MIME[mime];
    if (mime.startsWith("image/")) return "image";
    if (mime.startsWith("audio/")) return "audio";
    if (mime.startsWith("video/")) return "video";
    if (mime.startsWith("font/")) return "font";
    if (mime === "text/plain") return "text";
  }

  if (languageForFile(name)) return "code";
  return "generic";
}
