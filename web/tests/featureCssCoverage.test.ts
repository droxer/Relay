import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { test } from "node:test";
import postcss from "postcss";
import ts from "typescript";

const src = resolve("web/src");
const features = resolve(src, "styles/features");
const routes = [
  "home/HomePage", "ThreadsView", "ProjectWorkspacePage", "AdminPage",
  "ChannelsPage", "BacklogPage", "TasksWorkspace", "RoutinesPage", "IssuesPage",
  "AgentsPage", "TeamsPage", "WorkflowsPage", "ComputerPage", "SkillsPage",
  "connections/ConnectionsPage", "SettingsPage",
];

// A selector shared between features cannot identify a unique dependency.
const owners = new Map<string, string | null>();
function indexStyles(file: string, owner: string | null) {
  const css = postcss.parse(readFileSync(file, "utf8"), { from: file });
  css.walkAtRules("import", rule => {
    const path = rule.params.match(/^["'](\.[^"']+)["']/)?.[1];
    if (path && !rule.params.includes("relay-overrides"))
      indexStyles(resolve(dirname(file), path), owner);
  });
  // Ignore compound modifiers like .is-disabled without their base class.
  css.walkRules(rule => {
    for (const [, name] of rule.selector.matchAll(/(?:^|[\s,>+~])\.([a-zA-Z_][\w-]*)/g)) {
      owners.set(name, owners.has(name) && owners.get(name) !== owner ? null : owner);
    }
  });
}
indexStyles(resolve(src, "styles/app.css"), null);
indexStyles(resolve(src, "styles.css"), null);
indexStyles(resolve(src, "styles/dashboard.css"), null);
for (const file of readdirSync(features)) {
  if (file.endsWith(".css"))
    indexStyles(resolve(features, file), file);
}

interface ModuleInfo {
  imports: string[];
  lazy: string[];
  classes: Set<string>;
}

const cache = new Map<string, ModuleInfo>();
function inspect(file: string): ModuleInfo {
  const cached = cache.get(file);
  if (cached)
    return cached;
  const info: ModuleInfo = { imports: [], lazy: [], classes: new Set() };
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
  function add(path: string, target: string[]) {
    if (!path.startsWith(".") && !path.startsWith("@/"))
      return;
    const base = path.startsWith("@/") ? resolve(src, path.slice(2)) : resolve(dirname(file), path);
    if (base.endsWith(".css")) {
      target.push(base);
      return;
    }
    const stem = base.replace(/\.js$/, "");
    const dependency = [".tsx", ".ts", "/index.tsx", "/index.ts", ""].map(ext => stem + ext)
      .find(candidate => /\.tsx?$/.test(candidate) && existsSync(candidate));
    if (dependency)
      target.push(dependency);
  }
  function visit(node: ts.Node) {
    if (((ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly)
      || (ts.isExportDeclaration(node) && !node.isTypeOnly))
      && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      add(node.moduleSpecifier.text, info.imports);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length && ts.isStringLiteral(node.arguments[0])) {
      add(node.arguments[0].text, info.lazy);
    }
    if (ts.isJsxAttribute(node) && node.name.getText(source) === "className" && node.initializer) {
      for (const [, name] of node.initializer.getText(source).matchAll(/(?:^|["'`\s])([\w-]+)(?=["'`\s]|\$\{|$)/g)) {
        if (owners.get(name))
          info.classes.add(name);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  cache.set(file, info);
  return info;
}

// A lazy child inherits its parent's styles, but cannot supply them to siblings.
function audit(entry: string, inherited: Set<string>, missing: Set<string>, ancestors = new Set<string>()) {
  if (ancestors.has(entry))
    return;
  const loaded = new Set(inherited);
  const modules = new Set([entry]);
  const lazy = new Set<string>();
  for (const file of modules) {
    const info = inspect(file);
    for (const path of info.imports) {
      if (path.endsWith(".css"))
        loaded.add(relative(features, path));
      else
        modules.add(path);
    }
    for (const path of info.lazy)
      lazy.add(path);
  }
  for (const file of modules) {
    for (const name of inspect(file).classes) {
      const css = owners.get(name);
      if (css && !loaded.has(css))
        missing.add(`${relative(src, file)} needs ${css} (.${name})`);
    }
  }
  for (const child of lazy)
    audit(child, loaded, missing, new Set([...ancestors, entry]));
}

for (const route of routes) {
  test(`${route} loads its feature CSS on cold entry`, () => {
    const missing = new Set<string>();
    audit(resolve(src, "components", route + ".tsx"), new Set(), missing);
    assert.equal(missing.size, 0, [...missing].join("\n"));
  });
}
