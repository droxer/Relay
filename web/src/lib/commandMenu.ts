import { CHANNELS_ENABLED } from "./features.ts";
import { settingsSections } from "./settingsSections.ts";
import type { AppRoute, SettingsSection } from "./viewTypes.js";

/* Command-menu model — the command list and its ranking are pure so the
   palette component stays a thin renderer and the whole catalogue is
   testable without a DOM. */

export type CommandGroup = "navigate" | "create" | "view";

export type CommandId =
  | `go:${AppRoute}`
  | `settings:${SettingsSection}`
  | "new-thread"
  | "new-task"
  | "toggle-sidebar"
  | "toggle-theme"
  | "shortcuts-help"
  | "get-started";

export type CommandItem = {
  id: CommandId;
  group: CommandGroup;
  label: string;
  /** Chord hint rendered on the right, e.g. "G B" or "⌘K". Already formatted. */
  hint?: string;
  /** Extra match terms (English aliases for localized labels). */
  keywords: string[];
  /** Direct links offered only while searching. */
  searchItems?: CommandItem[];
};

const NAV_COMMANDS: readonly { route: AppRoute; labelKey: string; hint: string; keywords: string[] }[] = [
  { route: "home", labelKey: "nav.home", hint: "G O", keywords: ["home", "dashboard", "inbox", "up next", "needs me"] },
  { route: "main", labelKey: "nav.threads", hint: "G T", keywords: ["threads", "chat"] },
  { route: "projects", labelKey: "project.projects", hint: "G P", keywords: ["projects", "project details"] },
  { route: "backlog", labelKey: "nav.backlog", hint: "G B", keywords: ["backlog", "tasks", "board", "projects"] },
  { route: "routine", labelKey: "nav.routine", hint: "G R", keywords: ["routines", "schedule"] },
  { route: "agents", labelKey: "nav.agents", hint: "G A", keywords: ["agents", "workforce"] },
  { route: "workflows", labelKey: "nav.workflows", hint: "G W", keywords: ["workflows", "workflow", "workforce"] },
  { route: "skills", labelKey: "nav.skills", hint: "G K", keywords: ["skills", "library", "workforce"] },
  { route: "computers", labelKey: "nav.computers", hint: "G C", keywords: ["computers", "computer", "machines", "infra", "daemon"] },
  { route: "connections", labelKey: "connections.title", hint: "G N", keywords: ["connections", "integrations", "github", "gmail", "resources"] },
  { route: "channels", labelKey: "nav.channels", hint: "G H", keywords: ["channels", "integrations", "resources", "feishu", "飞书", "飛書", "telegram"] },
  { route: "settings", labelKey: "nav.settings", hint: "G S", keywords: ["settings", "preferences"] },
  { route: "admin", labelKey: "nav.admin", hint: "G D", keywords: ["admin", "dashboard"] },
];

export function buildCommands({
  isAdmin,
  isPhone = false,
  t,
}: {
  isAdmin: boolean;
  isPhone?: boolean;
  t: (key: string, options?: Record<string, unknown>) => string;
}): CommandItem[] {
  const navigate = NAV_COMMANDS
    .filter(({ route }) => route !== "admin" || isAdmin)
    .filter(({ route }) => route !== "channels" || (isAdmin && CHANNELS_ENABLED))
    .map(({ route, labelKey, hint, keywords }): CommandItem => ({
      id: `go:${route}`,
      group: "navigate",
      label: t(labelKey),
      hint,
      keywords: [...keywords, t(labelKey).toLowerCase()],
      searchItems: route === "settings" ? settingsSections.map(({ id, labelKey, keywords }) => ({
        id: `settings:${id}` as const,
        group: "navigate" as const,
        label: t(labelKey),
        keywords: id === "appearance" ? [...keywords, t("pref.theme.group")]
          : id === "account" ? [...keywords, t("account.profile"), t("account.change_password")]
          : [...keywords],
      })) : undefined,
    }));
  return [
    ...navigate,
    {
      id: "new-thread",
      group: "create",
      label: t("thread.new_thread"),
      hint: "N",
      keywords: ["new", "thread", "compose", "conversation"],
    },
    {
      id: "new-task",
      group: "create",
      label: t("backlog.new_task"),
      hint: "C",
      keywords: ["new", "task", "create"],
    },
    {
      // Always offered: once the wizard is dismissed this is the only way back.
      id: "get-started",
      group: "create",
      label: t("onboarding.command"),
      keywords: ["get started", "onboarding", "setup", "guide", "tour", "help"],
    },
    ...(!isPhone ? [{
      id: "toggle-sidebar",
      group: "view",
      label: t("command.toggle_sidebar"),
      keywords: ["sidebar", "sidenav", "collapse", "expand"],
    } satisfies CommandItem] : []),
    {
      id: "toggle-theme",
      group: "view",
      label: t("command.toggle_theme"),
      keywords: ["theme", "dark", "light", "appearance"],
    },
    {
      id: "shortcuts-help",
      group: "view",
      label: t("command.shortcuts_help"),
      hint: "?",
      keywords: ["keyboard", "shortcuts", "help", "keys"],
    },
  ];
}

/**
 * Substring ranking, deliberately not fuzzy: exact label first, then label
 * prefix, then label substring, then keyword substring. Predictable beats
 * clever for an operator tool — the same query always yields the same order.
 */
export function filterCommands(commands: CommandItem[], query: string): CommandItem[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return commands;
  const candidates = commands.flatMap(command => command.searchItems ? [command, ...command.searchItems] : [command]);
  const scored = candidates.flatMap((command) => {
    const label = command.label.toLowerCase();
    if (label === needle) return [{ command, rank: 0 }];
    if (label.startsWith(needle)) return [{ command, rank: 1 }];
    if (label.includes(needle)) return [{ command, rank: 2 }];
    if (command.keywords.some((keyword) => keyword.toLowerCase().includes(needle))) {
      return [{ command, rank: 3 }];
    }
    return [];
  });
  return scored
    .map((entry, index) => ({ ...entry, index }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ command }) => command);
}
