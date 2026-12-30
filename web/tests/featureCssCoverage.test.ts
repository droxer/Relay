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
  // A scoped override belongs to the ancestor that activates it. The
  // descendants below get their base appearance from shared text utilities.
  css.walkRules(rule => {
    for (const [, name] of rule.selector.matchAll(/(?:^|[\s,>+~])\.([a-zA-Z_][\w-]*)/g)) {
      if ((name === "page-header-kicker" && (rule.selector.startsWith(".project-workspace-page ") || rule.selector.startsWith("#task-record-panel "))) ||
          (name === "tag-badge-text" && rule.selector.startsWith(".tag-manager-name ")) ||
          (name === "list-group-name" && rule.selector.startsWith(".issues-band ")) ||
          (name === "msg-speaker-slot" && rule.selector.startsWith(".direct-delegation"))) continue;
      owners.set(name, owners.has(name) && owners.get(name) !== owner ? null : owner);
    }
  });
}
indexStyles(resolve(src, "styles/app.css"), null);
indexStyles(resolve(src, "styles.css"), null);
indexStyles(resolve(src, "styles/dashboard.css"), null);
indexStyles(resolve(src, "styles/admin.css"), "../admin.css");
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

// JSX children written in ThreadsView render inside the lazy ConversationPanel.
// Only credit that panel's direct imports to the controls it actually wraps.
const conversationControls = new Set([
  "ThreadsView", "ThreadHeader", "ThreadMeta", "TaskActionBar", "TaskStatusTimeline",
  "TeamHandoffCue", "TransferHeading", "AwaitingInputPrompt", "composer/DecisionBar",
  "composer/PermissionPrompts",
].map(name => resolve(src, "components", name + ".tsx")));
const conversation = resolve(src, "components/ConversationPanel.tsx");
const discussions = resolve(src, "components/ProjectDiscussionsPanel.tsx");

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
      if (!css || loaded.has(css)) continue;
      const sheet = resolve(features, css);
      if (conversationControls.has(file) && modules.has(resolve(src, "components/ThreadsView.tsx"))
          && lazy.has(conversation) && inspect(conversation).imports.includes(sheet)) continue;
      // The tab's padding and row selection appear only inside Discussions.
      if (name === "project-discussions-panel" && lazy.has(discussions)
          && inspect(discussions).imports.includes(sheet)) continue;
      if (name === "discussion-row-selection" && inspect(discussions).imports.includes(file)
          && inspect(discussions).imports.includes(sheet)) continue;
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
