# Relay design context

The active direction is **Lunar and Bronze** (dark) paired with **Framed Sheet** (light).

[Relay Design System](docs/design-system.md) is the canonical design
specification for palette, geometry, elevation, typography and interaction.
The executable source of truth is `web/src/styles/tokens/`.

This entry point adds no separate token definitions or competing rules.
The refinement preserves workflows, layout and semantic status meanings.
Typography is **Switzer** (variable 300–700) for every interface role and
**JetBrains Mono** (variable 400–600) for code, terminal output, commands, and
logs (self-hosted, Latin subsets), on a 14px desktop reading rung stepping to
15px (`--fs-reading-mobile`) on mobile transcripts — see
`web/src/styles/tokens/palette.css`. The signed-in application is an Operate
surface; the landing page remains Persuade. Interactive previews live under
`docs/design-options/` ([mobile-first-tokens.html](docs/design-options/mobile-first-tokens.html)).
