/**
 * The preset profile images an agent or team can pick instead of uploading one.
 *
 * The Project Bot SVGs are hand-drawn. Agent and team presets are generated
 * by `web/scripts/generate-preset-avatars.mjs`. All live in `web/public/avatars/`, so a preset's `profileImageUrl`
 * is just its path and every surface that renders a profile image shows it
 * with no special case. The backend accepts exactly this list
 * (`backend/relay/core/preset_avatars.py`); tests on both sides check it
 * against the files on disk.
 */

export type PresetAvatarKind = "agents" | "teams" | "project-bots";

interface PresetAvatarStyle {
  /** DiceBear style id, also the file-name prefix. */
  style: string;
  urls: readonly string[];
}

function presetStyle(kind: PresetAvatarKind, style: string, count: number): PresetAvatarStyle {
  return {
    style,
    urls: Array.from(
      { length: count },
      (_, index) => `/avatars/${kind}/${style}-${String(index + 1).padStart(2, "0")}.svg`,
    ),
  };
}

/** Presets grouped by style, in picker order. */
export const PRESET_AVATAR_STYLES: Readonly<Record<PresetAvatarKind, readonly PresetAvatarStyle[]>> = {
  agents: [
    /* One drawing style: Lorelei's ink line portraits. Pixel Art and
       Personas were retired 2026-10-27 and the backend upgrades a stored one
       to its own Lorelei portrait on read (preset_avatars.py). */
    presetStyle("agents", "lorelei", 48),
  ],
  "project-bots": [presetStyle("project-bots", "robot", 6)],
  teams: [presetStyle("teams", "shape-grid", 12)],
};

export const PRESET_AVATARS: Readonly<Record<PresetAvatarKind, readonly string[]>> = {
  agents: PRESET_AVATAR_STYLES.agents.flatMap(({ urls }) => urls),
  "project-bots": PRESET_AVATAR_STYLES["project-bots"].flatMap(({ urls }) => urls),
  teams: PRESET_AVATAR_STYLES.teams.flatMap(({ urls }) => urls),
};

export function isPresetAvatarUrl(kind: PresetAvatarKind, url: string | null | undefined): boolean {
  return typeof url === "string" && PRESET_AVATARS[kind].includes(url);
}

/** A preset for a new record, so nothing is created wearing the blank default. */
export function randomPresetAvatar(kind: PresetAvatarKind, random: () => number = Math.random): string {
  const presets = PRESET_AVATARS[kind];
  const index = Math.min(presets.length - 1, Math.floor(random() * presets.length));
  return presets[index]!;
}
