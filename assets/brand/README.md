# Relay Brand Assets

These are the repository-facing logo assets. The living color and typography
contract is maintained in [`docs/design-system.md`](../../docs/design-system.md);
do not duplicate its token table here.

## The mark

The Relay mark has three slanted bars. The bronze middle bar represents
the handoff between a person and an agent. The SVGs adapt to the viewer's
color scheme. The PNG and ICO exports use the dark palette.

## Files

- `relay-logo.svg` is the primary wordmark for documentation and other
  standalone surfaces. Its ink and both chevrons follow the viewer's light or
  dark color scheme.
- `relay-mark.svg` is the adaptive app-icon badge, generated from the favicon.
- [`relay-oauth-120.png`](relay-oauth-120.png) is the 120×120 app badge for
  Google Auth Platform → Branding → App logo and other PNG-only uploads.

The web app has delivery copies under `web/public/brand/` (byte-identical to
the two SVGs here), plus:

- `web/public/favicon.svg`, the browser-tab icon, uses a charcoal tile with a
  subtle hairline. The signed-in app redraws it through `faviconState.ts`:
  the middle bar is bronze when idle. The two lower bars turn blue during
  a run, and the two upper bars turn bronze when input is needed.
- `web/public/apple-touch-icon.png`, an opaque 180×180 square with the same
  colors and mark. iOS supplies its own rounded mask.
- `web/public/icons/icon-{192,512}.png`, the PWA install and shortcut icons.
- `web/public/icons/icon-maskable-512.png`, a full-bleed opaque square with
  the bars inside Android's central 80% safe circle, without an inset tile.
- `web/public/favicon.ico`, 16/32/48px PNGs rendered from `favicon.svg`.

Regenerate the OAuth PNG, all launcher assets and both `relay-mark.svg` copies with
`node web/scripts/generate-pwa-icons.mjs`. Edit `favicon.svg` first; keep the
runtime tile, paths and colors in `faviconState.ts` in sync.

## Usage

- Use the wordmark in readmes, documentation, and wide product headers.
- Use an app-icon badge for favicons, touch icons, avatars, and compact launch
  surfaces.
- Use the in-app `RelayMark` component for themed application chrome.
  Use `tone="brand"` where Relay introduces itself and the default ink tone
  inside working UI.
- Preserve each SVG's `viewBox` and
  `shape-rendering="geometricPrecision"` setting.
- SVG comments must not contain `--` (it is invalid XML and breaks
  rasterizers), so refer to tokens by name without the leading dashes.

When the identity changes, update the design system first, then review both
asset trees, the favicon, and the touch icon together.
