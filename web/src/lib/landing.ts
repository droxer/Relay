import type { AgentName } from "../types.js";
import type { Language } from "./appStorage.js";

/* The signed-out landing page's content model: which screenshots it shows,
   what it says in each section, and which doors it opens. Kept apart from the
   component so the copy keys and assets can be checked without a DOM. */

/** Relay is open source (Apache-2.0); the landing page points visitors at the
    public repository so they can read, self-host, and contribute. */
export const RELAY_GITHUB_URL = "https://github.com/droxer/Relay";

export type LandingInstallPlatform = "unix" | "windows";

/** One-line computer enrollment commands served from the production web origin. */
export const LANDING_INSTALL_COMMANDS: Readonly<Record<LandingInstallPlatform, { prompt: string; command: string }>> = {
  unix: {
    prompt: "$",
    command: "curl -fsSL https://get-relay.cc/install.sh | bash",
  },
  windows: {
    prompt: ">",
    command: "irm https://get-relay.cc/install.ps1 | iex",
  },
};

/** A product screenshot under public/landing/, captured by
    script/readme-snapshots (`--theme dark|light`) and saved as 1600px WebP,
    plus an 800px cut for one-density screens and narrow layouts
    (`cwebp -q 80 -m 6 -resize 800 0 <shot>.webp -o <shot>-800w.webp`).
    The landing showcase and tour also ship zh-TW cuts in both themes. */
export type LandingShot = "home" | "home-mobile" | "threads" | "projects" | "issues" | "routines" | "teams";

export const LANDING_SHOWCASE_SHOT: LandingShot = "home";

/** Editorial studio photographs under public/landing/ (1600w + 800w WebP). */
export const LANDING_PHOTOS = {
  heroDesk: {
    src: "/landing/hero-desk.webp",
    srcSet: "/landing/hero-desk-800w.webp 800w, /landing/hero-desk.webp 1600w",
    sizes: "(min-width: 1041px) 46vw, 100vw",
    width: 1600,
    height: 900,
  },
  hardwareMacro: {
    src: "/landing/hardware-macro.webp",
    srcSet: "/landing/hardware-macro-800w.webp 800w, /landing/hardware-macro.webp 1200w",
    width: 1200,
    height: 750,
  },
} as const;

/** Intrinsic size of every shot, so the browser reserves the box before the
    image arrives and nothing below it jumps. */
export const LANDING_SHOT_SIZE = { width: 1600, height: 1000 } as const;
export const LANDING_PHONE_SHOT_SIZE = { width: 780, height: 1688 } as const;

/** The register a screenshot was captured in; each shot ships a cut per
    theme so the product pictured matches the page around it. */
export type LandingTheme = "dark" | "light";

/** Widths each shot ships at, smallest first; the last is the full cut. */
export const LANDING_SHOT_WIDTHS = [800, LANDING_SHOT_SIZE.width] as const;

/** How wide a shot renders, for `sizes`: the showcase spans the page measure
    (72rem), a tour shot two thirds of it beside its copy until the rows stack
    at 1040px. Slight overestimates only ever pick the sharper cut. */
export const LANDING_SHOWCASE_SIZES = "(min-width: 72rem) 72rem, 100vw";
export const LANDING_TOUR_SIZES = "(min-width: 1041px) 48rem, 100vw";

export function landingShotSrc(
  shot: LandingShot,
  language: string | undefined,
  theme: LandingTheme = "dark",
  width: number = LANDING_SHOT_SIZE.width,
): string {
  const themeSuffix = theme === "light" ? "-light" : "";
  const languageSuffix = language === "zh-TW" && (shot === "teams" || shot === "home-mobile")
    ? "-zh-CN"
    : language === "zh-CN" || language === "zh-TW" ? `-${language}` : "";
  const widthSuffix = width === LANDING_SHOT_SIZE.width ? "" : `-${width}w`;
  return `/landing/${shot}${themeSuffix}${languageSuffix}${widthSuffix}.webp`;
}

export function landingShotSrcSet(shot: LandingShot, language: string | undefined, theme: LandingTheme = "dark"): string {
  return LANDING_SHOT_WIDTHS.map((width) => `${landingShotSrc(shot, language, theme, width)} ${width}w`).join(", ");
}

export interface LandingStep {
  titleKey: string;
  bodyKey: string;
}

/** How it works, in the order a team meets Relay. */
export const LANDING_STEPS: readonly LandingStep[] = [
  { titleKey: "landing.step_enroll_title", bodyKey: "landing.step_enroll_body" },
  { titleKey: "landing.step_assign_title", bodyKey: "landing.step_assign_body" },
  { titleKey: "landing.step_review_title", bodyKey: "landing.step_review_body" },
];

export interface LandingTourItem {
  shot: LandingShot;
  titleKey: string;
  bodyKey: string;
  altKey: string;
}

/** The product tour: one surface per row, each shown as it really renders.
    Home leads the showcase, so the tour opens on Threads, where agents do the work. */
export const LANDING_TOUR: readonly LandingTourItem[] = [
  { shot: "threads", titleKey: "landing.tour_threads_title", bodyKey: "landing.tour_threads_body", altKey: "landing.tour_threads_alt" },
  { shot: "projects", titleKey: "landing.tour_projects_title", bodyKey: "landing.tour_projects_body", altKey: "landing.tour_projects_alt" },
  { shot: "issues", titleKey: "landing.tour_tasks_title", bodyKey: "landing.tour_tasks_body", altKey: "landing.tour_tasks_alt" },
  { shot: "routines", titleKey: "landing.tour_automations_title", bodyKey: "landing.tour_automations_body", altKey: "landing.tour_automations_alt" },
];

export interface LandingPrinciple {
  titleKey: string;
  bodyKey: string;
}

export const LANDING_PRINCIPLES: readonly LandingPrinciple[] = [
  { titleKey: "landing.principle_local_title", bodyKey: "landing.principle_local_body" },
  { titleKey: "landing.principle_human_title", bodyKey: "landing.principle_human_body" },
  { titleKey: "landing.principle_record_title", bodyKey: "landing.principle_record_body" },
  { titleKey: "landing.principle_runtime_title", bodyKey: "landing.principle_runtime_body" },
];

export interface LandingHighlight {
  id: "computers" | "workflows" | "live" | "mcp";
  titleKey: string;
  bodyKey: string;
}

/** Core product highlights shown directly beneath the hero statement. */
export const LANDING_HIGHLIGHTS: readonly LandingHighlight[] = [
  { id: "computers", titleKey: "landing.highlight_computers_title", bodyKey: "landing.highlight_computers_body" },
  { id: "workflows", titleKey: "landing.highlight_workflows_title", bodyKey: "landing.highlight_workflows_body" },
  { id: "live", titleKey: "landing.highlight_live_title", bodyKey: "landing.highlight_live_body" },
  { id: "mcp", titleKey: "landing.highlight_mcp_title", bodyKey: "landing.highlight_mcp_body" },
];

export interface LandingRuntimeItem {
  id: AgentName;
  name: string;
}

/** Supported Agent Runtimes in canonical display order, paired with their
    vendor glyphs in AgentMark. */
export const LANDING_RUNTIME_ITEMS: readonly LandingRuntimeItem[] = [
  { id: "codex", name: "Codex" },
  { id: "claude", name: "Claude Code" },
  { id: "antigravity", name: "Google Antigravity" },
  { id: "grok", name: "Grok Build" },
  { id: "opencode", name: "OpenCode" },
  { id: "pi", name: "Pi" },
];

export const LANDING_SUPPORTED_RUNTIMES = LANDING_RUNTIME_ITEMS.map((item) => item.name);

export interface LandingLanguageOption {
  code: Language;
  nativeLabel: string;
}

/** Languages offered in the landing header switcher, in canonical display order. */
export const LANDING_LANGUAGES: readonly LandingLanguageOption[] = [
  { code: "en", nativeLabel: "English" },
  { code: "zh-CN", nativeLabel: "简体中文" },
  { code: "zh-TW", nativeLabel: "繁體中文" },
];

export interface LandingCta {
  href: string;
  labelKey: string;
}

/** The page's doors. Request access leads only while the server takes
    requests — a link to a form that answers 404 is a dead end — so an
    off or unknown waitlist leaves sign-in as the one action. */
export function landingCtas(waitlistEnabled: boolean | null): { primary: LandingCta; secondary: LandingCta | null } {
  const signIn: LandingCta = { href: "/login", labelKey: "landing.sign_in" };
  if (waitlistEnabled === true) {
    return { primary: { href: "/waitlist", labelKey: "landing.request_access" }, secondary: signIn };
  }
  return { primary: signIn, secondary: null };
}
