import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { it } from "node:test";

// Some namespaces (tags.manager) are stored as dotted top-level keys.
function keys(locale: string) {
  const result = new Set<string>();
  function visit(tree: Record<string, unknown>, prefix = "") {
    for (const [key, value] of Object.entries(tree)) {
      if (typeof value === "string") result.add(prefix + key);
      else visit(value as Record<string, unknown>, prefix + key + ".");
    }
  }
  visit(JSON.parse(readFileSync(`web/src/i18n/locales/${locale}/translation.json`, "utf8")));
  return result;
}

const english = keys("en");
it("resolves literal UI translation keys including plural families", () => {
  const missing = new Set<string>();
  for (const file of readdirSync("web/src", { recursive: true, encoding: "utf8" })) {
    if (!/\.tsx?$/.test(file)) continue;
    const source = readFileSync("web/src/" + file, "utf8");
    for (const [, key] of source.matchAll(/\bt\(\s*["']([\w.-]+\.[\w.-]+)["']/g)) {
      if (!english.has(key) && !english.has(key + "_other")) missing.add(file + " " + key);
    }
  }
  assert.deepEqual([...missing], []);
});

for (const locale of ["zh-CN", "zh-TW"]) {
  it(`provides ${locale} translations for every English key family`, () => {
    const family = (key: string) => key.replace(/_(one|other)$/, "");
    const translated = new Set([...keys(locale)].map(family));
    assert.deepEqual([...english].filter(key => !translated.has(family(key))), []);
  });
}
