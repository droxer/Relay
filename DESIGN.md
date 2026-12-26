# Relay design context

The active direction is **Mineral Teal** — **Cool Obsidian** (dark) paired with **Framed Sheet** (light).

[Relay Design System](docs/design-system.md) is the canonical design
specification for palette, geometry, elevation, typography and interaction.
Use the [Nielsen usability checks](docs/design-system.md#nielsens-ten-usability-heuristics)
when designing or reviewing a user flow.
The executable source of truth is `web/src/styles/tokens/`.

This entry point adds no separate token definitions or competing rules.
The refinement preserves workflows, layout and semantic status meanings.
Typography is **Bricolage Grotesque** (variable 400–700) for every interface
role and **IBM Plex Mono** (Regular 400) for code, terminal output, commands,
and logs (self-hosted, Latin subsets), with 14px interface text, 15px
transcripts and 22px page titles across workspace and admin layouts. The
signed-in application is an Operate surface and the landing page remains
Persuade.

Open the [live token preview](docs/design-options/tokens.html) locally to compare
both themes, density settings, and English and Chinese samples. It reads the
production styles and fonts directly from the checkout.
