import type { SettingsSection } from "./viewTypes.js";

// Language shares the appearance page, including for old /settings/language links.
export const settingsSections = [
  { id: "account", labelKey: "account.title", keywords: ["account", "profile", "password"] },
  { id: "connections", labelKey: "connections.title", keywords: ["connections", "integrations"] },
  { id: "notifications", labelKey: "notifications.title", keywords: ["notifications"] },
  { id: "tags", labelKey: "tags.manager.title", keywords: ["tags"] },
  { id: "appearance", labelKey: "pref.appearance", keywords: ["appearance", "theme", "language"] },
] as const satisfies readonly {
  id: Exclude<SettingsSection, "language">;
  labelKey: string;
  keywords: readonly string[];
}[];
