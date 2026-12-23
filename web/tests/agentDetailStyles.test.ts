import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const requiredStyles = {
  AgentDetailPage: ["workspace-dossier"],
  AgentProfileEditor: ["workspace-dossier"],
  AgentSkillsPanel: ["workspace-dossier"],
  TeamWorkspacePage: ["workspace-dossier"],
  AgentDelegationSettings: ["agent-delegation-settings"],
  SkillPreviewDrawer: ["skills", "file-preview"],
  "agents/AgentModelField": ["admin-v2-provision"],
};

for (const [component, styles] of Object.entries(requiredStyles)) {
  test(`${component} loads its feature styles on cold entry`, async () => {
    const source = await readFile(`web/src/components/${component}.tsx`, "utf8");
    const imports = Array.from(source.matchAll(/^import\s+["']([^"']+)["']/gm), match => match[1]);
    const root = component.includes("/") ? "../.." : "..";
    for (const style of styles) {
      const path = `${root}/styles/features/${style}.css`;
      assert.ok(imports.includes(path), `Missing import of ${path}`);
    }
  });
}
