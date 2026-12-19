# Relay Brand Assets

These are the repository-facing logo assets. The living color and typography
contract is maintained in [`docs/design-system.md`](../../docs/design-system.md);
do not duplicate its token table here.

## The mark

The Orbit mark has three curved segments in coral, orange and apricot.
[orbit.ts](../../web/src/lib/orbit.ts) defines the shared artwork and SVG badge.
Transparent seams keep the segments separate on both light and dark surfaces.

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
