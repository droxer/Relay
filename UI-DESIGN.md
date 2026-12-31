# Relay UI design

Every agent must follow this guide when designing, implementing or reviewing
a new user-facing feature or changing an existing one. Relay should feel
**clean, minimalist and sleek**. At a glance, people should see what they
are working on, what needs attention and what they can do next.

## Design around the work

Start by naming the user's goal in one sentence. Find the closest existing
Relay flow and reuse its layout, controls and interaction patterns. The
signed-in app is for operating Relay. Keep promotional layouts and language
on the public landing page.

- **Clean layout.** Align headings, fields and actions to a common edge.
  Group related items with spacing. Add a divider only where a boundary
  remains unclear. Prefer a single list of comparable items over nested cards.
- **Minimal controls.** Give each view at most one filled primary action.
  Keep frequent actions within reach and group occasional ones in a menu.
  Keep blockers, permissions and the consequences of destructive actions
  visible at the point of decision.
- **Precise details.** Keep row heights, baselines, icon sizes and gaps
  consistent with adjacent views. Reserve space for changing status so
  controls stay put during updates. Use motion to explain a change and
  respect reduced motion.
- **Concise copy.** Use [Relay terminology](GLOSSARY.md) and label actions
  with a specific verb and object. Remove helper text that repeats a label.
  Keep explanations that help someone decide or recover.

For example, when adding a blocked state to a Task list, keep the Task name
first. Show “Blocked” and the reason once, near the name. Put the full
dependency history in the Task record. Skip the extra banner, colored border
and repeated warning icon.

## Use the Relay design system

The [Relay Design System](docs/design-system.md) defines visual and interaction
rules. Use the shared components and [production tokens](web/src/styles/tokens/)
for exact values. Avoid feature-specific palettes, type scales and shadows.

- Keep Mineral Teal for focus, active navigation, workflow selection and
  mentions. Use neutral primary buttons and a subtle neutral wash for selected
  rows. Pair status colors with text so meaning survives without color.
- Use Bricolage Grotesque for the interface and IBM Plex Mono for code,
  commands, terminal output and logs. Use shared type roles for interface
  text (14px), transcripts (15px) and page titles (22px).
- Keep ordinary content flat. Reserve elevation for floating controls and
  overlays. Use spacing and type hierarchy before adding badges or decoration.

## Preview and review checklist

Before editing product UI, show the user a [design preview](docs/agents/web/ui.md#design-preview)
and wait for approval. Include affected states and sizes. Use these checks
for both the proposal and the finished feature.

- [ ] Can someone identify the main content, current state and next action?
- [ ] Does each label, container and control help someone understand the
      work, find an action or complete it?
- [ ] Are loading, empty, pending, success and failure states distinct where
      applicable? Can someone recover from an error without losing their work?
- [ ] Can people complete the flow by keyboard and touch, with visible focus
      and no hover-only actions?
- [ ] Does the layout hold up on desktop and phone, in both themes and density
      settings, with long English and Chinese labels?

Use the [live token preview](docs/design-options/tokens.html) to compare
styles locally. Review the full flow with the [Nielsen usability checks](docs/design-system.md#nielsens-ten-usability-heuristics)
and run the applicable [verification checks](docs/agents/verification.md).
