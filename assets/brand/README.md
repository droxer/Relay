# Relay Brand Assets

These are the repository-facing logo assets. The living color and typography
contract is maintained in [`docs/design-system.md`](../../docs/design-system.md);
use the shared tokens for interface colors and type.

## The mark

The Orbit mark has three curved segments in deep mineral teal (`#007c76`), jade (`#0fa192`), and cerulean-teal (`#058e96`).
[orbit.ts](../../web/src/lib/orbit.ts) defines the shared artwork and SVG badge.
Transparent seams keep the segments separate on both light and dark surfaces.

## PNGs for channels and integrations

Start with the [512 px white avatar](png/relay-mark-white-512.png) for bots
and channels or the [512 px transparent mark](png/relay-mark-512.png) for
an integration that supplies its own background. Both leave room for circular
crops. The white version has square corners and no alpha channel.

| Pixels | Transparent background | White background |
| --- | --- | --- |
| 32 × 32 | [Transparent](png/relay-mark-32.png) | [White](png/relay-mark-white-32.png) |
| 48 × 48 | [Transparent](png/relay-mark-48.png) | [White](png/relay-mark-white-48.png) |
| 64 × 64 | [Transparent](png/relay-mark-64.png) | [White](png/relay-mark-white-64.png) |
| 96 × 96 | [Transparent](png/relay-mark-96.png) | [White](png/relay-mark-white-96.png) |
| 120 × 120 | [Transparent](png/relay-mark-120.png) | [White](png/relay-mark-white-120.png) |
| 128 × 128 | [Transparent](png/relay-mark-128.png) | [White](png/relay-mark-white-128.png) |
| 192 × 192 | [Transparent](png/relay-mark-192.png) | [White](png/relay-mark-white-192.png) |
| 256 × 256 | [Transparent](png/relay-mark-256.png) | [White](png/relay-mark-white-256.png) |
| 512 × 512 | [Transparent](png/relay-mark-512.png) | [White](png/relay-mark-white-512.png) |
| 1024 × 1024 | [Transparent](png/relay-mark-1024.png) | [White](png/relay-mark-white-1024.png) |

Regenerate these files with `node web/scripts/generate-pwa-icons.mjs`.

## Files

- `relay-logo.svg` is the primary wordmark for documentation and other
  standalone surfaces. Its lettering switches from dark ink to chalk in dark mode.
- `relay-mark.svg` is the bright app-icon badge, generated from the favicon.
- [`relay-oauth-120.png`](relay-oauth-120.png) is the 120×120 app badge for
  Google Auth Platform → Branding → App logo and other PNG-only uploads.

The web app has delivery copies under `web/public/brand/` (byte-identical to
the two SVGs here), plus:

- `web/public/favicon.svg`, the browser-tab icon, uses a white tile in light mode
  and charcoal in dark mode. The signed-in app uses the same badge at rest.
  Running turns the right and lower segments blue. Waiting turns the upper
  and right segments rose and the lower segment gold.
- `web/public/apple-touch-icon.png`, an opaque 180×180 square with the same
  colors and mark. iOS supplies its own rounded mask.
- `web/public/icons/icon-{192,512}.png`, the PWA install and shortcut icons.
- `web/public/icons/icon-maskable-512.png`, a full-bleed opaque square with
  the ring inside Android's central 80% safe circle, without an inset tile.
- `web/public/favicon.ico`, 16/32/48px PNGs rendered from `favicon.svg`.

Run `node web/scripts/generate-pwa-icons.mjs` after editing Orbit. It exports
the favicon, launcher icons, OAuth PNG, email PNG and copies the wordmark.
Update the inline paths in the standalone wordmark, offline page and contrast
preview when geometry changes. Run `node script/og-card/render.mjs` for the social card.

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
