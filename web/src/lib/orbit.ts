// The three open seams are transparent, including in monochrome.
export const orbit = [
  { name: "teal", color: "#007c76", d: "M375 139 A223 223 0 0 1 586 435 Q526 381 470 318 A105 105 0 0 0 312 278 Q343 213 375 139Z" },
  { name: "jade", color: "#0fa192", d: "M568 474 A223 223 0 0 1 207 508 Q284 483 366 467 A105 105 0 0 0 479 349 Q520 409 568 474Z" },
  { name: "cerulean-teal", color: "#058e96", d: "M182 474 A223 223 0 0 1 332 143 Q316 222 289 302 A105 105 0 0 0 334 459 Q262 464 182 474Z" },
] as const;

export const orbitViewBox = "148 135 454 454";

export function orbitSvg(colors: readonly string[] = orbit.map(part => part.color)) {
  return orbit.map(({ d }, i) => `<path d="${d}" fill="${colors[i]}"/>`).join("\n");
}

export function badgeSvg(colors?: readonly string[]) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" role="img" aria-label="Relay" shape-rendering="geometricPrecision">
  <title>Relay</title>
  <style>@media (prefers-color-scheme: dark){rect{fill:#1f2428}}</style>
  <rect width="64" height="64" rx="14" fill="#ffffff"/>
  <g transform="translate(32 32) scale(.106) translate(-375 -362)">
${orbitSvg(colors)}
  </g>
</svg>\n`;
}
