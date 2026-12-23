import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

// Follow plain relative imports in source order. Layer and media imports
// remain visible to tests that inspect the cascade entry points.
export function readStylesheet(file: string): string {
  return readFileSync(file, "utf8").replace(/^@import "([.][/][^"]+\.css)";$/gm,
    (_, child: string) => readStylesheet(resolve(dirname(file), child)));
}
