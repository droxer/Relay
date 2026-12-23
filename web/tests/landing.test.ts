import { readStyleSource } from "./readStyleSource.js";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { SUPPORTED_LANGUAGES } from "../src/lib/appStorage.js";
import {
  LANDING_HIGHLIGHTS,
  LANDING_INSTALL_COMMANDS,
  LANDING_LANGUAGES,
  LANDING_RUNTIME_ITEMS,
  LANDING_SHOWCASE_SHOT,
  LANDING_SUPPORTED_RUNTIMES,
  LANDING_PHOTOS,
  LANDING_PRINCIPLES,
  LANDING_SHOT_WIDTHS,
  LANDING_STEPS,
  LANDING_TOUR,
  RELAY_GITHUB_URL,
  landingCtas,
  landingShotSrc,
  landingShotSrcSet,
} from "../src/lib/landing.js";

function findRepoRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (existsSync(path.join(dir, "web", "src", "styles", "tokens", "palette.css"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error("unable to locate repository root");
    dir = parent;
  }
}

const webRoot = path.join(findRepoRoot(), "web");

describe("landingShotSrc", () => {
  it("serves the localized screenshot for Simplified Chinese", () => {
    assert.equal(landingShotSrc("threads", "zh-CN"), "/landing/threads-zh-CN.webp");
  });

  it("serves the Traditional Chinese screenshot", () => {
    assert.equal(landingShotSrc("threads", "zh-TW", "light", 800), "/landing/threads-light-zh-TW-800w.webp");
    assert.equal(landingShotSrc("teams", "zh-TW"), "/landing/teams-zh-CN.webp");
  });

  it("serves the light cut under the light theme", () => {
    assert.equal(landingShotSrc("threads", "en", "light"), "/landing/threads-light.webp");
    assert.equal(landingShotSrc("teams", "zh-CN", "light"), "/landing/teams-light-zh-CN.webp");
    assert.equal(landingShotSrc("teams", "zh-CN", "dark"), "/landing/teams-zh-CN.webp");
  });

  it("falls back to the English screenshot for any other language", () => {
    assert.equal(landingShotSrc("threads", "en"), "/landing/threads.webp");
    assert.equal(landingShotSrc("teams", undefined), "/landing/teams.webp");
  });

  it("names the smaller cut by its width and the full cut plainly", () => {
    assert.equal(landingShotSrc("threads", "en", "dark", 800), "/landing/threads-800w.webp");
    assert.equal(landingShotSrc("teams", "zh-CN", "light", 800), "/landing/teams-light-zh-CN-800w.webp");
    assert.equal(landingShotSrc("threads", "en", "dark", 1600), "/landing/threads.webp");
  });

  it("offers every cut in the srcset, described by width", () => {
    assert.equal(
      landingShotSrcSet("issues", "en", "light"),
      "/landing/issues-light-800w.webp 800w, /landing/issues-light.webp 1600w",
    );
  });

  it("ships every screenshot the page asks for, in all languages, both themes, and every width", () => {
    const shots = [LANDING_SHOWCASE_SHOT, ...LANDING_TOUR.map((item) => item.shot)];
    for (const shot of shots) {
      for (const language of ["en", "zh-CN", "zh-TW"]) {
        for (const theme of ["dark", "light"] as const) {
          for (const width of LANDING_SHOT_WIDTHS) {
            const file = path.join(webRoot, "public", landingShotSrc(shot, language, theme, width));
            assert.ok(existsSync(file), `missing ${file}`);
          }
        }
      }
    }
  });

  it("ships a real phone preview in both languages and themes", () => {
    for (const language of ["en", "zh-CN"]) {
      for (const theme of ["dark", "light"] as const) {
        const suffix = `${theme === "light" ? "-light" : ""}${language === "zh-CN" ? "-zh-CN" : ""}`;
        const file = path.join(webRoot, "public", "landing", `home-mobile${suffix}.webp`);
        assert.ok(existsSync(file), `missing phone preview: ${file}`);
      }
    }
  });

  it("ships the editorial studio photography in both full and 800w WebP cuts", () => {
    for (const photo of Object.values(LANDING_PHOTOS)) {
      const full = path.join(webRoot, "public", photo.src);
      const small = path.join(webRoot, "public", photo.src.replace(/\.webp$/, "-800w.webp"));
      assert.ok(existsSync(full), `missing studio photo: ${full}`);
      assert.ok(existsSync(small), `missing 800w studio photo: ${small}`);
    }
  });
});

describe("landingCtas", () => {
  it("leads with request access when the waitlist takes requests", () => {
    assert.deepEqual(landingCtas(true), {
      primary: { href: "/waitlist", labelKey: "landing.request_access" },
      secondary: { href: "/login", labelKey: "landing.sign_in" },
    });
  });

  it("offers only sign in when the waitlist is off or unknown", () => {
    for (const enabled of [false, null]) {
      assert.deepEqual(landingCtas(enabled), {
        primary: { href: "/login", labelKey: "landing.sign_in" },
        secondary: null,
      });
    }
  });
});

describe("landing copy", () => {
  it("lists every supported runtime in the localized hero and English preview", () => {
    const files = ["en/public.json", "en/translation.json", "zh-CN/translation.json", "zh-TW/translation.json"];
    for (const file of files) {
      const catalogue = JSON.parse(readFileSync(path.join(webRoot, "src", "i18n", "locales", file), "utf8"));
      for (const runtime of LANDING_SUPPORTED_RUNTIMES) {
        assert.ok(catalogue.landing.runtimes.includes(runtime), `${file} is missing ${runtime}`);
      }
    }
  });

  it("has the hero highlights, install command, runtime labels, and product tour keys in every locale", () => {
    const keys = [
      "landing.quickstart_title",
      "landing.quickstart_body",
      "landing.install_label",
      "landing.install_unix",
      "landing.install_windows",
      "landing.install_copy",
      "landing.install_copied",
      "landing.runtimes_label",
      "landing.runtimes_note",
      "landing.language_label",
      "landing.highlights_label",
      ...["image_expand", "image_original", "image_fit", "image_close", "image_pan", "story_title", "story_lede", "story_choose", "faq_title", "faq_lede"].map((key) => `landing.${key}`),
      ...["office", "developer"].flatMap((audience) => [
        ...["label", "title", "outcome"].map((part) => `landing.story_${audience}_${part}`),
        ...["project", "connections", "workflow", "automation", "mcp", "channel"].flatMap((stage) =>
          ["title", "body"].map((part) => `landing.story_${audience}_${stage}_${part}`)),
      ]),
      ...["who", "why", "chat", "setup", "away", "control", "connections"].flatMap((question) =>
        ["question", "answer"].map((part) => `landing.faq_${question}_${part}`)),
      "landing.cap_delegation_label",
      "landing.cap_delegation_title",
      "landing.cap_delegation_body",
      "landing.cap_delegation_flow",
      "landing.cap_delegation_s1_title",
      "landing.cap_delegation_s1_body",
      "landing.cap_delegation_s2_title",
      "landing.cap_delegation_s2_body",
      "landing.cap_delegation_s3_title",
      "landing.cap_delegation_s3_body",
      "landing.cap_channels_label",
      "landing.cap_channels_title",
      "landing.cap_channels_body",
      "landing.cap_channels_flow",
      "landing.cap_channels_s1_title",
      "landing.cap_channels_s1_body",
      "landing.cap_channels_s2_title",
      "landing.cap_channels_s2_body",
      "landing.cap_channels_s3_title",
      "landing.cap_channels_s3_body",
      ...LANDING_HIGHLIGHTS.flatMap((item) => [item.titleKey, item.bodyKey]),
      ...LANDING_STEPS.flatMap((step) => [step.titleKey, step.bodyKey]),
      ...LANDING_TOUR.flatMap((item) => [item.titleKey, item.bodyKey, item.altKey]),
      ...LANDING_PRINCIPLES.flatMap((item) => [item.titleKey, item.bodyKey]),
    ];
    assert.equal(LANDING_INSTALL_COMMANDS.unix.command, "curl -fsSL https://get-relay.cc/install.sh | bash");
    assert.equal(LANDING_INSTALL_COMMANDS.windows.command, "irm https://get-relay.cc/install.ps1 | iex");
    assert.equal(LANDING_RUNTIME_ITEMS.length, 6);
    assert.deepEqual(LANDING_LANGUAGES.map((option) => option.code), [...SUPPORTED_LANGUAGES]);
    for (const locale of ["en", "zh-CN", "zh-TW"]) {
      const file = path.join(webRoot, "src", "i18n", "locales", locale, "translation.json");
      const landing = JSON.parse(readFileSync(file, "utf8")).landing as Record<string, string>;
      for (const key of keys) {
        const leaf = key.replace(/^landing\./, "");
        assert.equal(typeof landing[leaf], "string", `${locale} is missing ${key}`);
      }
    }
  });
});

describe("open source links", () => {
  it("points at the public repository over https", () => {
    assert.equal(RELAY_GITHUB_URL, "https://github.com/droxer/Relay");
  });
});

describe("landing theme and responsive parity", () => {
  const css = ["landing.css", "landing-sections.css"].map(file => readStyleSource(path.join(webRoot, "src", "styles", file))).join("\n").replace(/\/\*[\s\S]*?\*\//g, "");

  it("uses semantic surface and ink tokens so both themes stay legible", () => {
    assert.match(css, /\.landing\s*\{[^}]*--ld-canvas:\s*var\(--surface-0\)/s);
    assert.match(css, /\.landing\s*\{[^}]*--ld-surface:\s*var\(--surface-1\)/s);
    assert.match(css, /\.landing\s*\{[^}]*--ld-ink:\s*var\(--ink-1\)/s);
  });

  it("keeps buttons scalable and prevents horizontal overflow across viewports", () => {
    assert.match(css, /\.landing-button\s*\{[^}]*min-height:\s*var\(--control-h-lg\)/s);
    assert.match(css, /\.landing-oss-note\s*\{[^}]*min-width:\s*0;/s);
    for (const tier of ["1040px", "820px", "480px"]) {
      assert.match(css, new RegExp(`@media \\(max-width: ${tier}\\)`), `missing ${tier} responsive tier`);
    }
  });
});

describe("public policy pages", () => {
  for (const language of SUPPORTED_LANGUAGES) {
    it(`ships both documents and their language links in ${language}`, () => {
      const prefix = language === "en" ? "" : language;
      for (const page of ["terms", "privacy"]) {
        const html = readFileSync(path.join(webRoot, "public", prefix, page + ".html"), "utf8");
        assert.ok(html.includes(`<html lang="${language}">`));
        for (const target of SUPPORTED_LANGUAGES) {
          const dir = target === "en" ? "" : "/" + target;
          assert.ok(html.includes(`href="${dir}/${page}.html"`));
        }
      }
    });
  }
});
