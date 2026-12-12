# Relay design context

The active direction is **Lunar and Bronze** (dark) paired with **Framed Sheet** (light).

[Relay Design System](docs/design-system.md) is the canonical design
specification for palette, geometry, elevation, typography and interaction.
The executable source of truth is `web/src/styles/tokens/`.

This entry point adds no separate token definitions or competing rules.
The refinement preserves workflows, layout and semantic status meanings.
Typography is **Switzer** (variable 300–700) for every interface role and
**JetBrains Mono** (variable 400–600) for code, terminal output, commands, and
logs (self-hosted, Latin subsets), with 14px interface text and 15px transcripts
(`--type-transcript`) on desktop and mobile. The signed-in application is an
Operate surface and the landing page remains Persuade.

Open the [live token preview](docs/design-options/tokens.html) locally to compare
both themes, density settings, and English and Chinese samples. It reads the
production styles and fonts directly from the checkout.
