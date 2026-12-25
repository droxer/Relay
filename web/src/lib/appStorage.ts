export type Theme = "light" | "dark" | "system";
type ResolvedTheme = Exclude<Theme, "system">;

export const SUPPORTED_THEMES = ["light", "dark", "system"] as const;

export const SUPPORTED_LANGUAGES = ["en", "zh-CN", "zh-TW"] as const;

export type Language = (typeof SUPPORTED_LANGUAGES)[number];

/** Any stored or server-sent language value → one this build ships. */
export function normalizeLanguage(value: unknown): Language {
  if (typeof value !== "string") return "en";
  return SUPPORTED_LANGUAGES.includes(value as Language) ? value as Language : "en";
}

/** Pick the first supported browser language, including Chinese regional tags. */
export function deviceLanguage(languages: readonly string[]): Language {
  for (const value of languages) {
    const tag = value.toLowerCase();
    if (/^zh(?:-|$)/.test(tag)) return /(?:^|-)hant(?:-|$)|(?:^|-)(?:tw|hk|mo)(?:-|$)/.test(tag) ? "zh-TW" : "zh-CN";
    if (/^en(?:-|$)/.test(tag)) return "en";
  }
  return "en";
}

export type TokenMap = Record<string, string>;

const tokenStorageKey = "relay-web.tokens";
export const selectedUserKey = "relay-web.selectedUser";
/** The pre-rename key; cleared on the next write so it does not linger. */
export const legacySelectedUserKey = "relay-web.selectedEmployee";
const themeStorageKey = "relay-web.theme";
const languageStorageKey = "relay-web.language";
const threadSpaceWidthKey = "relay-web.threadSpaceWidth";
const threadListWidthKey = "relay-web.threadListWidth";
const sidenavWidthKey = "relay-web.sidenavWidth";
const sidenavExpandedKey = "relay-web.sidenavExpanded";
const threadListBesideSpaceKey = "relay-web.threadListBesideSpace";
const drawerWidthKeyPrefix = "relay-web.drawerWidth.";

/** Keep only the well-formed entries of a stored token map. The value is
 *  whatever an earlier build (or a hand edit) left in localStorage, so a
 *  non-object reads as empty and a non-string token is dropped rather than
 *  sent as `Bearer [object Object]`. */
export function sanitizeTokenMap(value: unknown): TokenMap {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return {};
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

export function readTokens(): TokenMap {
  if (typeof window === "undefined") return {};
  try { return sanitizeTokenMap(JSON.parse(localStorage.getItem(tokenStorageKey) ?? "null")); }
  catch { return {}; }
}

export function writeTokens(tokens: TokenMap): void {
  if (typeof window !== "undefined") localStorage.setItem(tokenStorageKey, JSON.stringify(tokens));
}

export function clearTokens(): void {
  try { if (typeof window !== "undefined") localStorage.removeItem(tokenStorageKey); }
  catch { /* Storage may be blocked; the in-memory credentials are cleared too. */ }
}

export function readTheme(): Theme {
  if (typeof localStorage === "undefined") return "system";
  const stored = localStorage.getItem(themeStorageKey);
  if (stored === "contrast" || stored === "contrast-dark") {
    localStorage.setItem(themeStorageKey, "system");
    return "system";
  }
  return SUPPORTED_THEMES.includes(stored as Theme) ? stored as Theme : "system";
}

export function readLanguage(): Language {
  if (typeof window === "undefined") return "en";
  let stored: string | null = null;
  try { stored = localStorage.getItem(languageStorageKey); } catch { /* Storage can be unavailable. */ }
  if (SUPPORTED_LANGUAGES.includes(stored as Language)) return stored as Language;
  return deviceLanguage(navigator.languages?.length ? navigator.languages : [navigator.language]);
}

export function writeTheme(theme: Theme): void {
  if (typeof window !== "undefined") localStorage.setItem(themeStorageKey, theme);
}

export function writeLanguage(language: Language): void {
  if (typeof window !== "undefined") localStorage.setItem(languageStorageKey, language);
}

/* Whether this browser's last auth answer was a signed-in user. Only a hint
   for the first paint: a visitor without it sees the landing page at once,
   and one with it waits for /auth/me before showing a screen. The layout
   reads the same key before first paint. */
export const SIGNED_IN_HINT_KEY = "relay-web.signedIn";

export function readSignedInHint(): boolean {
  if (typeof window === "undefined") return false;
  try { return localStorage.getItem(SIGNED_IN_HINT_KEY) === "1"; }
  catch { return false; }
}

export function writeSignedInHint(signedIn: boolean): void {
  if (typeof window === "undefined") return;
  try {
    if (signedIn) localStorage.setItem(SIGNED_IN_HINT_KEY, "1");
    else localStorage.removeItem(SIGNED_IN_HINT_KEY);
  } catch {
    // Storage can be unavailable (private mode quotas); the hint is optional.
  }
}

/* ── Shell layout ──────────────────────────────────────────────────────────
   Panel widths and the rail's expanded flag survive reloads. Layout is a
   convenience, never load-bearing: every read falls back to the default and
   every write is dropped when storage is missing or throws (private mode,
   blocked site data, quota), so a broken store cannot break the shell. */

function readLayoutValue(key: string): string | null {
  if (typeof window === "undefined") return null;
  try { return localStorage.getItem(key); }
  catch { return null; }
}

function writeLayoutValue(key: string, value: string): void {
  if (typeof window === "undefined") return;
  try { localStorage.setItem(key, value); }
  catch { /* storage unavailable — the default applies next load */ }
}

/** A stored px width, or null when never resized or unreadable. */
function readLayoutWidth(key: string): number | null {
  const raw = readLayoutValue(key);
  if (raw === null) return null;
  const stored = Number(raw);
  return Number.isFinite(stored) && stored > 0 ? stored : null;
}

/** A stored flag; anything but "true" (including nothing) reads as false. */
function readLayoutFlag(key: string): boolean {
  return readLayoutValue(key) === "true";
}

function writeLayoutFlag(key: string, value: boolean): void {
  writeLayoutValue(key, value ? "true" : "false");
}

/** Below this window width a never-touched rail starts as the icon rail: on a
 *  tablet the expanded labels beside a list rail leave the work column too
 *  narrow for a task table or a thread header. */
export const SIDENAV_EXPANDED_DEFAULT_MIN_WIDTH = 1041;

/** Whether the side rail was left expanded. Defaults to expanded on a wide
 *  window — a new person reads the destinations by name until they choose the
 *  icon rail — and to the icon rail on a narrower one. A stored choice always
 *  wins, so a collapse or an expand is remembered like any other. */
export function readSidenavExpanded(): boolean {
  const stored = readLayoutValue(sidenavExpandedKey);
  if (stored === "true") return true;
  if (stored === "false") return false;
  const width = typeof window === "undefined" ? undefined : window.innerWidth;
  return typeof width !== "number" || width >= SIDENAV_EXPANDED_DEFAULT_MIN_WIDTH;
}

export function writeSidenavExpanded(expanded: boolean): void {
  writeLayoutFlag(sidenavExpandedKey, expanded);
}

/** Whether the user keeps the thread list open beside the thread space
 *  panel. Defaults to false: opening the panel hides the list to make room. */
export function readThreadListBesideSpace(): boolean {
  return readLayoutFlag(threadListBesideSpaceKey);
}

export function writeThreadListBesideSpace(visible: boolean): void {
  writeLayoutFlag(threadListBesideSpaceKey, visible);
}

/* Desktop notifications are a per-browser choice, not an account setting:
   the browser's own permission is per-origin-per-browser, so a choice that
   followed the account would claim notices a second browser never allowed.
   Off by default; the settings toggle turns it on alongside asking for
   permission. */
const desktopNotificationsKey = "relay-web.desktopNotifications";
export const DESKTOP_NOTIFICATIONS_CHANGE_EVENT = "relay:desktop-notifications";

export function readDesktopNotifications(): boolean {
  return readLayoutFlag(desktopNotificationsKey);
}

export function writeDesktopNotifications(enabled: boolean): void {
  writeLayoutFlag(desktopNotificationsKey, enabled);
  // Same-tab listeners; other tabs hear the storage event.
  if (typeof window !== "undefined") window.dispatchEvent(new Event(DESKTOP_NOTIFICATIONS_CHANGE_EVENT));
}


/** Dragged expanded-rail width in px, or null when never resized. Kept
 *  separate from the expanded flag: the rail remembers how wide the user
 *  made it across collapse/expand cycles. */
export function readSidenavWidth(): number | null {
  return readLayoutWidth(sidenavWidthKey);
}

export function writeSidenavWidth(width: number): void {
  writeLayoutValue(sidenavWidthKey, String(width));
}

/** Dragged thread-space panel width in px, or null when never resized. */
export function readThreadSpaceWidth(): number | null {
  return readLayoutWidth(threadSpaceWidthKey);
}

export function writeThreadSpaceWidth(width: number): void {
  writeLayoutValue(threadSpaceWidthKey, String(width));
}

/** Dragged thread-list panel width in px, or null when never resized. */
export function readThreadListWidth(): number | null {
  return readLayoutWidth(threadListWidthKey);
}

export function writeThreadListWidth(width: number): void {
  writeLayoutValue(threadListWidthKey, String(width));
}

export type SectionRail = "tasks" | "automations" | "settings" | "admin";

const sectionRailWidthKey = "relay-web.sectionRailWidth";

export function readSectionRailWidth(section: SectionRail): number | null {
  return readLayoutWidth(sectionRailWidthKey) ?? readLayoutWidth(`${sectionRailWidthKey}.${section}`);
}

export function writeSectionRailWidth(_section: SectionRail, width: number): void {
  writeLayoutValue(sectionRailWidthKey, String(width));
}

/** Dragged drawer width in px, keyed by the drawer's width role so all
 *  drawers sharing a role (every task record, every form) open at the width
 *  the user last chose. Null when that role was never resized. */
export function readDrawerWidth(role: string): number | null {
  return readLayoutWidth(drawerWidthKeyPrefix + role);
}

export function writeDrawerWidth(role: string, width: number): void {
  writeLayoutValue(drawerWidthKeyPrefix + role, String(width));
}

export type SkillsLayout = "card" | "list";

const skillsLayoutKey = "relay-web.skillsLayout";

export function readSkillsLayout(): SkillsLayout {
  return readLayoutValue(skillsLayoutKey) === "list" ? "list" : "card";
}

export function writeSkillsLayout(layout: SkillsLayout): void {
  writeLayoutValue(skillsLayoutKey, layout);
}

/** Resolve the OS color-scheme preference; defaults to light off-DOM. */
function systemTheme(): "light" | "dark" {
  if (typeof window === "undefined" || !window.matchMedia) return "light";
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function resolveTheme(theme: Theme): ResolvedTheme {
  return theme === "system" ? systemTheme() : theme;
}

function syncThemeColor(): void {
  if (
    typeof window === "undefined"
    || typeof document === "undefined"
    || !document.head
    || typeof document.createElement !== "function"
    || typeof window.getComputedStyle !== "function"
  ) return;
  const canvas = window.getComputedStyle(document.documentElement).getPropertyValue("--surface-0").trim();
  if (!canvas) return;
  const query = typeof document.querySelector === "function" ? document.querySelector.bind(document) : null;
  let meta = query?.('meta[name="theme-color"][data-relay-theme-color]') as HTMLMetaElement | null | undefined;
  if (!meta) {
    meta = document.createElement("meta");
    meta.setAttribute("name", "theme-color");
    meta.setAttribute("data-relay-theme-color", "");
    document.head.appendChild(meta);
  }
  meta.removeAttribute("media");
  meta.setAttribute("content", canvas);
}

/** Reflect the user's choice onto data-theme, resolving "system" to a
 *  concrete value so the CSS needs only html[data-theme] blocks (no
 *  parallel prefers-color-scheme media query). */
export function applyTheme(theme: Theme): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const resolved = resolveTheme(theme);
  const previous = root.getAttribute("data-theme");
  if (previous && previous !== resolved) suspendTransitions(root);
  root.setAttribute("data-theme", resolved);
  syncThemeColor();
}

const THEME_SWITCHING_CLASS = "theme-switching";

/** Surfaces ease their colours over --t-fast, so a theme flip would cross-fade
 *  the whole page. tokens/base.css drops transitions under this class; hold
 *  it for two frames — one to restyle, one to paint the new theme. */
function suspendTransitions(root: HTMLElement): void {
  if (typeof requestAnimationFrame !== "function" || !root.classList) return;
  root.classList.add(THEME_SWITCHING_CLASS);
  requestAnimationFrame(() => {
    requestAnimationFrame(() => root.classList.remove(THEME_SWITCHING_CLASS));
  });
}
