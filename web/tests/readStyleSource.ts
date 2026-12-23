import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

/** Read the source as one feature, including its ordered, unconditional CSS
 * partials. Leave the layer and media imports in entry points intact. */
export function readStyleSource(file: string): string {
  const source = readFileSync(file, "utf8");
  if (!file.endsWith(".css")) return source;
  return source.replace(/^@import ["'](\.\/[^"']+\.css)["'];$/gm,
    (_, part: string) => readStyleSource(resolve(dirname(file), part)));
}
