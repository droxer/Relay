import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import postcss from "postcss";
import selectorParser from "postcss-selector-parser";

export const root = fileURLToPath(new URL("../src/", import.meta.url));
export const files = readdirSync(root, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile())
  .map(entry => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"))
  .sort();
export const styles = files.filter(file => file.endsWith(".css"));
export const read = file => readFileSync(join(root, file), "utf8");
export const parse = file => postcss.parse(read(file), { from: file });

// In Modules, parent classes inside :global(...) belong to the surrounding
// feature. They must not become local exports.
export function classes(rule, localOnly = false) {
  const names = new Set();
  selectorParser(selectors => {
    selectors.walkClasses(node => {
      if (localOnly) {
        for (let parent = node.parent; parent; parent = parent.parent) {
          if (parent.type === "pseudo" && parent.value === ":global") return;
        }
      }
      names.add(node.value);
    });
  }).processSync(rule.selector);
  return names;
}
