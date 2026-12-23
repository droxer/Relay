import { posix } from "node:path";
import { classes, files, parse, read, styles } from "./css-files.mjs";

const check = process.argv.includes("--check");
const groups = new Map();
const globalClasses = new Map();
const maxLines = 350;
const oversized = [];
const literals = [];
const definitions = new Map();
const references = new Map();
const tokens = new Set();
const prefixes = new Set();
for (const file of files.filter(file => /\.(?:tsx?|jsx?|html)$/.test(file) && !file.endsWith(".d.ts"))) {
  const source = read(file);
  for (const token of source.match(/[\w-]+/g) ?? []) tokens.add(token);
  for (const [, prefix] of source.matchAll(/([\w-]+)\$\{/g)) prefixes.add(prefix);
  // Scope common keys such as "title" to the Module used by this component.
  for (const [, binding, specifier] of source.matchAll(/import\s+(\w+)\s+from\s+["']([^"']+\.module\.css)["']/g)) {
    const module = specifier.startsWith("@/") ? specifier.slice(2) : posix.join(posix.dirname(file), specifier);
    const keys = references.get(module) ?? new Set();
    for (const [, object, field, key] of source.matchAll(/\b(\w+)(?:\.(\w+)|\[["']([\w-]+)["']\])/g)) {
      if (object === binding) keys.add(field ?? key);
    }
    references.set(module, keys);
  }
}

// Report literal design decisions for review. Keep layout geometry, media
// breakpoints, and token definitions out of the count.
function tokenCategory({ prop, value }) {
  const length = /(?:^|[\s,(])-?(?:\d*\.)?\d+(?:px|rem|em)\b/;
  if (/^(?:(?:row-|column-)?gap|(?:padding|margin)(?:-.*)?)$/.test(prop) && length.test(value)) return "spacing";
  if (/^border.*radius$/.test(prop) && length.test(value)) return "radius";
  if (/^(?:font(?:-size)?|letter-spacing|line-height)$/.test(prop) &&
      (length.test(value) || (prop === "line-height" && /^[\d.]+$/.test(value)))) return "type";
  if (/(?:#[a-f\d]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch)\(|\b(?:white|black)\b)/i.test(value) &&
      /(?:color|background|shadow|border|outline|fill|stroke)/.test(prop)) return "color";
}

let total = 0;
for (const file of styles) {
  const css = parse(file);
  const lines = css.source.input.css.trimEnd().split("\n").length;
  if (lines > maxLines) oversized.push({ file, lines });
  const module = file.endsWith(".module.css");
  if (!file.startsWith("styles/tokens/")) {
    css.walkDecls(decl => {
      const category = tokenCategory(decl);
      if (category) literals.push({ category, at: file + ":" + decl.source.start.line, declaration: decl.toString() });
    });
  }
  css.walkRules(rule => {
    total++;
    const at = file + ":" + rule.source.start.line;
    for (const name of classes(rule, module)) {
      if (module) {
        const names = definitions.get(file) ?? new Map();
        if (!names.has(name)) names.set(name, at);
        definitions.set(file, names);
      } else if (!globalClasses.has(name)) globalClasses.set(name, at);
    }
    const nodes = rule.nodes.filter(node => node.type !== "comment");
    if (nodes.length < 3 || nodes.some(node => node.type !== "decl")) return;
    // Preserve declaration order and !important. Different media queries
    // and layers can legitimately use the same block.
    const key = nodes.map(d => d.prop + ": " + d.value + (d.important ? " !important" : "")).join("; ");
    const entries = groups.get(key) ?? [];
    entries.push({ at, selector: rule.selector.replace(/\s+/g, " ") });
    groups.set(key, entries);
  });
}
const unused = [];
const indirect = [];
for (const [file, names] of definitions) {
  for (const [name, at] of names) {
    if (!references.get(file)?.has(name)) unused.push(at + " ." + name);
  }
}
const dynamic = [...prefixes];
for (const [name, at] of globalClasses) {
  if (tokens.has(name)) continue;
  const generated = at.startsWith("styles/syntax.css:") ||
    ["contains-task-list", "task-list-item", "katex-display"].includes(name) ||
    // A common prefix such as is- alone cannot account for every modifier.
    // Numeric suffixes include the generated notebook heading levels.
    dynamic.some(prefix => {
      if (!name.startsWith(prefix)) return false;
      const suffix = name.slice(prefix.length);
      return tokens.has(suffix) || /^\d+$/.test(suffix);
    });
  (generated ? indirect : unused).push(at + " ." + name);
}
const duplicates = [...groups].filter(([, entries]) => entries.length > 1)
  .sort((a, b) => b[1].length - a[1].length);
const extraCopies = duplicates.reduce((sum, [, entries]) => sum + entries.length - 1, 0);
console.log(styles.length, "stylesheets,", total, "rules,", duplicates.length, "repeated blocks,", extraCopies, "extra copies");
// Ratchet these counts down as matching rules are consolidated. The review
// report lists exact locations, including exceptions like one-pixel clips.
function budget(label, actual, limit) {
  if (check && actual > limit) {
    console.error(label + ": " + actual + " exceeds " + limit + ". Run npm run audit:css -w web for locations.");
    process.exitCode = 1;
  }
}
budget("Repeated CSS copies", extraCopies, 54);
for (const [category, limit] of Object.entries({ color: 0, type: 0, radius: 0, spacing: 0 })) {
  const matches = literals.filter(item => item.category === category);
  budget(category, matches.length, limit);
  console.log(category, "literals:", matches.length);
  if (!check) for (const { at, declaration } of matches) console.log(" ", at, declaration);
}
budget("Stylesheets over " + maxLines + " lines", oversized.length, 0);
console.log(oversized.length, "stylesheets over", maxLines, "lines");
for (const { file, lines } of oversized) {
  if (!check) console.log(" ", file, lines);
  else if (process.env.GITHUB_ACTIONS) console.log("::warning file=web/src/" + file + "::Review stylesheet size (" + lines + " lines)");
}
console.log(unused.length, "potentially unused classes,", indirect.length, "generated or vendor classes");
if (!check) {
  for (const item of unused) console.log(" ", item);
  console.log("Generated or vendor names for manual review");
  for (const item of indirect) console.log(" ", item);
  for (const [block, entries] of duplicates) {
    console.log("\n" + entries.length + "× " + block);
    for (const entry of entries) console.log(" ", entry.at, entry.selector);
  }
}
