import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

test("component stylesheets stay within 800 lines", t => {
  const root = "web/src/styles";
  const large: string[] = [];
  const oversized: string[] = [];
  for (const file of readdirSync(root, { recursive: true, encoding: "utf8" }).sort()) {
    // The palette is the single source of raw colors across themes.
    if (!file.endsWith(".css") || file === join("tokens", "palette.css")) continue;
    const lines = readFileSync(join(root, file), "utf8").trimEnd().split("\n").length;
    const label = `${file} (${lines})`;
    if (lines > 800) oversized.push(label);
    else if (lines > 500) large.push(label);
  }
  if (large.length) t.diagnostic(`Review stylesheets over 500 lines: ${large.join(", ")}`);
  assert.deepEqual(oversized, [], "Split oversized stylesheets by component or feature");
});
