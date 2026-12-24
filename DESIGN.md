# Relay design context

The active direction is **Lunar and Bronze** (dark) paired with **Framed Sheet** (light).

[Relay Design System](docs/design-system.md) is the canonical design
specification for palette, geometry, elevation, typography and interaction.
Use the [Nielsen usability checks](docs/design-system.md#nielsens-ten-usability-heuristics)
when designing or reviewing a user flow.
The executable source of truth is `web/src/styles/tokens/`.

This entry point adds no separate token definitions or competing rules.
The refinement preserves workflows, layout and semantic status meanings.
Typography is **Space Grotesk** (variable 300–700, with upstream `ss05` serifed
capital `I` baked in) for every interface role and **Space Mono** (Regular 400)
for code, terminal output, commands, and logs (self-hosted, Latin subsets), with
13px interface text and 14px transcripts in workspaces above 820px with a fine
pointer. Narrow screens and touch devices keep 14px interface text and 15px
transcripts. The signed-in application is an Operate surface and the landing
page remains Persuade.

Open the [live token preview](docs/design-options/tokens.html) locally to compare
both themes, density settings, and English and Chinese samples. It reads the
production styles and fonts directly from the checkout.
