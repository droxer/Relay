import { readStyleSource } from "./readStyleSource.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, it } from "node:test";

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((index) => Number.parseInt(hex.slice(index, index + 2), 16) / 255);
  const [red, green, blue] = channels.map((channel) =>
    channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrast(first: string, second: string): number {
  const [lighter, darker] = [luminance(first), luminance(second)].sort((a, b) => b - a);
  return (lighter + 0.05) / (darker + 0.05);
}

function cssHex(block: string, token: string): string {
  const match = block.match(new RegExp(`--${token}:\\s*(#[0-9a-fA-F]{6})`));
  assert.ok(match, `missing --${token}`);
  return match[1];
}

/** Comments explain what a rule replaced, so they name the very classes these
 *  assertions forbid. Strip them before matching against real code. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

describe("UI primitive contracts", () => {
  it("keeps field edges independent of the shared keyboard outline", async () => {
    for (const file of [
      "ui/input", "ui/textarea", "ui/select", "ui/date-picker", "ui/checkbox",
      "agents/AgentModelField", "reui/number-field", "reui/cascader/cascader",
    ]) {
      const source = stripComments(await readFile(resolve("web/src/components", file + ".tsx"), "utf8"));
      assert.match(source, /aria-invalid:border-destructive/, file);
      assert.doesNotMatch(source, /focus-(?:visible|within):border-ring|aria-invalid:\[outline/, file);
    }
    const filters = stripComments(readStyleSource(resolve("web/src/styles/inputs-filters.css")));
    assert.doesNotMatch(filters, /--focus-(?:outline|offset)\s*:/);
    const wrapper = filters.match(/\.relay-search:focus-within,\s*\.adm-search:focus-within\s*\{([^}]*)\}/)?.[1] ?? "";
    assert.match(wrapper, /outline:\s*var\(--focus-outline\)/);
    assert.match(wrapper, /outline-offset:\s*var\(--focus-offset\)/);
    assert.doesNotMatch(wrapper, /border-color:/);
  });

  it("keeps selection-control tracks light at rest and at 3:1 in high-contrast", async () => {
    const palette = readStyleSource(resolve("web/src/styles/tokens/palette.css"));
    const roles = readStyleSource(resolve("web/src/styles/tokens/roles.css"));
    const bridge = readStyleSource(resolve("web/src/styles/tokens/shadcn-bridge.css"));
    const dark = palette.split('html[data-theme="light"]')[0];
    const light = palette.match(/html\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";

    assert.match(roles, /--control-track:\s*color-mix\(in srgb, var\(--ink-1\) \d+%, transparent\)/);
    assert.match(roles, /@media \(prefers-contrast: more\)[\s\S]*--control-track:\s*var\(--ink-4\)/);
    assert.match(bridge, /--input:\s*var\(--control-border\)/);
    for (const [file, pattern] of [
      ["ui/checkbox.tsx", /border-\(--control-track\)/],
      ["ui/radio-group.tsx", /border-\(--control-track\)/],
      ["ui/switch.tsx", /bg-\(--control-track\)/],
      ["reui/cascader/cascader-item.tsx", /border-\(--control-track\)/],
    ] as const) {
      const source = await readFile(resolve(`web/src/components/${file}`), "utf8");
      assert.match(source, pattern, `${file} must draw its unchecked state with --control-track`);
    }

    for (const [name, block, surfaces] of [
      ["dark", dark, ["surface-0", "surface-1", "surface-2", "surface-3"]],
      ["light", light, ["surface-0", "surface-1", "surface-2", "surface-3"]],
    ] as const) {
      const boundary = cssHex(block, "ink-4");
      for (const surface of surfaces) {
        const ratio = contrast(boundary, cssHex(block, surface));
        assert.ok(ratio >= 3, `${name} --control-track against --${surface} is ${ratio.toFixed(2)}:1`);
      }
    }
  });

  it("applies the coarse-pointer size and type contract to wrapped and native form primitives", async () => {
    const styles = readStyleSource(resolve("web/src/styles/a11y.css"));
    for (const slot of [
      "input",
      "textarea",
      "select-trigger",
      "select-item",
      "select-scroll-up-button",
      "select-scroll-down-button",
    ]) {
      assert.match(styles, new RegExp(`\\[data-slot="${slot}"\\]`));
    }
    assert.match(styles, /input:not\(\[type="hidden"\]\):not\(\[type="checkbox"\]\):not\(\[type="radio"\]\):not\(\[type="file"\]\)/);
    assert.match(styles, /\n\s*select,/);
    assert.match(styles, /\n\s*textarea/);
    assert.match(styles, /font-size:\s*var\(--fs-input-touch\)/);
    const palette = readStyleSource(resolve("web/src/styles/tokens/palette.css"));
    assert.match(palette, /--fs-input-touch:\s*max\(16px, var\(--fs-title\)\)/);
    const composer = readStyleSource(resolve("web/src/styles/composer-input.css"));
    assert.match(composer, /\.composer-textarea,\s*\.composer-highlight\s*\{\s*font-size:\s*var\(--fs-input-touch\)/);
  });

  it("keeps a compact switch with a 44px pseudo-element hit target", async () => {
    const source = await readFile(resolve("web/src/components/ui/switch.tsx"), "utf8");
    assert.match(source, /h-5 w-9/);
    assert.match(source, /after:-inset-x-1 after:-inset-y-3/);
    assert.match(source, /data-disabled:opacity-\(--opacity-disabled\)/);
    assert.match(source, /data-checked:bg-\[var\(--action\)\]/);
    assert.doesNotMatch(source, /data-slot="switch-track"/);
  });

  it("keeps shadcn button chrome in buttonVariants instead of the later Relay layer", async () => {
    const base = readStyleSource(resolve("web/src/styles/tokens/base.css"));
    assert.match(base, /:where\(button:not\(\[data-slot\]\)\)\s*\{/);
    assert.doesNotMatch(base, /button\[data-slot="button"\]\[data-variant=/);
  });

  it("consumes button variant props before spreading DOM props", async () => {
    const source = await readFile(resolve("web/src/components/ui/button.tsx"), "utf8");
    const signature = source.match(/function Button\(\{([\s\S]*?)\}: ButtonProps\)/)?.[1] ?? "";

    // Every cva modifier has to be destructured out of props, or it spreads onto
    // the DOM node and React warns about an unknown attribute.
    assert.match(signature, /\bdanger\b/);
    assert.match(source, /buttonVariants\(\{ variant, size, danger, className \}\)/);
  });

  it("gives the quiet danger tier a border, not hue alone", async () => {
    const source = await readFile(resolve("web/src/components/ui/button.tsx"), "utf8");
    const danger = source.match(/danger: \{\s*true:\s*"([^"]*)"/)?.[1] ?? "";

    // Forced-colors mode discards author colours. A destructive affordance that
    // signals only with --err ink is indistinguishable from its neutral
    // siblings there, so the tier must also change SHAPE on hover and focus.
    assert.match(danger, /hover:border-\(--err\)/);
    assert.match(danger, /focus-visible:border-\(--err\)/);
    // The focus RING is not restated here: base.css (@layer relay, after the
    // utilities) owns it, so a utility copy could only ever lose to it.
    assert.doesNotMatch(danger, /focus-visible:\[outline/);

    // The quiet tier stays neutral at rest — the resting ring belongs to the
    // full `destructive` variant, and repeating it down every row would turn
    // a list into a wall of red.
    assert.doesNotMatch(danger, /(^|\s)text-\(--err\)/);
    assert.doesNotMatch(danger, /(^|\s)border-\(--err\)/);
  });

  it("routes every quiet destructive action through the shared danger modifier", async () => {
    // These surfaces each used to re-implement destructive paint as a
    // descendant CSS rule, which both forked the grammar and (because
    // @layer relay is declared after Tailwind's utilities) outranked whatever
    // variant the call site asked for.
    for (const file of [
      "web/src/styles/thread.css",
      "web/src/styles/sidenav.css",
      "web/src/styles/admin-v2-channels.css",
      "web/src/styles/channel-setup.css",
      "web/src/styles/channel-bindings.css",
      "web/src/styles/channel-responsive.css",
      "web/src/components/admin/ChannelList.module.css",
      "web/src/components/admin/ChannelToolbar.module.css",
      "web/src/components/admin/ChannelDetail.module.css",
    ]) {
      const css = await readFile(resolve(file), "utf8");
      const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
      for (const [selector, body] of withoutComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        if (!/(^|[\s,>+~])button(?![-\w])|\.danger/.test(selector)) continue;
        assert.doesNotMatch(body, /--err|--focus-outline-danger/, `${file}: ${selector.trim()}`);
      }
    }
  });

  it("wraps long select options instead of silently clipping them", async () => {
    const source = await readFile(resolve("web/src/components/ui/select.tsx"), "utf8");
    assert.match(source, /whitespace-normal/);
    assert.match(source, /overflow-wrap:anywhere/);
    assert.doesNotMatch(source, /ItemText className="[^"]*whitespace-nowrap/);
  });

  it("encodes destructive by ring and inversion rather than a translucent tint", async () => {
    const palette = readStyleSource(resolve("web/src/styles/tokens/palette.css"));
    const dark = palette.split('html[data-theme="light"]')[0];
    const light = palette.match(/html\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";

    // --err carries the source system's critical hue, distinct from the ink ramp, so
    // the variant reads in colour as well as in shape. It still refuses a
    // translucent fill: the source system's badge-critical is a SOLID pill, and a
    // washed-out red at rest would be indistinguishable from `ghost` on a
    // busy row.
    assert.notEqual(cssHex(dark, "err"), cssHex(dark, "ink-1"));
    assert.notEqual(cssHex(light, "err"), cssHex(light, "ink-1"));

    // The hover inversion pairs the --err fill with a DEDICATED on-tone,
    // --on-err, declared per register: the dark register's red is lifted for
    // its canvas and takes dark text, the light register's is deepened and
    // takes white, exactly as the source system's badge-critical prints it. It cannot
    // reuse --on-action, which is white in both registers.
    for (const [name, block] of [["dark", dark], ["light", light]] as const) {
      const ratio = contrast(cssHex(block, "on-err"), cssHex(block, "err"));
      assert.ok(ratio >= 4.5, `${name} --on-err on --err is ${ratio.toFixed(2)}:1 — below the 4.5:1 floor`);
    }

    const button = await readFile(resolve("web/src/components/ui/button.tsx"), "utf8");
    const destructive = button.match(/destructive:\s*\n?\s*"([^"]*)"/)?.[1] ?? "";
    assert.ok(destructive, "destructive variant missing");

    // A hairline ring at rest, a full contrast inversion on hover — never a
    // translucent fill, which would be indistinguishable from `ghost`.
    assert.match(destructive, /border-destructive/);
    assert.match(destructive, /hover:bg-destructive\b/);
    assert.match(destructive, /hover:text-destructive-foreground/);
    assert.doesNotMatch(destructive, /(?:^|\s)bg-destructive\//);
  });

  it("keeps floating chrome on the shared soft elevation role", async () => {
    const roles = readStyleSource(resolve("web/src/styles/tokens/roles.css"));
    // No "none" elevation role: a surface that wants no edge declares none.
    assert.doesNotMatch(roles, /--shadow-1:/);
    // Floating chrome retains an edge and adds the shared soft shadow;
    // components must not invent their own Tailwind shadow scales.
    assert.match(roles, /--shadow-2:\s*0 0 0 var\(--sp-hairline\) var\(--line-1\),\s*0 var\(--sp-3\) var\(--sp-7\) var\(--elevation-shadow\);/);

    for (const file of ["select.tsx", "card.tsx", "toast.tsx"]) {
      const source = await readFile(resolve(`web/src/components/ui/${file}`), "utf8");
      assert.doesNotMatch(
        stripComments(source),
        /\bshadow-(?:xs|sm|md|lg|xl|2xl)\b/,
        `${file} uses a Tailwind drop shadow; use the shared elevation role`,
      );
    }
  });

  it("orders the button size tiers so lg and icon are not smaller than default", async () => {
    const source = await readFile(resolve("web/src/components/ui/button.tsx"), "utf8");
    // `default` and `icon` both track --control-h so a square icon button lines
    // up with the buttons and inputs beside it.
    assert.match(source, /default:\s*\n?\s*"h-\(--control-h\)/);
    assert.match(source, /icon:\s*"size-\(--control-h\)"/);

    // Every tier now names a rung on the --control-h-* ladder rather than a
    // raw Tailwind step, so the ordering is checked against the ladder's real
    // values in palette.css. That is the assertion this test always wanted:
    // it used to re-derive the pixel count from the class name (`h-12` × 4)
    // and compare it to a 40 hardcoded here, which had already drifted from
    // the 44px --control-h it claimed to be reading.
    const palette = readStyleSource(resolve("web/src/styles/tokens/palette.css"));
    const rung = (name: string) => {
      const px = palette.match(new RegExp(`${name}:\\s*(\\d+)px;`))?.[1];
      assert.ok(px, `${name} is not declared in palette.css`);
      return Number(px);
    };
    const ladder = ["--control-h-2xs", "--control-h-xs", "--control-h-sm", "--control-h", "--control-h-lg"];
    const heights = ladder.map(rung);
    assert.deepEqual(
      heights,
      [...heights].sort((a, b) => a - b),
      `the control ladder is out of order: ${ladder.map((n, i) => `${n}=${heights[i]}`).join(", ")}`,
    );

    const lgTier = source.match(/lg:\s*"h-\(([^)]+)\)/)?.[1];
    assert.equal(lgTier, "--control-h-lg");
    assert.ok(rung("--control-h-lg") > rung("--control-h"), "lg must sit above the pill tier");

    // No size tier may reach for a raw Tailwind height step again.
    const rawTier = source.match(/(?:^|\s)(?:"?[a-z-]+"?):\s*"(?:h|size)-\d/);
    assert.equal(rawTier, null, `button size tier uses a raw step: ${rawTier?.[0].trim()}`);
  });

  it("routes every dropdown through the Select primitive, not native <select>", async () => {
    for (const file of [
      "web/src/components/BacklogPage.tsx",
      "web/src/components/RoutinesPage.tsx",
      "web/src/components/AgentsPage.tsx",
      "web/src/components/composer/DecisionBar.tsx",
    ]) {
      const source = await readFile(resolve(file), "utf8");
      assert.doesNotMatch(
        source,
        /<select[\s>]/,
        `${file} renders a native <select>; its popup would be OS chrome, not the app's`,
      );
    }
    // Base UI resolves the trigger label from `items`; without it an unopened
    // filter renders the raw value ("all") instead of its translation.
    const filters = await readFile(resolve("web/src/components/FiltersBar.tsx"), "utf8");
    assert.match(filters, /items=\{options\}/);
  });

  it("keeps the field label/hint/error stack in the Field primitive", async () => {
    const drawers = readStyleSource(resolve("web/src/styles/admin-v2-drawers.css"));
    // The old `.adm-field > span` descendant rule styled label text without a
    // component, so it only worked inside that one parent.
    assert.doesNotMatch(drawers, /\.adm-field\s*\{/);
    assert.doesNotMatch(drawers, /\.adm-field\s*>\s*span/);

    const field = await readFile(resolve("web/src/components/ui/field.tsx"), "utf8");
    assert.match(field, /data-slot="field"/);
    // A nested <label> is invalid, so label text is a <span> unless the wrapper
    // is a <div> carrying an explicit htmlFor target.
    assert.match(field, /wrapper === "div" && htmlFor/);
  });

  it("keeps every dialog popup inside a portal", async () => {
    /* `DialogContent` is a Base UI `Dialog.Popup`, and a Popup without a
       `Dialog.Portal` ancestor THROWS — "Base UI: <Dialog.Portal> is missing."
       React unwinds to the nearest boundary, so the symptom is the whole
       screen replaced by "This screen could not load", not a broken dialog.

       ThreadSpacePanel shipped exactly that: it rendered `<Dialog>` wrapping a
       bare `<DialogContent>` to avoid portaling a panel that is already
       full-viewport, and every phone-width open of the thread files panel
       crashed the threads screen. The interaction tests could not catch it —
       their setup mocks `@/components/ui/dialog` into plain divs, so the
       missing portal is invisible there. Hence a static check.

       Same file is enough: the popup and its portal are written together in
       every consumer, and a portal passed down through props would be a worse
       pattern than the bug. */
    const offenders: string[] = [];
    const root = resolve("web/src/components");
    const walk = async (dir: string): Promise<void> => {
      const { readdir } = await import("node:fs/promises");
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = resolve(dir, entry.name);
        if (entry.isDirectory()) { await walk(full); continue; }
        if (!entry.name.endsWith(".tsx")) continue;
        const source = stripComments(await readFile(full, "utf8"));
        // The primitive module itself defines these names rather than using them.
        if (full.endsWith("ui/dialog.tsx")) continue;
        if (!/<DialogContent[\s/>]/.test(source)) continue;
        if (!/<DialogPortal[\s/>]/.test(source)) offenders.push(entry.name);
      }
    };
    await walk(root);
    assert.deepEqual(offenders, [], "a DialogContent needs a DialogPortal around it or it throws at render");
  });

  it("supports polite announcements for async workspace results", async () => {
    const source = await readFile(resolve("web/src/components/workspace/WorkspacePrimitives.tsx"), "utf8");
    assert.match(source, /announce\?: boolean/);
    assert.match(source, /role=\{announce \? "status" : undefined\}/);
    assert.match(source, /aria-atomic=\{announce \|\| undefined\}/);
  });
});

it("uses the shared compact underline for Home sections", () => {
  const css = readStyleSource(resolve("web/src/styles/workspace-tabs.css"));
  assert.match(css, /\.home-section-tab,[^{]*\{[^}]*min-height: var\(--control-h-sm\);[^}]*border-bottom: 2px solid transparent;/);
  assert.match(css, /\.home-section-tab\[aria-selected="true"\],[^{]*\{[^}]*border-bottom-color: var\(--signature\);/);
});

describe("segmented controls", () => {
  // A two-way choice reads by its selected segment standing off its track.
  // The track was --surface-1 and the pick --surface-0: #ffffff vs #fafafa in
  // light, 1.04:1, so "Organization" looked like a hover, not a choice.
  const controls = [
    ["admin-v2-provision.css", ".adm-profile-segment", `.adm-profile-segment-btn[data-active="true"]`],
    ["view-toggle.css", ".view-toggle", `.view-toggle-btn[data-active="true"]`],
    ["roster-select.css", ".roster-tabs", `.roster-tab[aria-checked="true"]`],
  ] as const;

  it("raises the selected segment off a recessed track in both registers", async () => {
    const palette = readStyleSource(resolve("web/src/styles/tokens/palette.css"));
    const dark = palette.split('html[data-theme="light"]')[0];
    const light = palette.match(/html\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
    for (const [file, track, active] of controls) {
      const css = stripComments(readStyleSource(resolve("web/src/styles", file)));
      const fill = (selector: string) => {
        const at = css.indexOf(`${selector} {`);
        assert.ok(at >= 0, `${file}: missing ${selector}`);
        const token = css.slice(at, css.indexOf("}", at)).match(/background:\s*var\(--([a-z0-9-]+)\)/)?.[1];
        assert.ok(token, `${file}: ${selector} has no token background`);
        return token;
      };
      const [trackToken, activeToken] = [fill(track), fill(active)];
      for (const [label, register] of [["dark", dark], ["light", light]] as const) {
        const ratio = contrast(cssHex(register, trackToken), cssHex(register, activeToken));
        assert.ok(ratio >= 1.06, `${label} ${file}: selected segment is ${ratio.toFixed(2)}:1 off its track`);
      }
      assert.ok(
        luminance(cssHex(light, activeToken)) > luminance(cssHex(light, trackToken)),
        `${file}: the light selected segment must sit above its track, not sink into it`,
      );
    }
  });
});
