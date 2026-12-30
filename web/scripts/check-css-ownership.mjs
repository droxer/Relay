import { posix } from "node:path";
import { files, parse, read, styles } from "./css-files.mjs";

// Tab entry points are the lazy boundaries. The board and automation pages
// also render on their own, so they own their Project variants.
const owners = new Map(Object.entries({
  "agent-delegation-settings": "AgentDelegationSettings",
  "thread-task-status": ["ThreadMeta", "TaskStatusTimeline", "TaskActionBar"],
  "run-receipt": "MessageBlock",
  "chat-workbench": "MessageBlock",
  "message-actions": ["MessageBlock", "MessageTurnActions"],
  "transcript-empty": "TranscriptEmpty",
  "queued-run": "QueuedRunCard",
  "recovery": "ExecutionRecoveryPanel",
  "direct-delegation": "DirectDelegationCard",
  "workflow": ["WorkflowsPage", "workflow/TeamWorkflowLibrary", "workflow/TeamWorkflowPreview",
    "workflow/ProjectWorkflows", "workflow/WorkflowProgress", "composer/WorkflowSlip", "task-record/TaskWorkflowTimeline"],
  "section-rail": ["SectionShell", "SectionNav"],
  "roster-layout": ["AgentsPage", "TeamsPage", "WorkflowsPage"],
  "collab-style": ["workflow/TeamWorkflowLibrary", "workflow/TeamWorkflowPreview", "workflow/ProjectWorkflows"],
  "awaiting-input": ["ExecutionRecoveryPanel", "composer/WorkflowSlip", "ConversationPanel", "task-record/TaskWorkflowTimeline"],
  "composer-slip": ["ConversationPanel", "ExecutionRecoveryPanel", "composer/WorkflowSlip", "composer/Composer", "task-record/TaskWorkflowTimeline"],
  "onboarding-wizard": "onboarding/OnboardingPanel",
  "profile-image-picker": "ProfileImagePicker",
  "preset-avatars": "PresetAvatarGrid",
  "landing-sections": "landing/LandingScreen",
  "task-tags": "TaskTags",
  "manager-proposal": "ManagerProposalCard",
  "bot-task-progress": "BotTaskProgress",
  "project-manager": "ProjectManagerLine",
  "workspace-dossier": ["AgentDetailPage", "AgentProfileEditor", "AgentSkillsPanel", "TeamWorkspacePage",
    "MessageBlock", "ProjectWorkspacePage", "workspace/WorkspacePrimitives"],
  "project-page": ["ProjectWorkspacePage", "ProjectDrawer"],
  "project-board": "BacklogPage",
  "project-automations": "RoutinesPage",
  "project-members": "ProjectMembersPanel",
  "project-files": "ProjectWorkspaceFiles",
  "project-discussions": "ProjectDiscussionsPanel",
  "project-settings": "ProjectSettingsPanel",
}).map(([name, components]) => [
  "styles/features/" + name + ".css",
  [components].flat().map(component => "components/" + component + ".tsx"),
]));
owners.set("styles/features/agent-stream.css", ["components/MessageBlock.tsx", "app/dev/design-system/specimen.tsx"]);
owners.set("styles/next-steps.css", ["components/NextSteps.tsx"]);

// Independent routes must each work on a cold load. Seeing one import in
// the graph does not establish that every entry point loads its styles.
const missing = new Map([...owners].map(([file, components]) => [file, new Set(components)]));

function check(condition, file, message) {
  if (condition) return;
  console.error(file + ": " + message);
  process.exitCode = 1;
}
const children = new Map();
const features = new Set(styles.filter(file => file.startsWith("styles/features/")));
for (const file of styles) {
  const imports = [];
  parse(file).walkAtRules("import", rule => {
    const name = rule.params.match(/^(?:url\()?["'](\.[^"']+)["']/)?.[1];
    if (!name) return;
    const target = posix.join(posix.dirname(file), name);
    check(styles.includes(target), file, "Missing stylesheet " + target);
    check(!features.has(target), file, "Load " + target + " from its component");
    check(!target.endsWith(".module.css"), file, "Import CSS Modules from their components");
    imports.push(target);
  });
  children.set(file, imports);
}

function descendants(file, seen = new Set(), path = []) {
  check(!path.includes(file), file, "Circular CSS import: " + [...path, file].join(" -> "));
  if (seen.has(file)) return seen;
  seen.add(file);
  for (const child of children.get(file) ?? []) descendants(child, seen, [...path, file]);
  return seen;
}

const privateSheets = new Set();
for (const feature of features) {
  for (const file of descendants(feature)) privateSheets.add(file);
}
const sharedSheets = new Set();
for (const entry of ["styles.css", "styles/app.css"]) {
  for (const file of descendants(entry)) {
    check(!sharedSheets.has(file), entry, "Both shared entries load " + file);
    sharedSheets.add(file);
    check(!privateSheets.has(file), entry, "Feature stylesheet loaded eagerly: " + file);
  }
}

const loaded = new Set();
for (const file of files.filter(name => /\.[jt]sx?$/.test(name))) {
  for (const [, name] of read(file).matchAll(/^\s*import\s+(?:[^;"']+?\s+from\s+)?["']([^"']+\.css)["']/gm)) {
    const target = name.startsWith("@/") ? name.slice(2) : posix.join(posix.dirname(file), name);
    if (target.startsWith("styles/") || target === "styles.css" || target.startsWith("components/")) {
      check(styles.includes(target), file, "Missing stylesheet " + target);
    }
    if (target.endsWith(".module.css")) {
      check(posix.dirname(target) === posix.dirname(file), file, "Keep CSS Modules beside their consumers: " + target);
    }
    const allowed = owners.get(target);
    if (allowed) {
      check(allowed.includes(file), file, target + " belongs to " + allowed.join(", "));
      missing.get(target).delete(file);
    }
    if (!features.has(target)) check(!privateSheets.has(target), file, "Use the feature entry point for " + target);
    descendants(target, loaded);
  }
}
for (const entry of styles) check(loaded.has(entry), entry, "No component imports this stylesheet");
for (const [sheet, components] of missing) {
  for (const component of components) check(false, component, "Missing direct import of " + sheet);
}
