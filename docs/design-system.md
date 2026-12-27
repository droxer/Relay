# Relay Design System

<p align="center">
  <img src="../web/public/brand/relay-logo.svg" alt="Relay logo" width="360">
</p>

## Overview

Relay uses **Mineral Teal** — **Cool Obsidian** (dark) paired with **Framed Sheet**
(light): cool obsidian dark surfaces (`#101619` canvas, `#191f23` panels) and
crisp cool-mist light surfaces (`#f5f8f8` frame, `#ffffff` inset work sheets),
with Mineral Teal (`#50d6c3` dark / `#006d68` light) drawn as the `--signature`
focus, active-navigation, and selection marker. The logo uses the [Orbit mark](#orbit-mark).
The executable source of truth is `web/src/styles/tokens/`;
this is the canonical specification. [DESIGN.md](../DESIGN.md) is an entry point
to this document.

- **Materials stay quiet; status stays distinct.** Cool obsidian dark and
  cool-mist light surfaces keep chrome calm. Signal blue (`--live`) means live
  execution; leaf green (`--ok`), amber (`--warn`), and crimson (`--err`) retain
  success, attention, and failure meanings. Mineral Teal (`--brand-lead`), as
  `--signature`, marks focus, active navigation/filter tabs, workflow selection,
  and inline `@agent` mentions. Selected list rows and cards carry the achromatic
  `--action-soft` wash, and where the surface offers a checkbox the checked box
  is the mark. It is never a primary button fill, a prose link, or a status colour.
- **One primary action per view.** `--primary` reads `--action`: a crisp chalk
  plate (`#f1f6f6`) with obsidian ink in dark mode, a cool charcoal plate
  (`#192225`) with white ink in light mode. Secondary actions use outline or
  ghost treatments.
- **Selection stays calm.** `--action-soft` is an 8% action wash in both dark
  and light, and it carries list-row selection on its own: task rows, board cards,
  and imported issues paint no leading bar, and the checked box is the row's
  mark wherever the surface offers one. Links use the text ramp; underlines
  distinguish links from ordinary text.
- **Meta recedes.** The ink ramp spends its range: timestamps and metadata
  (`--ink-4`) sit well below body text while still clearing 4.5:1 on the
  worst plane, so a row reads as name first, details second.
- **Contrast includes the painted state.** Text clears 4.5:1 on all content
  and navigation planes. Status badges also clear 4.5:1 after their 8% tint
  and the row's selection wash are composited. Field boundaries stay light and
  architectural at rest, firm up on hover, and clear 3:1 in
  `prefers-contrast: more`. Disabled controls
  retain their separate opacity contract.
- **Tool-grade corners.** Micro details use 4px (`--r-1`), controls and rows
  6px (`--r-2`), containers 10px (`--r-3`). Ordinary content stays flat.
  Floating chrome uses the shared hairline plus soft shadow. Full radii remain
  reserved for circles and capsules.
- **Bricolage Grotesque + IBM Plex Mono typography.** Vendored **Bricolage
  Grotesque** (variable 400–700) serves every interface role,
  with Latin-only fallbacks (`Arial`, `"Helvetica Neue"`) ahead of locale-selected
  CJK faces (`--font-cjk` chosen by `<html lang>`, covering SC and TC) and
  `system-ui` after `--font-cjk`; **IBM Plex Mono** (Regular 400) carries code,
  terminal output, commands, and logs. Weight tiers are 400/500/600. Spacing,
  control heights, touch targets, mobile bottom sheets (`--r-sheet`,
  `--ease-sheet`, `--t-sheet`), motion, workflows, and layout stay on the shared
  token scales.

Review both themes when changing tokens. The concept preview's C variant
reads the production palette and role files; it is not a substitute for
verification of the full application.

## Nielsen’s ten usability heuristics

Use [Jakob Nielsen’s ten heuristics](https://www.nngroup.com/articles/ten-usability-heuristics/)
to review a complete journey, from choosing an action through checking its
result. The checks below apply the principles to Relay. Record the screen,
action, observed result and user impact for each failure.

| Principle | Relay design rule | Check in the interface |
| --- | --- | --- |
| 1. Visibility of system status | Distinguish loading, empty, stale and failed results. | Slow down a task search. A queue shows zero only after a response establishes that it is empty. |
| 2. Match between system and the real world | Describe what someone can do in terms they use for their work. | On Computers, distinguish a connected Computer from one able to receive work. Explain a full Computer in terms of waiting tasks. |
| 3. User control and freedom | Provide an exit and a way to recover work. | Cancel a discard prompt. The full draft remains editable. Remove a queued message and undo the removal. |
| 4. Consistency and standards | Give each state one name across surfaces in each locale. | Follow a Task from Home to Tasks and Notifications. In Simplified Chinese, the review state reads “待验收” and its action reads “验收”. |
| 5. Error prevention | Explain significant consequences before commitment. | On a touch screen, check that the queue explains when sending immediately may interrupt a run and what Stop does to queued messages. |
| 6. Recognition rather than recall | Pair unfamiliar symbols with words when a decision depends on them. | Identify a blocked Task and one awaiting review on a phone without hovering or opening either record. |
| 7. Flexibility and efficiency of use | Keep frequent paths short and alternatives discoverable. | Reach every queue on a narrow screen. On desktop, complete the same work with a keyboard. Retry failed batch items without repeating successes. |
| 8. Aesthetic and minimalist design | Give the most important next action visual priority. | With one actionable item on Home, read the work and its action once. Check that secondary information stays reachable. |
| 9. Help users recognize, diagnose and recover from errors | Explain what happened, what was saved and what to do next. | Compare incorrect credentials, a rate limit and a lost connection. Show a retry time when supplied. For partial success, report both counts. |
| 10. Help and documentation | Place short, task-specific guidance beside the decision. | Find runtime diagnostics from the affected Computer and understand message delivery timing from the composer without a tooltip. |

Run the relevant checks with keyboard and touch input, in light and dark
themes, and with the supported locales. Include a slow response and a failure
in flows that depend on the network. Confirm that the recovery action works
and that focus returns to a useful control.

### Repeatable checks

Run `npm run build -w web` at the repository root. From `web/`, run
`../node_modules/.bin/playwright test -c playwright.recovery.config.ts usability.spec.ts`.
Set `RELAY_CAPTURE=1` to keep a screenshot for each route in the test output.
The [route checks](../web/e2e/usability.spec.ts) cover both themes, English,
Simplified Chinese and Traditional Chinese at 375, 768 and 1440 CSS pixels.
They check page overflow, keyboard access to contextual help, focus return
and axe accessibility rules. The fixtures exercise empty workspaces and
unavailable admin data. Review populated states separately, including long
names, partial failures and work in progress.

The [batch tests](../web/e2e/filterChips.spec.ts) add another selection after a
partial failure. Retry must affect only previously failed records that are
still visible and selected. Confirm deletion again with the new target count.
On Computers, a ready runtime alone cannot establish available capacity.
Only show free capacity when the Computer is accepting commands and has
reported its limit.

### Populated workspaces and visual regression

After building, run `../node_modules/.bin/playwright test -c playwright.quality.config.ts`
from `web/` with Chromium, Firefox and WebKit installed. The browser fixtures
serve 302 Tasks in pages of 25, including a long unbroken title. They delay
the first read, return a temporary failure and check that a retry restores
the list without moving the filter bar. Desktop tests use Tab, Enter and
Escape to check the filter and its focus return. The [zoom check](../web/e2e/browserZoom.spec.ts)
uses a temporary Chromium profile to set the browser zoom to 200%. It
verifies the zoom factor and the resulting 640 CSS pixel width, applies a
priority filter by keyboard, clears it and checks that results return.
This check needs the full Playwright Chromium installation.

For a local integration check, build the daemon with
`npm run build -w relay-daemon` at the repository root. From `web/`, run
`../node_modules/.bin/playwright test -c playwright.concurrency.config.ts -g "first run survives"`.
A disposable database, connected Computer and Agent support the first
chat. The [browser test](../web/e2e/workspaceScope.spec.ts) reloads the
guide, creates and assigns a Task, starts it, reviews the evidence and
accepts the result. The backend and daemon run locally. A controlled CLI
provides the report without a model account.

On macOS, Chromium also compares the populated list at 375, 640 and 1280
CSS pixels against [reviewed screenshots](../web/e2e/taskQuality.spec.ts-snapshots/).
For an intentional layout change, inspect the expected, actual and diff
images in `web/test-results/` before updating the affected baseline with
`--project=chromium --update-snapshots=changed`. Review the changed PNGs
and run the comparison again with `--update-snapshots=none`.

Use the [primitive checks](../web/tests/uiPrimitiveContracts.test.ts),
[palette checks](../web/tests/paletteTokens.test.ts) and
[translation checks](../web/tests/i18nCoverage.test.ts) in the web unit suite.
They cover shared controls, colors and literal translation keys. Check
dynamic labels and the meaning of translations in the running interface.

### Manual checks before release

- In Safari at 200% browser zoom, use only the keyboard to open a filter,
  clear it and retry a failed request. Check focus visibility at each step.
- With VoiceOver, listen for loading, failure, recovery and selection counts.
  Verify that closing contextual help returns to the named trigger.
- With a fresh test account, connect a Computer, create an Agent and finish
  a first chat. Reload, choose Open Tasks, create and assign a Task, then
  review its result and mark it complete. A failed run alone must leave
  the first chat step open.
- For a failed write, verify the draft is intact. For an undoable action,
  check that Undo restores the item. For a permanent deletion, verify the
  confirmation names the affected items and cancellation changes nothing.

## Live preview

Open [Design tokens](design-options/tokens.html) from a local checkout. Compare
the dark and light sheets, toggle the task checkboxes, and switch type scale, density and
sample language. The page reads production CSS and shows computed size, line height,
weight, tracking and spacing. Check the signed-in app separately for layout changes.

## Orbit mark

Three curved segments in deep mineral teal (`#007c76`), jade (`#0fa192`), and
cerulean-teal (`#058e96`) surround an open center.
The seams stay transparent in both themes and in the single-color UI variant.
The lettering follows the viewer’s color scheme. SVG badges switch between
white and cool obsidian (`#191f23`), while raster icons use white. See [brand assets](../assets/brand/README.md)
for export and tab-state details.

## CSS ownership

Start with the existing controls in `web/src/components/ui` for buttons,
cards, badges, fields, and dialogs. Use Tailwind for simple layout and
truncation (`min-w-0 truncate`). Use `.meta-text` for secondary labels that
pair `--ink-3` with `--type-meta` and its tracking. Use
`.muted-meta` for the same type with `--ink-4` and `.micro-label` for
`--type-micro` with `--ink-3`. Use `.inline-cluster` for
a centered flex row with a `--sp-2` gap and `.label-stack` for a shrinkable
label and caption. Try both in the responsive controls section of
`/dev/design-system` with `make web`.

Use `tokens/text-utilities.css` for recurring labels, names and hints.
Keep a selector on the component when it has its own state or layout rules.
Use existing design tokens for color, spacing, radii and typography. Add a
token when the value has a shared meaning across components. Keep the rule
local if only its current values match another component. Check breakpoint,
state and cascade layer before sharing selectors. For example, the Computer
limit notice and connection icons share the same first-line alignment, while
question choices switch to a second row under different conditions.
The global sheet paints the static landing preview. The full landing page,
avatar editor and onboarding wizard each load their own styles. Import
`ProfileImage` directly when a view only displays an avatar.

Put complex component selectors in a sibling `.module.css` file inside
`@layer relay`. Keep `:global()` limited to an explicit relationship with
the surrounding layout. For example, the workflow graph adjusts its margin
inside a run dialog. Keep shared rules in the owning feature's import list
so the route still controls when they load.

Keep the reduced-motion rules in `styles/reduced-motion.css`. The global
`relay-motion` layer comes after `relay-overrides` so mobile navigation
respects the preference even when individual tabs have staggered delays.

Load Project tab styles from the matching panel through
`styles/features/project-*.css`. The dashboard loads only the shared
Project rules and its own styles. Put controls used across tabs in shared
styles so their appearance never depends on which tab opened first.

The Thread list and its status badges appear on the Project dashboard.
Load conversation controls in `ConversationPanel` alongside the composer.
`MessageBlock` loads the agent stream, run receipt and workspace skeleton
for artifact plans. Direct links to
existing Threads preload it, while a new Thread waits for its first message.
The recovery panel, queue card, delegation card and next steps load their
styles when rendered. Task records import the same recovery panel and load
delegation styles through their workflow timeline. Keep direct links working
without a previous visit to a Thread.
`ProjectManagerLine` loads the manager summary on the dashboard. The Thread
can check for proposals without downloading their editor. Only a rendered
`ManagerProposalCard` loads the editor styles. Verify both sides of a split
by checking the empty route's downloaded CSS and the computed styles after
opening the feature directly. Register required imports in
`web/scripts/check-css-ownership.mjs`.

The ownership check follows local stylesheet imports from both shared
entry points, checks the Project panel owners and enforces sibling
CSS Module imports. It rejects import cycles, stylesheets that no component loads,
and duplicate imports across the two shared entry points. Keep feature partials behind their entry point.
When a file approaches 350 lines, move a related group of rules into a
named partial. Place unconditional imports before rules and preserve the
original order, cascade layer and media conditions.

| Feature | Shared rules under `web/src/styles` | Scoped styles beside components |
| --- | --- | --- |
| Workflows | `features/workflow.css` | `WorkflowGraph`, `WorkflowGraphNode`, `WorkflowGraphControls` |
| Project workspace | `features/project-page.css` | `ProjectDashboard`, also used by `ProjectContextUpkeep` |
| Composer | `features/composer.css` | `ComposerAddMenu`, `ComposerConnectionChips`, `ComposerConnectionScope` |
| Channels | `channels.css` | `ChannelList`, `ChannelToolbar`, `ChannelBindingChip`, readiness in `ChannelDetail`, and their shared `SummaryStrip` |

### CSS checks

- After changing local class names, run `npm run types:css -w web` and commit
  the generated declarations alongside their CSS Modules.
- Run `npm run check:css -w web` before merging. CI checks lint, missing,
  stale or orphaned module declarations, and growth in duplicate blocks or
  hardcoded colors, radii, spacing and typography. Lower the limits in
  `web/scripts/audit-css.mjs` as the counts fall.
- `npm run audit:css -w web` reports repeated blocks of at least three
  declarations across all source stylesheets. It preserves declaration order
  and importance. Check the selectors, cascade layers and media conditions
  before merging matches. CI saves the report and rejects stylesheets over 350
  lines. Verify potentially unused classes against dynamic
  names, generated markup and documented utilities before removing them.
- `npm run lint:css -w web` checks tokens, duplicate declarations and nesting.
  Adjacent fallback declarations with different values are allowed. The
  migrated features and CSS Modules also have a selector specificity limit.
- `npm run build -w web` followed by `npm run test:visual -w web` compares
  Thread, Task, Settings, Project, composer and workflow screenshots in Chromium on macOS.
  The new Thread, populated Task list and appearance settings each have light
  and dark references at 390 and 1280 px. The Thread fixture fixes the clock
  and time zone so the greeting stays consistent across machines.
  Check the Project summary, crew, suggestions and danger zone at desktop
  and phone widths in both themes. Each combination has a separate baseline.
  `npm run test:design -w web` starts the playground and checks both
  themes on desktop and touch, including keyboard focus and text scaling.
  After building, run `npm run test:phone -w web -- --grep @layout` to check
  cold Agent profiles, remembered list widths and reduced motion on both engines.
  `npm run test:e2e -w web` builds the export and runs the broader browser
  suite. CI also builds with `NEXT_PUBLIC_RELAY_CHANNELS_ENABLED=1` to
  check the Channels directory and setup at both viewport sizes.
- `web/e2e/cssBudget.ts` measures each downloaded stylesheet once per URL
  using Brotli quality 5. Tests enforce route budgets and check that signed-in
  views skip public screens and the preset avatar grid. The Home and Settings
  checks also exclude the task workspace, tag controls and setup wizard.
  The current limits in KiB are 42 for Home, 40 for Settings, 48 for the
  Project dashboard, 54 for the composer and 43 for Channels. Keep the
  original byte baselines fixed when tightening these limits.
  Chromium reports the unused percentage for each tested state.
  Each CI job summary shows
  the change in compressed bytes from the fixed baseline in that file.
  Set `RELAY_CSS_DETAIL=1` to log matched and total characters per sheet.
  A rule outside the covered ranges may be needed at another breakpoint,
  in another theme, or after interaction.

## Token architecture

Use semantic roles in components. Pair each `--type-*` font with its
`--type-*-track` spacing. Task names use `--text-primary`, assignees use
`--text-body`, dates use `--text-secondary`, and quiet metadata uses
`--text-muted`. Warning and overdue dates keep their status colors.
Use `--surface-hover` and `--surface-selected` for row washes. The latter
uses 8% in dark to preserve danger badge contrast on floating surfaces.
Controls take `--radius-control` and panels take `--radius-container`.


Tokens live under `web/src/styles/tokens/`, imported by
`web/src/styles.css`. The three Relay files are pulled in with
`layer(relay)`; `shadcn-bridge.css` stays **unlayered** because it carries the
Tailwind `@theme` machinery:

1. **`palette.css`** defines both color registers.
   It imports `dimensions.css` for breakpoints, spacing, control sizes and shell metrics,
   `type-motion.css` for fonts and motion, and `content.css` for content
   typography and optical alignment. Stylelint restricts raw colors to
   `palette.css`.
2. **`roles.css`** — imports `semantic-colors.css` and defines the `--type-*` roles and their paired
   `--type-*-track` tokens, `--shadow-2`, the focus contract
   (`--focus-outline` / `--focus-outline-danger` / `--focus-w` /
   `--focus-offset`), `--link` / `--link-hover`, the `--info` alias, and the
   interaction roles (`--row-hover`, `--line-strong` / `--line-drag`,
   `--ring-hairline` / `--ring-hairline-strong`, `--accent-bar*`,
   `--control-fill` / `--control-fill-active` / `--control-fill-hover`,
   `--control-border*`, `--control-track`, `--field-on-overlay`,
   `--tone-line`, `--tone-tint`). Chromatic washes (`--tone-tint`,
   `--tone-line`, `--mention-fill`) mix in `oklab` for perceptual uniformity.
3. **`shadcn-bridge.css`** — the `@theme inline` block and
   `--background` / `--primary` / etc. aliases that shadcn/ui and Tailwind
   utilities consume. Utility names (`text-ink`, `border-hairline`,
   `rounded-md`, `text-sm`) stay stable so component markup never tracks
   token renames. Note shadcn's own `--accent` / `--ring` names are its
   aliases (highlighted row / outline color), which is why the selection
   family is named `--action`, not `--accent`. `--accent` points at
   `--control-fill-hover`, a translucent ink wash, never a fixed surface: menus
   paint on `--popover` (`--surface-3`), and a fixed plane matched it in light
   (white on white) and sank below it in dark. `--ring` points at
   `--signature`: a focused control must not ring in its own fill.

   `text-xs` maps to 12px. `text-sm`, `text-dense` and `text-base` share
   `--fs-2` (14px). `text-lg` and `text-xl` share `--fs-title` (16px).
   `text-2xl` maps to 22px and `text-3xl` and `text-4xl` to 28px.
   Both `font-semibold` and `font-bold` resolve to 600.

   The file has two halves with different rules. The **additive** colour
   aliases exist only if a component asks for them — Tailwind ships no default
   for `text-ink`, so an unused entry is dead and gets deleted. The **scale
   guards** (`--radius-*`, `--text-*`, `--spacing`) override stock Tailwind
   scales, so they are kept complete whether or not each step is used:
   deleting `--radius-xl` does not remove `rounded-xl`, it hands it back to
   Tailwind's 12px default, off the radius ramp. There is deliberately no
   named spacing scale — `p-sm` and `p-3` were the same 12px reached two ways,
   and the numeric scale is the one that maps 1:1 onto `--sp-N`.
4. **`base.css`** — html/body reset (root `font-size: 87.5%`, so 1rem =
   14px), the `:focus-visible` contract, `::selection` and the skip link, the
   base `--font-features` recipe, `--touch-target` (44px), the shared
   keyframes (`pulse-ring`, `blink`, `rise`), and the shared utilities
   (`.tnum`, `.code`, `.eyebrow`, `.tone-*`, `.rail-row`, `.ink-dim` /
   `.ink-strong`).

   `.tnum` and `.code` are deliberately two names, not one. `.tnum` gives
   tabular figures in the reading face — counts, timestamps, ratios, sizes.
   `.code` gives the mono face to literal strings the operator could type,
   paste, or diff — node ids, `@handles`, emails, workspace paths,
   credentials. Because `.code` supplies a family and weight rather than a full font role, a companion rule
   using the `font` shorthand resets it; those sites carry an explicit
   `.<class>.code` override.

**Naming rule:** component CSS only ever references a palette token
(`--surface-*`, `--ink-*`, `--line-*`, `--action*`,
`--ok/--warn/--err/--info`, `--live`, `--link-ink*`, `--code-*`, `--r-*`,
`--opacity-*`, `--sp-*`, `--control-h*`, `--card-h-*`, `--icon-*`,
`--avatar-*`, `--dot*`, `--measure*`, `--fs-*`, `--leading-*`, `--track-*`,
`--font-*`, `--z-*`, `--t-*`, `--rise*`, `--ease`, the shell widths) or a role
(`--type-*`, `--shadow-*`, `--focus-*`, `--link*`, and the interaction roles
above) — never a literal hex/`rgb()`/`hsl()`. New colours are mixed with
`color-mix(in srgb, var(--token) N%, transparent)`.

**No exceptions.** `web/.stylelintrc.json` grants exactly one file-level
override — `palette.css`, which originates colour by definition. Every other
stylesheet consumes tokens outright. `preferences.css`, `workspace-files.css`,
`a11y.css`, and `artifact.css` are **not** exceptions — they consume the
pinned `--dark-*` / `--light-*` / `--paper` tokens, which is exactly why those
tokens exist. `login.css` aliases the live register as local `--lg-*` names.

## Colors

Dark register / light register, matching `palette.css`:

| Token | Dark | Light | Role |
|---|---|---|---|
| `--surface-0` | `#101619` | `#f5f8f8` | canvas |
| `--surface-1` | `#191f23` | `#ffffff` | cards and panels |
| `--surface-2` | `#1e2429` | `#edf2f2` | inset fills and hover wells |
| `--surface-3` | `#252b30` | `#ffffff` | floating surfaces |
| `--surface-rail` | `#0c1114` | `#f5f8f8` | navigation rail |
| `--surface-list` | `#141a1e` | `#fafcfc` | list pane |
| `--surface-band` | `#1b2226` | `#f2f6f6` | group bands and Task board lane headers |
| `--ink-1` | `#f1f6f6` | `#192225` | headings and emphasis |
| `--ink-2` | `#d6dde6` | `#2c3645` | body |
| `--ink-3` | `#b8c2cf` | `#4b5563` | secondary labels and neutral notices |
| `--ink-4` | `#aeb9c7` | `#525d6b` | timestamps and metadata |
| `--line-1` | `color-mix(in srgb, var(--ink-1) 11%, transparent)` | `#dde3e9` | structural hairline |
| `--line-2` | `#1e2429` | `#eaeff4` | soft hairline |
| `--action` | `#f1f6f6` | `#192225` | primary action |
| `--action-hover` | `#ffffff` | `#313c40` | primary action hover |
| `--on-action` | `#101619` | `#ffffff` | primary action label |
| `--link-ink` | `#f1f6f6` | `#192225` | links |
| `--link-ink-strong` | `#ffffff` | `#000000` | link hover |
| `--brand-lead` | `#50d6c3` | `#006d68` | `--signature` (focus ring, active tabs/nav/filter, workflow selection, `@mentions`) |
| `--brand-lead-on-action` | `#006d68` | `#50d6c3` | mineral teal signature on an inverted `--action` plate |
| `--ok` | `#6be088` | `#1b6a27` | success (leaf green) |
| `--warn` | `#f2c95c` | `#8c4b04` | attention |
| `--warn-badge` | `#f2c95c` | `#854603` | attention text over 8% warning tint |
| `--err` | `#ff98a2` | `#ab1431` | failure and destructive intent |
| `--on-err` | `#1a0c10` | `#ffffff` | critical fill label |
| `--live` | `#7ab8ff` | `#1951ba` | live execution |
| `--ok-mark` | `#36bd63` | `#1d9645` | success chart/progress area mark |
| `--warn-mark` | `#d9a021` | `#d97706` | attention chart/progress area mark (hatched) |
| `--err-mark` | `#e53e50` | `#d12340` | failure chart/progress area mark |
| `--live-mark` | `#4c8ef7` | `#2563eb` | live chart/progress area mark |
| `--code-keyword` | `#ec9f7a` | `#9e3f1c` | syntax: keywords, built-ins, types |
| `--code-string` | `#b6d18a` | `#386016` | syntax: strings, regexps, quotes |
| `--code-number` | `#efc986` | `#855903` | syntax: numbers, literals, symbols |
| `--code-declaration` | `#96bff2` | `#1b4f8a` | syntax: function/class declarations |
| `--code-attribute` | `#78ded4` | `#116969` | syntax: attributes, properties, variables |
| `--tag-1` | `#f0a06c` | `#9c4b14` | tag `#` glyph: apricot |
| `--tag-2` | `#80a8f5` | `#2d55a6` | tag `#` glyph: cobalt |
| `--tag-3` | `#b0cf70` | `#4b6d1b` | tag `#` glyph: moss |
| `--tag-4` | `#d4b85e` | `#786210` | tag `#` glyph: ochre |
| `--tag-5` | `#dc8f72` | `#994a36` | tag `#` glyph: clay |
| `--tag-6` | `#e382a8` | `#a83666` | tag `#` glyph: rose |
| `--tag-7` | `#f7a4cb` | `#9e4478` | tag `#` glyph: blush |
| `--tag-8` | `#70bfe6` | `#1d6894` | tag `#` glyph: sky |
| `--elevation-shadow` | `rgba(0, 0, 0, 0.34)` | `rgba(16, 17, 20, 0.07)` | floating shadow color |
| `--scrim` | `rgba(0, 0, 0, 0.46)` | `rgba(16, 17, 20, 0.18)` | overlay scrim |
| `--scrim-nested` | `rgba(0, 0, 0, 0.26)` | `rgba(16, 17, 20, 0.10)` | nested overlay scrim |

### The surface ladder runs both ways

In **dark**, the canvas lifts through cards and inset fills to floating
surfaces. In **light**, the warm mineral-stone frame carries crisp white work
sheets and white floating surfaces. The inset fill remains below the card plane.
Floating chrome adds the shared shadow; cards use their existing surface and
edge.

Shell roles are explicit: the rail is blue-grey, the list pane lies between
the rail and the canvas in each register, and group bands use their own role.
Do not infer shell ordering from the generic surface indices.

### Contrast floors

`paletteTokens.test.ts` checks every text and status tier against content and
navigation planes in both themes. It also composites the colors a person
actually sees:

- Field borders mix `--ink-1` into transparency using
  `--field-border-strength` (42% dark, 54% light), with 16 percentage points
  added on hover. Each resulting boundary clears 3:1 against its background.
- Semantic badges tint their background by 8%. Their foreground clears 4.5:1
  both on plain rows and over the selection wash (`--action-soft`: 8% dark,
  9% light). `--info` remains an alias of `--ink-3`.
- Status hues retain their meanings after contrast tuning: green leads in
  `--ok`, red in `--err`, and gold descends r > g > b.

The **pinned group** (`--dark-canvas`, `--dark-surface`, `--dark-ink`,
`--dark-line`, `--dark-action`, `--light-canvas`, `--light-action`) mirrors the
live registers for theme-independent chrome. `--paper` stays white for
print-like document previews. Add a pin only with a caller. Tests check each
pinned token against its live counterpart.

Artifact chips are **monochrome** — kind is carried by the icon and the mono
kind label, not by hue. File format icons (`FileFormatIcon.tsx`) keep their
official third-party format colors as a documented recognition carve-out.

### The accent scope rule

Ink chooses, hue reports, and the two never trade places:

| ink (`--action`) | signature (`--signature` / `--brand-lead`) | blue (`--live`) |
|---|---|---|
| the primary action fill (default `Button`, one per view) | focus ring (`--focus-outline`) | composer running indicator |
| selection wash (`--action-soft`) | active navigation, tab underline, active filter pill, and workflow selection ring | task + backlog running rows |
| checked checkbox / radio / switch, current pager page | inline `@agent` mentions (`--mention-ink`), usage/data accent | agent stream activity, busy header |
| | | thread pulse, streaming rail node, active run tab mark |
| | | status pill on a running agent/node (TonePill `live`), the running status icon, running row accents |

The other hues are meanings too: `--warn` gold is a person needed (a question,
a check, a stopped gate), `--err` crimson a failure, `--ok` green done. The
task status icon keeps those states apart by shape as well as hue: running is
a half fill that breathes, waiting on a person is a still centre dot.
Blocked uses a barred ring; Cancelled uses a slashed ring.

Task status uses the same `TaskStatusIcon` in thread lists and headers,
task lists and boards, status menus, records and lifecycle history. Running
is blue (`--live`); Review and Awaiting input are amber (`--warn`); Blocked
is crimson (`--err`); Completed is green (`--ok`). Backlog, Ready, Queued
and Cancelled use neutral ink. A held task keeps its workflow stage in the
label and board lane, while its icon shows its current Blocked or Awaiting
input status. Empty status filters are neutral and do not animate.

Automation filters, list rows and detail badges share `RoutineStateIcon`:
Running is blue, Due is amber, and Scheduled, Listening and On demand use
neutral ink; Paused is muted. Automation occurrences shown in thread lists
use their task lifecycle status. Review notifications and next-step panels
use the same amber attention tone as the task's status icon.

**`--live` means "an agent is working on this right now", and nothing else.**
It is an ink, a mark, a hairline, or a ring — never a fill or a wash. It may
be static where it labels a running thing (the running status icon, a
running row's accent, a "Busy" badge, the running composer's hairline, the
dashboard's running count). Passive presence (online dot, idle node, login
readiness) stays neutral — a `--t-pulse-calm` loop never takes `--live`. The
tab icon uses blue only during a run.

**Every live dot shares the same halo.** State marks, running dots, avatar
presence, and the dashboard's running count wear a calm, still hairline
`--live` ring (`opacity: 0.4; transform: scale(1.6)`) so working state is
told by shape as well as hue without competing pulsing loops across a busy
workspace. The thread-rail pip omits the outer halo because its subline is
`overflow: hidden` and would slice the ring. Larger live objects (the
transcript rail node and team handoff cue) keep `pulse-ring` at `--t-pulse`.

"Hue for meaning" is a claim about **meaning**, not pigment. The carve-outs, all
deliberate — a reader who takes the rule literally will file them as bugs:

- **Link ink is wayfinding, not decoration**: anchors in prose (`--link`) are
  ink, told apart by their underline — never a fill, a status, or a hue.
- **Orbit has its own colors.** The UI uses Mineral Teal (`--signature`) for
  the focus ring (`--focus-outline`), active navigation/tab/filter indicators,
  and the workflow selection ring (`workflow-progress.css`). It is never a
  primary button fill, a prose link, or a status colour. List-row selection
  stays on the achromatic `--action-soft` wash (`--accent-bar` is achromatic
  `--ink-1`, and `.rail-row` paints no bar). Addressed **@agent mentions** use
  `--mention-ink` and `--mention-ink-hover`, derived from the signature and
  primary ink, with no background. `RelayMark` inside working UI (transcript
  phase separators, generic empty states) keeps the default ink tone.
- **Identity marks are neutral.** Agents and teams render as neutral class
  glyphs (`IdentityMark.tsx`) — no procedural per-name hues. Identity is
  carried by glyph shape, never *what is happening*.
- **Syntax highlighting is a reading aid.** The five `--code-*` roles are the
  one place hue carries structure rather than meaning; they never appear
  outside a `code.hljs` block.
- **Login is a marketing surface.** It follows the saved theme (the layout's
  theme script sets `data-theme` before first paint; `login.css` aliases the
  live register as `--lg-*`). Its primary CTA (`.login-submit`) is the
  default Button, unrepainted — the same `--action` plate as the app. The
  screen sets its field labels, error line, and footer meta
  in the mono face — a deliberate skin; everywhere else mono is technical
  text only.
- **Empty states remain still.** They share type, spacing, and an optional
  identity mark. There is no decorative ambient animation token.

Any **further** source of colour is a bug.

Because every `--live` surface also pulses and is accompanied by an elapsed
timer and status copy, colour is never the sole channel (WCAG 1.4.1). Motion
is part of that encoding, so `prefers-reduced-motion` needs checking whenever a
liveness surface changes.

## Typography

**One sans** carries every role. **Bricolage Grotesque** (`--font-sans`, variable
400–700) sets
titles, navigation, buttons and conversation text; `--font-display` is the same
stack, so the display tier is a size and weight decision, not a face decision.
**IBM Plex Mono** (`--font-mono`, Regular 400) carries code, terminal output,
commands and logs. Both are vendored as Latin-subset WOFF2 under
`web/src/app/fonts/` with their licenses (`OFL-BricolageGrotesque.txt`,
`OFL-IBMPlexMono.txt`) and load through `next/font/local` with `font-display: swap`.

`--font-sans` is `Bricolage Grotesque`, then Latin-only fallbacks (`Arial, "Helvetica
Neue"`), then `--font-cjk`, then `system-ui, sans-serif` and the color-emoji
faces — keeping `--font-cjk` ahead of `system-ui` prevents macOS/iOS from
resolving CJK via OS locale instead of `<html lang>`. `--font-mono` is `IBM Plex
Mono, ui-monospace, "SF Mono", Menlo, Consolas, …`, then `--font-cjk`, then
`monospace`. `--font-cjk` is the Simplified set by default (`"PingFang SC"`,
`"Hiragino Sans GB"`, `"Microsoft YaHei UI"`, `"Microsoft YaHei"`, `"Noto Sans
SC"`) and the Traditional set under `html:lang(zh-TW)`, `zh-Hant`, `zh-HK`, and
`zh-MO` (`"PingFang TC"`, `"Microsoft JhengHei UI"`, `"Microsoft JhengHei"`,
`"Noto Sans TC"`). The language switch keeps `<html lang>` current, so Han
takes the right regional forms. Times, token counts and table figures stay in
the interface face with tabular numerals (`.tnum`, `tabular-nums`).

The workspace and admin console share one type scale across viewport sizes,
pointer types and themes. At 821px and above with a fine primary pointer,
`tokens/desktop.css` adjusts spacing and tracking. Sizes below assume a
16px browser default.

| Use | Size / line | Weight |
|---|---|---|
| Page title | 22 / 30 | 600 |
| Panel title, task detail title | 16 / 24 | 600 |
| Saved Agent personality and document text | 16 / 28 | 400 |
| Agent conversation | 15 / 24 | 400 |
| Navigation, task lists, tables, forms, guidance | 14 / 22 | 400 text, 500 labels and buttons |
| Timestamps, status meta | 12 / 18 | 400 |
| Code, commands, logs | 13 / 20 | 400 |

The policy pages load the same vendored Bricolage Grotesque from `/bricolage-grotesque.woff2`.
The static export embeds it in `/offline.html` so the cached page works without a network request.

English desktop labels and names use −0.01em tracking. Chinese keeps
zero tracking and uses 1.7 line height for interface text and 1.78 for transcripts.
Expanded desktop navigation leaves 8px between icon and label.
The role specifications below describe the base scale.

The display face is chosen by **content origin, not by size**: a fixed UI noun
(Threads, Backlog, a drawer title) takes the display tier, while
a string written by a person or an agent takes its calmer content sibling —
the source system's editorial-subhead move, where a lighter weight at a display size
introduces visual rest.

| Role | Spec | Paired track | Use |
|---|---|---|---|
| `--type-display` | 600 28/1.17 | `--track-display` (−0.02em) | hero headline (login), admin metric values |
| `--type-page` | 600 22/30 | `--track-display` (−0.02em) | page h1 — one rung above the 16px h2 |
| `--type-title` | 600 16/24 | `--track-title` (−0.015em) | fixed-noun h2: rail titles, section headers, drawer and dialog titles |
| `--type-heading` | 600 16/24 | `--track-title` | section heads, list labels |
| `--type-title-content` | 600 16/24 | `--track-title` (−0.015em) | titles whose text comes from a user or agent |
| `--type-transcript` | 400 15/24 | `--track-body` (0) | agent answers, user turns and drafts |
| `--type-body` | 400 14/22 | `--track-body` (0) | interface text and inputs |
| `--type-name` | 500 14/22 | `--track-body` (0) | the identity of the thing a row or card is about — leads by `--ink-1` against `--ink-3` meta, not by weight |
| `--type-body-sm` | 400 14/22 | `--track-body-sm` (0) | supporting text, captions |
| `--type-label` | 500 14/22 | `--track-body-sm` (0) | chrome labels, nav, metadata |
| `--type-label-strong` | 600 14/22 | `--track-body-sm` (0) | bold chrome (scarce emphasis) |
| `--type-micro` | 500 12/18 | `--track-0` | structural group labels (lane, band, field) in **sentence case** — separated from `--type-label` by dimmer ink and line box, not weight or case |
| `--type-meta` | 400 12/18 | `--track-body-sm` (0) | sentence-case row meta, eyebrows, kickers |
| `--type-number` | 500 22/1.25 | `--track-display` (−0.02em) | metrics |
| `--type-code` | 400 13/20 | `--track-0` | commands, logs, IDs |

**Heading ladders.** Chrome headings map one size per level: page h1 =
`--type-page` (22/30, 600); every fixed-noun h2 — list rails (thread list,
rosters, `.sec-rail`), section headers, drawers, dialogs — = `--type-title`
(16/24, 600); section head h3 = `--type-heading` (16/24, 600). Record titles
(user/agent-authored) take `--type-title-content` (16/24, 600, in the sans
stack). Content headings
(`.md-body`, `.doc-prose`) use the reading hierarchy: h1/h2 16/600, h3 14/600, h4/h5 14/500,
and h6 14/500 italic. Weight and emphasis distinguish the shared sizes.

**Every role ships a paired `--type-<role>-track`.** The `font:` shorthand
cannot carry `letter-spacing`, so a role applied as `font: var(--type-title)`
silently loses its tracking unless the call site remembers a second
declaration — pairing the tokens by name makes the omission greppable. Every
call site pairs them, even where the track is 0, so a role nested in a
display-tier parent never inherits −0.03em; `typographyTokens.test.ts` enforces
the pairing on display-tier rules. A role may take a different
`--leading-*` token at its call site (looser prose in a caption-sized box);
it may not take a different size or weight — that is a different role.

**Reading text sets solid; display tightens.** Bricolage Grotesque and the platform
fallbacks carry per-size tracking of their own, so the reading tracks
(`--track-body`, `--track-body-sm`) are 0. The display tier takes
`--track-display` −0.02em (~0.56px at 28px) and 16px titles take
`--track-title` −0.015em so geometric headings settle without crowding.
`--track-caps` 0.03em is read only by short codes that are not translated
copy — the login skin's mono labels and the language badge's locale codes
(`.pref-lang-badge`); group labels went sentence case (2026-10-09), and `.eyebrow` /
`.page-header-kicker` must stay sentence case because they carry arbitrary
translated copy (`typographyTokens.test.ts` pins that). Under
`html:lang(zh-CN)` every track is 0. The tokens stay explicit so a
role's tracking is decided in `roles.css`, once.

**No stylistic set is switched on.** Faces assign `ss01`/`ss02`
differently (on San Francisco they
redraw the 6, 9 and 4), so `--font-features` is default kerning only. It stays a token because
`font-feature-settings` replaces rather than adds: a rule that wants tabular
figures writes `var(--font-features), "tnum" 1`.

**Italic is synthesized, weight never is.** Bricolage Grotesque and IBM Plex Mono
ship no italic, so the root sets `font-synthesis-weight: none` but leaves
`font-synthesis-style: auto`: emphasis, blockquotes, and code comments slant,
while code stays at IBM Plex Mono's one shipped weight (400). A blanket
`font-synthesis: none` renders every italic upright.

Bricolage Grotesque uses 400 for reading, 500 for names, labels and controls, and 600
for titles, headings, display and emphasis. The root uses 87.5% of the
browser default so the rem scale follows user preferences.

The base sans scale is **12 / 14 / 15 / 16 / 22 / 28px**. Document subheadings
use 18px. The landing hero scales between 22 and 36px. Code stays at 13px
in IBM Plex Mono. Consecutive transcript paragraphs have a 12px gap on
desktop and 20px on the base scale. Inline code
uses a light control wash with 4px horizontal padding. Document previews
retain their own 16px paragraph spacing and code treatment.

**`--track-display` must be applied to every display-tier rule** — via the
role's paired track token or directly. Display-tier means *two* shapes, and
both are swept by the test:

1. rules using a `--type-display` / `title` / `heading` / `number` role, and
2. rules that opt into `font-family: var(--font-display)` by hand.

A second `letter-spacing` in the same rule silently overrides the first, so
the sweep requires exactly one correct declaration per display-tier rule,
and a role rule must name its *own* paired token (`--type-title-track`, not
`--track-display`).

**CJK:** Relay ships English, Simplified Chinese, and Traditional Chinese. `html:lang(zh-CN)` and `html:lang(zh-TW)` do
not fork the sans stack — Latin sets in the platform UI face and Han falls
through to the Simplified Chinese faces named in the root stack, which also
covers agent-authored Chinese inside an English UI. The locale block changes
metrics: every track is pinned to 0 because Han glyphs are square and must
never be tightened, and reading leading loosens to 1.7/1.8/1.9. Only the mono
stack differs: `zh-TW` falls back to the TC faces. The `zh-TW` catalogue is
generated from `zh-CN` (OpenCC `cn`→`twp`) and kept key-for-key equal by
`web/tests/zhTwCatalogue.test.ts`; the landing screenshots reuse the `-zh-CN`
cuts until Traditional ones are shot.

Bricolage Grotesque (`BricolageGrotesque-Variable-Latin.woff2`, wght 400–700) and IBM Plex Mono
(`IBMPlexMono-Regular-Latin.woff2`, Regular 400) are vendored as **latin**
subsets under `web/src/app/fonts/` with their licenses, loaded by
`app/layout.tsx` as `--font-app-sans` and `--font-app-mono`. Han glyphs fall
through to `--font-cjk`, which follows `<html lang>`.

## Geometry, elevation, motion

- **Radii:** `--r-1` 4px for micro details; `--r-2` 6px for controls,
  tabs, and badges (stepping to 8px on coarse-pointer phones); `--r-3` 10px for
  cards, drawers, dialogs, and panels; `--r-sheet` 18px for mobile bottom
  sheets (giving concentric `calc(var(--r-sheet) - var(--sp-2))` = 10px corners
  on action-sheet rows). `--r-full` is 9999px for actual circles/capsules.
  `--r-pill` (also 9999px) is the marketing CTA capsule — the landing page's
  `.landing-button`, as eveland.ai draws it — and never an app control; a
  `Button` keeps `--r-2`. Tailwind's larger radius names clamp to `--r-3`, and
  the bare `rounded` is pinned to `--r-1`; they do not introduce additional
  geometry. The composer's input well uses the same container corner
  (`--composer-radius` = `--r-3`), reused as the awaiting-input dock's inset;
  do not multiply the radius scale.
- **Spacing:** 4px base — `--sp-1` 4 · `--sp-2` 8 · `--sp-3` 12 · `--sp-4`
  16 · `--sp-5` 20 · `--sp-6` 24 · `--sp-7` 32 · `--sp-8` 48. The scale stops
  there: the source system's 64/80px section rungs shipped with no call site
  and were removed. Below
  the base sit exactly two micro steps, `--sp-0-5` 2 and `--sp-1-5` 6, for
  glyph-tight pairs (dot ↔ label, icon ↔ text, stacked meta lines). They are
  the only sanctioned sub-4px gaps (`--sp-hairline` 0.5px is a hairline
  width, never a gap). Tailwind's numeric scale is pinned to `--sp-1`, so
  `p-3` is exactly `--sp-3`; the only legal half-steps are `.5` and `1.5`.
  Vendored registry code (`components/reui`) keeps upstream half-steps and is
  lint-exempt; Relay-authored markup follows the rule.
  `--sp-row` (16px, compact 12px via `[data-density="compact"]`) sets row
  rhythm; `--page-gutter` (32px desktop, 16px at ≤ 820px) insets page chrome.
  Safe-area insets (`--safe-top`, `--safe-right`, `--safe-bottom`,
  `--safe-left`) and `--tabbar-h` (50px) live at `:root` in `dimensions.css`.
- **Control heights:** a compact desktop ladder — `--control-h-2xs` 24 ·
  `--control-h-xs` 28 · `--control-h-sm` 32 · `--control-h` **36** ·
  `--control-h-lg` 40px. Pick by what the control sits in (inline glyph →
  dense row chrome → standalone compact → field/primary → hero pair); a
  height off the ladder means the control is mis-classified. Coarse pointers
  raise every interactive element to `--touch-target` 44px (`a11y.css`).
- **Density** uses `[data-density="compact"]` on dense containers to reduce
  `--sp-row` from 12px to 8px on desktop and 16px to 12px on the base scale.
  Density changes preserve the active font size. Compact tiles use 116px. Chinese layouts keep their looser leading and 144px tiles.
- **Atom sizes:** status dots `--dot-sm` 6 (in a chip) · `--dot` 8 (a row's
  pip) · `--dot-lg` 10 (presence on an avatar); avatars `--avatar-xs`…`3xl`
  (20–80px); CSS-drawn glyphs `--icon-*`, mirrored by `ICON` in
  `components/icons.tsx`; record cards `--card-h-*`. `dimensionScales.test.ts`
  holds each to its scale.
- **Opacity:** a state scale only — `--opacity-disabled` 0.6,
  `--opacity-dormant` 0.55, `--opacity-ghost` 0.45, `--opacity-mark` 0.8,
  `--opacity-underlay` 0.92, and `--opacity-pressed` 0.6 for coarse-pointer
  touch press dimming. Opacity never dims text: a quieter label is an
  `--ink-*` tier (`paletteTokens.test.ts` fails a rule that sets `color` and
  opacity < 1).
- **Elevation:** ordinary cards stay flat, separated by surface and edge.
  Floating dialogs, drawers, menus, tooltips and toasts share `--shadow-2`:
  a 0.5px `--line-1` ring plus a 12px-offset, 32px-blur shadow colored by
  `--elevation-shadow` in each theme. Do not introduce component-specific
  shadow recipes. Inset rings remain appropriate for hairlines and selection
  marks. The landing page's sticky nav keeps its existing `backdrop-filter`.
- **Focus:** `--focus-outline` — a 2px solid **`--signature` (`--brand-lead`)** ring at a 2px
  offset (WCAG 1.4.11), drawn with `outline`, **not** `box-shadow`, so no
  ancestor's `overflow: hidden` can clip it and forced-colors mode preserves
  it. Using `--signature` rather than `--action` keeps a focused primary button
  visibly distinct from its own plate; `--signature` clears 4.3:1 on every solid
  plane in both registers. Destructive controls take
  `--focus-outline-danger`, which differs by **both** colour (`--err`) and
  shape (dashed) — the stroke style is the half that survives forced-colors
  mode, where the hue is dropped. A field inside a composite control (search
  box with a clear button, the composer well) suppresses its own ring and the
  wrapper draws the same outline on `:focus-within` — one ring per control,
  never two, and never an accent border inside it. The composer well is the one
  exception: its caret is the focus cue, so the well darkens its own border to
  `--ink-4` instead of ringing (a 2px ring on its 20px corner read as an
  error); its footer pickers still ring normally.
- **Measure:** the reading-column cap, in `ch` — `--measure-tight` 34
  (captions, empty-state lines), `--measure` 48 (the default),
  `--measure-wide` 72 (long-form agent prose). Anything narrower is a layout
  width, not a measure: give it px and a reason.
- **Z layers:** three tiers, all with consumers — `--z-drawer` 30 ·
  `--z-dialog` 300 · `--z-float` 400. Menus, selects, popovers, tooltips and
  drag ghosts all sit on `--z-float`, above dialogs, because anchored chrome
  must float over the surface it was opened from. There is deliberately no
  `popover` tier below `drawer`. Two derived layers sit on these: stacked
  drawers add their depth to `--z-drawer` (`Drawer.tsx`), and the toast
  viewport sits at `--z-dialog` + 1 so a notice is never hidden by the dialog
  that caused it. Bare `z-index: 1/2/3` (Tailwind `z-10` in primitives) orders
  siblings inside an already-positioned component and must not be promoted
  to tokens.
- **Motion:** `--ease` `cubic-bezier(0, 0, 0.2, 1)` (ease-out); `--t-fast`
  150ms, `--t-slow` 250ms; mobile bottom sheets use `--ease-sheet`
  `cubic-bezier(0.32, 0.72, 0, 1)` at `--t-sheet` 300ms for smooth native
  deceleration. No spring, no overshoot.
  Tailwind's default transition timing and duration are pinned to `--ease`
  / `--t-fast` in `shadcn-bridge.css`, so a bare `transition` utility obeys
  them. Two loops are deliberately not eased: spinners rotate `linear` and
  the caret blinks in `steps()`.
  A theme switch is not a transition: `applyTheme` holds
  `html.theme-switching` for two frames, which turns transitions off so the
  page switches instead of cross-fading.
- **Ambient loops:** `--t-pulse` 2.4s for active work (streaming agent,
  running task, busy header) and `--t-pulse-calm` 3.6s for passive presence
  (online dot, idle node) — the same liveness reads at the same tempo
  everywhere, at about a resting breath rather than a heartbeat. Loops that
  come back use `--ease-breathe` (symmetric in-out), not the ease-out `--ease`. `--t-tick` 1s is the mechanical cadence: a spinner rotating, a
  caret blinking. Never hand-pick a loop duration.
- **Other durations:** `--t-draw` 1.1s for content that renders itself over
  real time; `--t-stagger` 40ms as the base step for reveal ladders,
  multiplied at the call site (the list skeleton staggers its rows by it). Delays are expressed against `--t-stagger`,
  never as literals — `designGrid.test.ts` enforces it.
- **Entrances:** one shared `rise` keyframe (`tokens/base.css`) — fade plus
  a translateY read from `--rise-from`. Two travel tiers: `--rise-sm` 4px
  for rows inside a scroller, `--rise` 8px (the default) for panes and
  views.
- **Keyframes:** `live-ring` (every live dot), `pulse-ring` (larger live
  objects and passive presence, tinted via `--pulse-color`), `blink` (glyphs
  that fade in place, and every loading skeleton), `breathe` (a live pip with no room for a ring — the
  thread rail — draws in and fills back out), and `rise` live once in
  `base.css`; `rise` on an empty state is reserved for the new-thread
  welcome, whose pieces arrive once;
  `spin` (`pills.css`, the `.spin` class) and the `overlay-*` fade/panel set
  (`overlay.css`) are the other shared sets, and the anchored tooltip/menu
  entrances in `base.css` are the one local carve-out. Do not hand-roll a
  second ring, fade, or entrance keyframe.
- **Loading:** a list loads as its own shape — `ListSkeleton.tsx`
  (`styles/list-skeleton.css`) draws a pip, a title bar, and a meta bar per
  row on the real row grid, breathing on the opacity `blink` keyframe at
  `--t-pulse` and staggered down the list by `--t-stagger`.
  `.workspace-skeleton` breathes the same way; nothing shimmers.

## Marginalia

The landing and login pages show the Orbit mark without a watermark.

Empty states carry no decorative layer — no dashed construction plate, no crop
ticks, no corner doodles, no bled watermark glyph, no decorative ring. A zero-data
surface is a moment where the product has nothing to show; dressing it up
reads as apology. They are composed from type, spacing, and one optional mark
tile (`.relay-empty-avatar` in `empty-state.css`), shared by the centered
`RelayEmptyState` and the board and transcript variants.

## Do's and Don'ts

### Do
- Use the default `Button` (the ink `--action` plate via `--primary`) for the
  primary action, one per view; step every other button beside it down to
  `outline` or `ghost`.
- Use `--action` for checked controls and the current page, and pair an action
  fill with `--on-action`; use `--signature` for focus rings and the workflow
  selection ring.
- Use `--action-soft` for selected rows and active navigation — it is the whole
  of the selected state; where the surface offers a checkbox, the checked box
  is the row's mark.
- Give buttons, tab chips, and badges `--r-2`; reserve `--r-full` for
  actual circles and capsules, and `--r-pill` for marketing CTAs.
- Carry status as dots/borders/text on the semantic tones; use `--info` for
  status without alarm.
- Use `--live` only for work happening right now, and only where `--t-pulse`
  is used — see the scope rule under Colors.
- Pair `--live` with motion and text, never colour alone.
- Use `--link` for anchors and underline the anchor; `--measure*` for reading
  columns.
- Set type with a role — `font: var(--type-*)` plus its paired
  `letter-spacing: var(--type-*-track)` — at every site, even where the
  paired track is 0; the declaration is the contract. A one-off size reads a
  `--fs-*` rung, never a px/rem literal.
- Size controls from the `--control-h*` ladder (or the `Button` /
  `SelectTrigger` `size` prop), dots from `--dot*`, avatars from `--avatar-*`.
- Make quieter text a lower `--ink-*` tier; disable a whole control with
  `--opacity-disabled`, not a dedicated hex.
- Separate surfaces with fills and hairlines; floating chrome adds a ring, not blur.
- Add new raw colors to `palette.css` and new roles to `roles.css` — never
  inline a colour in a component file (`npm run lint:css -w web` enforces).
- Time transitions with `--t-fast` / `--t-slow` and `--ease`, loops with
  `--t-pulse` / `--t-pulse-calm` / `--t-tick`, delays as multiples of
  `--t-stagger`; layer with `--z-drawer` / `--z-dialog` / `--z-float`.
- Reuse a registered breakpoint tier (`dimensions.css` registry, `lib/breakpoints.ts`
  in JS) and add a registry row in the same change as any new query.

### Don't
- Don't use a status colour as an action, or give a control, link, or status
  a hue to look branded.
- Don't put a second filled primary button in a view, or make a selected row
  a solid fill, or give it a leading bar — selection is the soft
  `--action-soft` wash alone, and the checked box is the row's mark where the
  surface has one.
- Don't introduce a hue without a meaning. Ink is the action, selection, and
  wayfinding; Mineral Teal (`--signature`) is focus, active navigation/tabs,
  and inline `@agent` mentions; blue is liveness, gold a person needed,
  crimson a failure, green done; Orbit colors belong to the mark.
- Don't give app controls pill corners (`--r-full` / `--r-pill` /
  `rounded-full`) or introduce radii beyond the 8/12/16px ladder.
- Don't set text or dots in a status tone taken straight from the source
  system's badge palette — those are *fill* values (success `#31a24c` measures 3.1:1
  on white, warning `#f7b928` 1.8:1). The tokens here are already the
  text-safe tuning; use them.
- Don't paint shaded section bands over the canvas — the page is one sheet.
- Don't fill backgrounds with status colours. The documented exceptions are
  the destructive hover inversion (and the destructive menu item's 10% `--err`
  highlight), the fleet-health bar segments and the dashboard's completed/failed chart series, the 16% diff-row washes, the 8%
  tone tints on `Badge`'s status variants (text stays the AA tone), and the
  composer mention token's `--warn` hatch for an unavailable agent.
- Don't add elevation: no offset or blurred shadow beyond `--shadow-2`'s
  shared edge and soft-shadow recipe (inset selection rings remain fine).
- Don't tint agent avatars with vendor brand colours — glyph shape carries
  identity.
- Don't add overshoot or extra easing curves — there is exactly one ease
  (plus `linear` spinners and the `steps()` caret).
- Don't colour artifact chips by kind — icon + label only.
- Don't paint a focus ring as a `box-shadow` — it is an `outline`, so it
  survives clipping ancestors and forced-colors mode.
- Don't hand-write a `ch` width for prose; reach for the `--measure*` tier.
- Don't add a size step off the `--fs-*` ladder, or a height off the
  `--control-h*` ladder — separate by weight or ink instead.
- Don't force `text-transform: uppercase` on translated copy — group labels,
  eyebrows, and kickers are sentence case (Han has no case to transform).
- Don't hand-pick a duration, delay, or `z-index` app layer; local `z-index:
  1/2/3` between siblings is the only literal allowed.
- Don't declare `font-weight: 700` or `800` — the Relay product ladder
  deliberately stops at 600 even though Bricolage Grotesque exposes 700.

## Shell dimensions

| Token | Value | Use |
|---|---|---|
| `--sidenav-w` | 72px | Collapsed left rail |
| `--sidenav-w-open` | 228px | Expanded left rail |
| `--thread-w` | 360px | Conversation list pane (floor `--thread-w-min` 240px) |
| `--space-w` | 384px | Thread space panel (floor `--space-w-min` 288px) |
| `--chat-w-min` | `min(420px, 48vw)` | Transcript floor |
| `--thread-measure` | 880px | Transcript/composer column cap, gutters included |
| `--header-h` | 52px | Shared page/pane header row (`.page-header`, thread space header) |
| `--page-gutter` | 32px (24px ≤ 820px) | Inline inset for page chrome |

Each resizable column is a floor (`-min`), a preferred width, and a viewport
cap (`-cap`, e.g. 18vw / 26vw / 30vw); the floors mirror the drag clamps in
`lib/{sidenav,threadList,threadSpace}.ts`, and `shellColumns.test.ts` fails
if either side moves alone.

## Responsive behaviour

Relay's breakpoint registry lives in a comment in `dimensions.css` —
custom properties cannot drive `@media`, so that list is the only registry
there is, and it must be updated when a query is added. The app-wide tiers are
**820px** (mobile — the only phone tier, mirrored in JS as
`OVERLAY_TAKEOVER_QUERY` in `lib/breakpoints.ts`) and **1040px** (tablet);
everything else is a component tier (480 narrow phone and container ·
640 compact panes and container · 768 container only · 900 dashboard/backlog
medium, and where the space panel becomes an overlay · 1100 multi-pane →
single pane · 1200 dashboard widest, the narrowest four-column shell).
`designGrid.test.ts` checks the
registry in both directions across `@media` and `@container`: a query with no
row fails, and a row with no query fails. Two rules of thumb: a new query
reuses a tier above rather than inventing a neighbour, and one component gets
one breakpoint.

The source system's own tiers are marketing-page tiers (< 480 · 480–767 ·
768–1023 · 1024–1359 · ≥ 1360) and its collapsing rules are about heroes,
feature grids, and a PDP purchase rail Relay does not have. What carries over
is the *behaviour*: multi-column layouts collapse toward one column, side rails
become sticky bottom chrome, and display type steps down the ladder rather than
scaling continuously.

**Touch targets.** Desktop controls stay on the compact 24–40px ladder
(`--control-h` 36px). Under `@media (pointer: coarse)`, `a11y.css` raises
every interactive element — matched by tag, ARIA role, and `data-slot`, a
denylist rather than an allowlist — to `min-height: var(--touch-target)`
(44px), gives square icon buttons the floor on both axes, and sets form
fields to 16px so iOS does not zoom on focus. Opting a control out takes an
explicit entry in that file's exceptions block.

**Pull to refresh.** On phones with a coarse pointer, pull down from the
top of a Thread or Task list and release to fetch the latest records.
The list keeps its filters and pagination and shows an indicator while
the request runs. If the request fails, pull again to retry.


## Data visualization

Charts draw volume from the `--tag-*` data palette (`--series-1..3` on
`.adm-dash`), never `--action`, `--link-ink`, `--live`, or `--brand-lead`:
an action-ink chart fill reads as "click me". The token-usage chart stacks
fresh tokens — cache writes at the base (`--series-3`, kept quiet), input
(`--series-2`), output on top (`--series-1`, the product of the work). Cache
reads are not charted, matching the fresh-token headline. Each segment carries
a `--surface-1` hairline stroke so neighbouring segments never merge into one
band.

Outcomes keep their status tones so one meaning wears one colour per page:
completed threads `--ok`, failed `--err` — the same green the fleet card's
"ready" uses, rather than a second, data-palette green beside it.

Fleet-health bars double-encode: the ink ramp alone cannot separate five
values in an 8px bar, so each segment's fill is its tone — running `--live`,
failed `--err`, stale a `--warn` hatch, ready `--ok`, unknown `--ink-4` — a
deliberate data-viz use of saturated status fills. `--live` also
marks the running node count, so the card's accent density is a utilisation
readout: live-carrying elements when work is in flight, none when idle.

---

## Shared component contracts

- Slotted primitives own their border, fill, disabled, focus, and invalid
  states. Native element resets must exclude all `data-slot` controls; the
  `relay` layer follows Tailwind utilities and otherwise overrides them.
- Text fields, including overlay inputs, use `--field-border` and
  `--field-border-hover`; the quieter `--control-border` belongs to outline
  buttons. Overlay field fills use `--field-on-overlay`; structural hairlines
  are not field boundaries. Error borders remain `--err`.
- Date triggers and numeric inputs share the text-growth floor with Input
  and Select. Numeric groups keep a minimum height and grow with their input;
  the group owns the border and keyboard outline, including invalid and
  forced-color states. Coarse pointers use the shared touch and type floors.
- Floating shells (selects, menus and submenus, popovers, tooltips) use
  `--r-3` (10px / `rounded-lg`) and the shared `--shadow-2` edge and soft shadow.
  Menus and selects inset rows by `--sp-1` (4px); rows use `--r-2` (6px)
  so their corners follow the shell. Phone action sheets keep an 8px inset
  with 10px row corners and 44px touch targets. Select groups add no second inset.
  Triggers retain the `--r-2` control radius.
- `--tone-line` resolves on each element and pseudo-element from its local
  `--tone`. Defining this composite only on the root would freeze the neutral
  fallback before a badge or alert supplies its tone.
- Ordinary disabled controls use `--opacity-disabled` (0.6). Filled primary
  and destructive buttons retain their explicit full-opacity disabled fills.
- Switches retain a 36×20px track on both pointer types, with a pseudo-element
  providing a 44px target. Touch sizing must not enlarge the visible track.
- Badge size is explicit: default uses `--chip-h` (24px), `--r-2` and 8px
  inline padding; compact uses `--chip-h-compact` (20px), `--r-1` and 6px
  inline padding. Both use 12px/500 labels. Offline uses compact for title
  lines; surface styles own tone, not size. At 24px height, the default
  12px corners form rounded endcaps; compact corners stay at 8px.
- Badge text uses a shrinking, ellipsized label; icons and status marks retain
  an independent fixed size. Use `BadgeLabel` for structured text children.
  Member cards show the Lead label; compact lead marks use a keyboard-accessible
  Tooltip. Existing detail groups may wrap their badges onto another line.
- Avatar presence separators use `--agent-pip-surface`, supplied by the host
  surface (including selected rows and highlighted menus), with canvas fallback.
- Toast stack geometry belongs to Toast; its appearance uses `--shadow-2`,
  `--ease`, `--t-slow` for movement/opacity and `--t-fast` for height.

| Control size | Token | Height | Button | SelectTrigger |
| --- | --- | --- | --- | --- |
| Inline | `--control-h-2xs` | 24px | `xs`, `icon-xs` | — |
| Dense row | `--control-h-xs` | 28px | `dense`, `icon-dense` | — |
| Small standalone | `--control-h-sm` | 32px | `sm`, `icon-sm` | `sm` |
| Default | `--control-h` | 36px | `default`, `icon`, `cta` | `default` |
| Large | `--control-h-lg` | 40px | `lg`, `icon-lg` | — |

Button labels are 14px/500 (`text-sm font-medium`) at every size. Height and
padding separate the tiers. `dimensionScales.test.ts` keeps the primitive's
sizes on the ladder. Touch controls increase to the shared target floor;
compact visual controls use separate hit areas. Do not change row density as
a side effect of aligning API names.

### Agent turn

The transcript renders one agent turn as a stack of tiers, each identified by a
marker rather than by a frame. Raw JSONL never reaches the reader.

| Tier | Marker | Type | Ink |
| --- | --- | --- | --- |
| Answer (prose) | none | `--fs-transcript` at `--leading-transcript` | `--ink-1` |
| Reasoning | disclosure chevron | `--fs-2` header, `--fs-transcript` body at `--leading-loose` | `--ink-3` (step titles `--ink-2`, 500) |
| Tool / command | `--dot-sm` dot in `--ink-4` | `--fs-2`; commands mono at `--fs-code-transcript` | `--ink-2` (tool name `--ink-1`) |

The terminal renderer's `⏺` glyph is drawn as a CSS dot on the web because
the glyph falls back to the colour-emoji face in a browser. Consecutive tool
and command lines fold into one activity group.

- Original reasoning is a **disclosure**. The open body lists the steps under a
  hairline rule hung from the chevron's centre. Titles returned by the Agent
  Runtime render as titles.
- How many blocks a CLI emits is its own chunking, not the agent's train of
  thought, so adjacent reasoning merges into one disclosure. Only reasoning
  separated by real work — a tool call, a command, prose — starts a new one.
- The collapsed header reads **Thinking** while a trailing reasoning block is
  live and **Thought** once it settles (in Chinese: **思考中** / **思考过程**).
  The Agent Runtime's progress messages and reply appear directly in the
  transcript. After the reader expands the original reasoning, the header names
  the first settled step or the current live step and shows the step count.
- Body lines stay verbatim: one line per paragraph, `pre-wrap`, never reflowed
  as Markdown — the model's own line breaks carry the structure.
- A successful standalone chat turn ends with the answer and its actions.
  Its header omits the idle badge.
  Task and automation turns keep the **run receipt** (`RunReceipt.tsx`,
  `styles/run-receipt.css`) showing outcome, duration and token usage.
  All threads keep receipts for failures, cancellations and questions
  awaiting an answer. Workspace thread rows leave successful completion
  off the status line. Task cards show the task's own status.
- Disclosure headers and expanders are inline **text** affordances, not
  controls: bare `<button>`s that sit in their tier's ink and take the focus
  ring from base.css. A control-height `Button` in this position puts half a row
  of dead space under every collapsed block.

## Reviewing changes

Run `npm run dev -w web` and open `/dev/design-system` for a specimen composed
from the actual primitives. It uses no API records and returns not-found in
production. Use the light/dark controls, drawer, and toast actions to inspect
states. It is a focused control specimen, not a substitute for real-route review.

Run `npx playwright install chromium` once, then `npm run test:design -w web`
(`web/e2e/design-consistency.spec.ts` against the specimen, on its own dev
server at port 5017) for computed-style checks in desktop and touch Chromium,
in both themes. The suite covers select/switch chrome, Badge chip geometry,
tone edges, drawer and prompt field borders and focus, switch geometry on
touch, disabled opacity, small-control height parity, the menu keyboard
contract and popup surface, resize-handle keyboard and value contract, and
toast elevation/motion including reduced motion.
Keep the source-level token tests too (`web/tests/paletteTokens.test.ts`,
`typographyTokens.test.ts`, `designGrid.test.ts`, `dimensionScales.test.ts`,
`shellColumns.test.ts`, `designIssues.test.ts`) and `npm run lint:css -w web`:
they check vocabulary and ownership, while browser checks prove the styles
that actually win the cascade.

## Audit checklist

Each line is checkable against a diff or a computed style; the section that
explains it is in parentheses.

1. **Colour source.** No hex, `rgb()`, or `hsl()` outside `palette.css`;
   derived colours are `color-mix()` over tokens. (Token architecture)
2. **One primary per view.** At most one filled default `Button`
   (the ink `--primary` plate); its siblings are `outline` / `ghost` /
   `destructive`. (Overview)
3. **Accent scope.** `--action` only for the primary fill and selection
   (checked control, current page, `::selection`, skip link); selected rows use
   `--action-soft` alone — never a solid fill, never a leading bar. `--live`
   only for work in flight (never a fill or wash).
   `--signature` (Mineral Teal) for focus rings, active tabs/nav, workflow
   selection, and `@agent` mentions. `--link` only for prose anchors
   (underlined). Keep Orbit colors within the mark. (Accent scope rule)
4. **Status.** Status tones as text, dots, and borders; fills only in the
   documented exceptions. `--info` for neutral notices. (Colors)
5. **Type.** Text set with a `--type-*` role and its paired `-track`, or a
   `--fs-*` rung — no literal font sizes; weights only 400/500/600.
   (Typography)
6. **Case.** No `text-transform: uppercase` on translated copy. (Typography)
7. **Radius.** `--r-1` micro, `--r-2` controls, `--r-3` containers;
   `--r-full` only on true circles and capsules; `--r-pill` only on marketing
   CTAs. (Geometry)
8. **Control heights.** Every control height is a `--control-h*` rung or a
   `Button` / `SelectTrigger` size; touch reaches 44px via `a11y.css`.
   (Shared component contracts)
9. **Focus.** Ring drawn with `outline: var(--focus-outline)` (or
   `--focus-outline-danger`) at `--focus-offset`, never `box-shadow` or a
   Tailwind `ring-*`, and only through the base or primitive contract — or a
   composite's `:focus-within` wrapper, with the inner field's ring
   suppressed. One ring per control. (Geometry)
10. **Elevation.** Floating shells use the shared `--shadow-2` hairline and
    soft shadow. Ordinary cards stay flat; inset selection rings remain
    allowed. No component-specific shadow recipes. (Geometry)
11. **Motion.** Durations, loops, and delays from `--t-*` and `--ease`;
    entrances use `rise`; liveness changes are checked under
    `prefers-reduced-motion`. (Geometry)
12. **Layout.** Spacing from `--sp-*` (or the 4px numeric utilities),
    reading widths from `--measure*`, app layers from `--z-*`. (Geometry)
13. **Breakpoints.** Every `@media` / `@container` width — including a
    Tailwind responsive variant in markup (`sm:` is 640px, `md:` 768px) — is
    a row in the `dimensions.css` registry; phone layout is 820px.
    `designGrid.test.ts` sweeps CSS only, so check variants by eye.
    (Responsive behaviour)
14. **Opacity.** No opacity on a rule that also sets text colour; disabled is
    `--opacity-disabled`. (Geometry)
15. **Both registers.** The change is reviewed in light and dark, and in
    `en` and `zh-CN` where copy changes. (Overview, Typography)

# Appendix — the source system

Everything below is the extracted Meta commerce design system that Relay's
identity is adapted from. It was captured from four surfaces — meta.com
(homepage), the Ray-Ban Meta Skyler Gen 2 product page, the Quest 3S buy-now
configurator, and the AI-glasses prescription page — and token coverage was
identical across all four, so the system is genuinely unified rather than
per-page. It is reproduced here so this document stands alone; the sections
above are the authority on what Relay ships, and this appendix is the
authority on where those decisions came from.

Note the register difference throughout: the source is a **marketing and
commerce site** with full-bleed product photography, and Relay is a dense
multi-pane operator tool. Where the two disagree, the sections above record
which way Relay went and why.

## Source voice

Meta's commerce surfaces read as a confident hardware merchandiser. The voice
is photography-first: large, full-bleed product imagery dominates above-the-fold
real estate, with white space and a tight typographic hierarchy carrying the
rest. The signature is a dual-CTA pattern — a black pill primary on marketing
surfaces shifting to saturated cobalt inside buy-now flows, paired with an
outlined ghost button for the secondary action.

Key characteristics:

- Stark white canvas carrying full-bleed product photography, with 32px corner
  softening on showcase tiles.
- A two-tier primary button system: black pills on marketing, cobalt pills
  inside buy-now panels.
- Optimistic VF as the universal display *and* body face, with `ss01, ss02`
  switched on together.
- Pill buttons and 32/40px cards as the dominant geometric signature.
- Saturated promotional banners (yellow, or dark ink) used sparingly above the
  nav for time-bound offers.
- Photographic feature cards with no card chrome at all — the product imagery
  *is* the surface treatment.

## Source colors

| Source name | Value | Role in the source system |
|---|---|---|
| `primary` | `#0064e0` | Cobalt buy-now CTA — "Add to cart", "Configure", "Pre-order" |
| `primary-deep` | `#0457cb` | Pressed state; also the active link colour |
| `primary-soft` | `#0091ff` | Translucent informational callout tint (at 15% alpha) |
| `on-primary` | `#ffffff` | Text on the cobalt fill |
| `ink-button` | `#000000` | Marketing-surface primary pill |
| `on-ink-button` | `#ffffff` | Text on the black pill |
| `fb-blue` | `#1876f2` | Selected radio/checkbox, inline form-control activation |
| `meta-link` | `#385898` | Legacy navigation and footer link affordances |
| `oculus-purple` | `#a121ce` | VR product accent, category emphasis on Quest surfaces |
| `success` | `#31a24c` | "In stock", "Free returns" |
| `success-bg` | `#24e400` | Saturated success fill |
| `attention` | `#f2a918` | Mid-priority alerts, timed callouts |
| `warning` | `#f7b928` | Promo banners, limited-time tags |
| `warning-bg` | `#ffe200` | Saturated promo fill |
| `critical` | `#e41e3f` | Validation errors, destructive feedback |
| `critical-strong` | `#f0284a` | Form-input error border, inline error labels |
| `canvas` | `#ffffff` | Page background and primary card surface |
| `surface-soft` | `#f1f4f7` | Product thumbnails, warranty cards, search-pill rest |
| `ink-deep` | `#0a1317` | Primary headline and body text on light surfaces |
| `ink` | `#1c1e21` | Standard body and secondary headline text |
| `charcoal` | `#444950` | Tertiary body text, form-button labels |
| `slate` | `#4b4c4f` | Section-header copy, supporting microcopy |
| `steel` | `#5d6c7b` | Quieter caption text, footer link hierarchy |
| `stone` | `#8595a4` | Disabled or de-emphasised labels |
| `hairline` | `#ced0d4` | 1px input border, form-control divider |
| `hairline-soft` | `#dee3e9` | Quieter divider on cards, footers, section breaks |
| `disabled-text` | `#bcc0c4` | Disabled button fill |

### How Relay maps them

The source values above are historical reference. Current mappings follow the
[Colors](#colors) table and the Cool Mist geometry defined above:

| Source role | Relay role | Adaptation |
|---|---|---|
| Primary and on-primary | `--action`, `--action-hover`, `--on-action` | Blue-grey fills, inverted by theme |
| Ink-button | `--cta-fill`, `--cta-ink` | Paired direct-fill control colors |
| Primary-soft | `--action-soft` | 8% dark / 6% light selection wash |
| Meta-link | `--link-ink` | Text ramp with underline |
| Success, warning, critical | `--ok`, `--warn`, `--err` | Semantic hues tuned for plain and tinted selected states |
| Canvas and surface-soft | `--surface-*` | Mist-grey-blue light and blue-charcoal dark materials |
| Ink-deep, ink, charcoal, steel | `--ink-1` through `--ink-4` | Restrained blue-grey ramp with text contrast checks |
| Hairlines | `--line-1`, `--line-2` | Cool-grey edges |
| Source purple | — | Not adopted; Relay uses signal blue for live work |
| Disabled-text | — | Existing opacity contract, no separate disabled ink |

## Source typography

**Optimistic VF** is Meta's proprietary variable display face; the published
fallback chain is Montserrat, Helvetica, Arial, Noto Sans. Its axes run from
300 (editorial subheads) through 500 (hero, display, heading-sm) to 700
(subtitles, body emphasis, button labels). `ss01` and `ss02` are switched on
across every heading role and are treated as a paired package — never one
without the other. A secondary Helvetica chain carries 12px technical microcopy
in spec sheets and footer fine print.

| Source role | Size | Weight | Line height | Tracking | OpenType | Use |
|---|---|---|---|---|---|---|
| `hero-display` | 64px | 500 | 1.16 | 0 | ss01, ss02 | Homepage hero, category opener |
| `display-lg` | 48px | 500 | 1.17 | 0 | ss01, ss02 | Section-opener display |
| `heading-lg` | 36px | 500 | 1.28 | 0 | ss01, ss02 | Subsection headlines |
| `heading-md` | 28px | 300 | 1.21 | 0 | ss01, ss02 | Editorial subheads in the light weight |
| `heading-sm` | 24px | 500 | 1.25 | 0 | ss01, ss02 | Card titles, feature-tile headers |
| `subtitle-lg` | 18px | 700 | 1.44 | 0 | — | Bold callouts, FAQ question titles |
| `subtitle-md` | 18px | 400 | 1.44 | 0 | — | Body lead, longer-line subtitles |
| `body-md` | 16px | 400 | 1.50 | −0.16px | — | Primary body text |
| `body-md-bold` | 16px | 700 | 1.50 | −0.16px | — | Body emphasis; also `link-md` |
| `body-sm` | 14px | 400 | 1.43 | −0.14px | — | Secondary body, helper text |
| `body-sm-bold` | 14px | 700 | 1.43 | −0.14px | — | Pill-tab labels, footer headings |
| `caption-bold` | 12px | 700 | 1.33 | 0 | — | Badge labels, timestamps |
| `caption` | 12px | 400 | 1.33 | 0 | — | Footer fine print, legal microcopy |
| `button-md` | 14px | 700 | 1.43 | −0.14px | — | Pill button labels |
| `link-md` | 16px | 700 | 1.50 | −0.16px | — | Inline navigation links |

Source principles:

- Negative letter-spacing on the *reading* roles (−0.14 to −0.16px) tightens
  the type fractionally; the face was drawn for that snug-but-not-condensed
  setting.
- Editorial subheads use the 300 weight to introduce visual rest between the
  500-weight displays and the 400-weight body — a three-tier rhythm.
- All headings carry `ss01, ss02` together.
- Buttons, pill tabs, and footer headings share `body-sm-bold`, which is what
  visually relates the interactive elements to each other.

**What Relay does with it:** the ladder above collapses to the compact app
ladder 12 / 14 / 15 / 16 / 17 / 22 / 28 plus a hero clamp (see Typography).
The 28px/300 editorial tier is not adopted as a size — Relay expresses the
same "visual rest" idea as `--type-title-content` (16px/400), because a dense operator tool has no editorial intro headlines. The
proprietary source face is not redistributable, so Relay uses the platform UI
face instead. The product keeps only the 400/500/700 rungs; 300 and 800 remain
outside the role system even though the system faces support them.

## Source layout scales

**Spacing** — 4px base with 8px as the dominant step: 4 · 8 · 10 · 12 · 16 ·
20 · 24 · 32 · 40 · 48 · 64 · 80 · 120. Marketing sections separate at 80px,
product-detail sections at 64px, FAQ stacks at 32px. Card padding is 32px
standard, 24px for icon-feature tiles, 64px for promo strips. Relay adopts the
4 · 8 · 12 · 16 · 20 · 24 · 32 · 48 and drops 10 (off the 4px grid), 40,
64, 80, and 120 (marketing section gutters with no in-app consumer); it adds
nothing below 4px except its two documented micro steps.

**Grid** — marketing pages cap near 1280px with 32–48px gutters; the PDP is a
58/42 split with a `max-width: 380px` sticky purchase rail; three-up feature
grids use a 24px column gap and six-up thumbnail rows a 12px gap. Relay's
equivalent caps are `--thread-measure` (880px) and the `--measure*` reading
tiers.

**Radii** — 2 · 4 · 6 · 8 · 16 · 24 · 32 · 40 · 100 (pill) · 50% (circle).
Product hero photography sits in 32px frames; square thumbnails take 16px;
selection-grid tiles take 8px, deliberately tighter than showcase frames;
swatches are 32px circles with a 2px white ring when selected. Relay keeps
only 8 / 12 / 16 plus `--r-full` for true circles (see Geometry) — the larger
rungs serve photographic and marketing surfaces the app does not have, and
app buttons stay rounded rectangles; badges follow their explicit size tier.

**Elevation** — three levels, only two of which are shadows:

| Level | Treatment | Use |
|---|---|---|
| 0 (flat) | No shadow; 32px rounding + hairline-soft border | Product cards, why-buy tiles |
| 1 (subtle) | `rgba(0,0,0,0.2) 1px 1px 0 0` | Pill-tab activation indicator |
| 2 (sticky panel) | `rgba(20,22,26,0.3) 0 1px 4px 0` | PDP purchase summary, sticky mobile checkout bar |

Relay leaves level 0 without a shadow and adapts level 2 to `--shadow-2`, a
0.5px `--line-1` ring plus the shared soft floating shadow. Level 1 has no Relay consumer — its job
is a pill-tab active state, which Relay signals with an underline or the
selection wash instead.

Decorative depth in the source is photographic: full-bleed imagery on rounded
cards creates atmosphere without shadows, and translucent overlays
(`rgba(255,255,255,0.1)` to `rgba(10,19,23,0.12)`) lift text off dark hero
photography. Pastel tints behind accessory cutouts are photographic content,
not system tokens.

## Source components

Hover states are deliberately undocumented in the source — default and
pressed/active only.

### Buttons

- **`button-primary`** — black pill, white label, `button-md` type, `14px 30px`
  padding, full radius. Pressed flips the fill to `charcoal`; disabled uses
  `disabled-text`.
- **`button-buy-cta`** — cobalt pill, white label, same type and metrics.
  Pressed deepens to `primary-deep`. Appears *only* inside the buy-now
  configurator and PDP purchase rail.
- **`button-secondary`** — transparent, ink-deep label, `2px solid ink-deep`
  border, `12px 28px`, full radius. The usual partner in a dual-CTA hero.
- **`button-ghost`** — transparent with a `2px solid rgba(10,19,23,0.12)`
  border, `10px 22px`, full radius. Tertiary actions.
- **`button-pill-tab`** / **`-active`** — white with a hairline border and
  `8px 16px` padding; active swaps to an ink-deep fill with white text and no
  border.
- **`button-icon-circular`** — 40×40px, white, ink icon, circular.

### Cards and containers

- **`card-product-feature`** — white, 32px radius, 32px padding, hairline-soft
  border.
- **`card-feature-photo`** — 32px radius, no padding, no border; the image
  fills the card and copy overlays bottom-left in white.
- **`card-promo-strip`** — ink-deep fill, white text, 32px radius, 64px
  padding.
- **`card-icon-feature`** — white, 16px radius, 24px padding.
- **`card-checkout-summary`** — white, 16px radius, 24px padding, hairline-soft
  border, level-2 shadow.
- **`product-thumbnail`** — surface-soft, 16px radius, 16px padding, 1:1.
- **`warranty-card`** — surface-soft, 24px radius, 32px padding.
- **`why-buy-tile`** — white, 16px radius, `32px 24px` padding, hairline-soft
  border; heading `subtitle-lg`, body `body-sm`.

### Inputs and forms

- **`text-input`** — white, ink text, 1px hairline border, 8px radius, 12px
  padding, 44px tall. Focused swaps to a `2px solid fb-blue` border; error to a
  `1px solid critical-strong` border with the error label below in the same
  colour at `body-sm`.
- **`search-pill`** — surface-soft fill, steel text, `body-sm`, full radius,
  40px tall.
- **`radio-option`** / **`-selected`** — white, 8px radius, 20px padding, 1px
  `rgba(10,19,23,0.12)` border; selected swaps to `2px solid #0143b5`.
- **`color-swatch-circle`** — 32px circle with a 2px white ring on selection.

### Badges and banners

All four badges share the same chrome — `caption-bold` type, full radius,
`4px 10px` padding — and differ only by fill: promo yellow (`warning`, ink-deep
text), attention (`attention`, white text), success (`success`, white text),
critical (`critical`, white text). **`promo-banner`** is a full-width strip
*above* the nav in ink-deep or yellow, `body-sm-bold`, `12px 24px` padding,
carrying one line of offer copy and an inline link.

### Navigation

Desktop: a sticky white bar ~64px tall with a bottom hairline-soft border —
wordmark left, pill-tab category nav centre, search-pill plus circular icon
buttons right. Mobile: logo, hamburger, cart; the pill nav slides into a
full-screen drawer below 768px. Breadcrumbs on the PDP set `body-sm` with a
stone separator dot, an ink active leaf, and steel parent links.

### Signature compositions

- **`hero-band-marketing`** — full-bleed photography, `hero-display` copy in
  white, a `subtitle-md` line, then the `button-primary` + `button-secondary`
  pair.
- **`product-gallery-pdp`** — 80×80px thumbnail strip (8px radius,
  surface-soft, hairline-soft border; active border goes ink-deep), a
  ~720×720px main image at 32px radius, and the sticky
  `card-checkout-summary` rail.
- **`color-sku-picker-row`** — six-up 1:1 tiles, surface-soft, 8px radius,
  16px image padding; active tile takes a `2px solid ink-deep` border, with the
  variant name in `body-sm-bold` and price in `body-sm` below.
- **`feature-icon-row`** — four `card-icon-feature` cells, each a 32px line
  icon, a `subtitle-lg` headline, and `body-sm` copy.
- **`faq-accordion`** — 16px-radius items, question in `subtitle-lg`, a 20px
  steel chevron right, answer in `body-md` with 16px top padding.
- **`tech-specs-table`** — two columns: label `body-sm-bold` ink, value
  `body-sm` charcoal, rows separated by a hairline-soft rule, group headers in
  `heading-sm`.
- **`testimonial-customer-card`** — white, 16px radius, 32px padding,
  hairline-soft border, 40px avatar circle, `body-sm-bold` byline, `body-md`
  quote.
- **`footer-region`** — white with a hairline-soft top border and
  `64px 32px` padding; six column groups with `body-sm-bold` headings and
  `body-sm` steel links, and a bottom row of `caption` legal links in stone.

**What Relay implements:** the button, input, badge, and card chrome above map
directly onto the shadcn primitives (`ui/button.tsx`, `ui/input.tsx`,
`ui/badge.tsx`, `ui/card.tsx`) and the surface stylesheets. The commerce-only
compositions — PDP gallery, SKU picker, promo banner, FAQ accordion,
testimonial card, marketing footer — have no counterpart in an operator tool
and are recorded here for reference only. Their *chrome rules* still apply
whenever a similar object appears: a summary rail takes the checkout-summary
treatment, a spec table takes the tech-specs treatment.

## Source do's and don'ts

**Do**

- Reserve cobalt for buy-now CTAs; its weight is meaningful precisely because
  it does not appear on marketing pages. *(Relay reads this as: keep the action
  colour scarce — one filled action button per view.)*
- Use the black pill for marketing-surface primaries, paired with the outlined
  secondary.
- Apply the full radius to every button, category pill, badge, and chip.
- Apply 32px to photographic product cards and 16px to icon-feature tiles, so
  the card hierarchy stays visible.
- Switch on `ss01, ss02` together for any heading — never one without the other.
- Use the 300-weight editorial tier for subheads; it creates the signature
  rhythm against the 500-weight displays.

**Don't**

- Don't use cobalt for marketing-surface primaries.
- Don't introduce accent colours beyond cobalt and Oculus purple — the hardware
  brand is deliberately monochromatic outside its product photography.
- Don't soften a pill below the full radius; the pill is a brand signature.
- Don't run feature cards without rounding — 32px is the floor for a
  photographic surface.
- Don't reduce `body-md` line-height below 1.50; the negative tracking already
  tightens the metric.
- Don't apply heavy shadows to marketing cards — elevation is a commerce-flow
  signal, not a marketing flourish.

## Known gaps, and what Relay did about them

The source analysis flagged four gaps. Each is closed here, and this is where
to look before "fixing" something that looks unspecified:

1. **Selected/checked states for non-button form controls** were not visible on
   the captured surfaces. Relay follows the `radio-option-selected` pattern —
   the action fill on white — for `Checkbox` and `Switch` (`data-checked` takes the
   `--action` fill).
2. **No animation or transition timings** were extracted; the analysis
   recommended 150–250ms ease-out for surface transitions and 300ms for
   accordion expand/collapse. Relay pins `--ease` to `cubic-bezier(0, 0, 0.2, 1)`
   with `--t-fast` 150ms and `--t-slow` 250ms, and adds its own liveness
   cadences (`--t-pulse`, `--t-pulse-calm`, `--t-tick`, `--t-draw`,
   `--t-stagger`) which the source has no equivalent for.
3. **No dark-mode tokens** are published. Relay's dark register is derived —
   a blue-charcoal `#12171b` canvas, restrained blue-grey elevation above
   it, and a pale-mist action plate (`#d3e0e9`) carrying dark ink. Every
   derived value is documented at its token in `palette.css`.
4. **Pastel decorative tints** behind accessory cutouts are photographic
   content, not system colours. Relay has no equivalent surface and does not
   introduce one.

One further gap is Relay's own: the source system has no vocabulary for *work
in progress* — no "an agent is running right now" state — because a commerce
page has nothing that runs. `--live`, the pulse cadences, and the `StateMark`
shape vocabulary are Relay additions built on the one hue the source leaves
unspent.

A second addition covers *status proportions*, which the source system's
data-viz vocabulary has no grammar for. Fleet utilisation bars
(`admin-v2-dashboard.css`) therefore paint their segments in solid status
tones — `--live`, `--err`, `--ok`, a `--warn` hatch — because a bar segment IS
the datum, not canvas chrome. Outside data displays, status uses text,
marks, borders, and the shared semantic badges’ quiet 8% tints. The artifact diff viewer (`artifact.css`) makes
the same kind of content-display exception: add/del rows carry 16%
`--ok`/`--err` background washes, the universal diff grammar no token rule
needed to invent.
