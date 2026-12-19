// The three open seams are transparent, including in monochrome.
export const orbit = [
  { name: "coral", color: "#ff4145", d: "M160 429C104 228 330 57 501 174C454 187 410 217 374 252C357 269 294 269 269 305C251 331 250 366 256 395L208 362Q193 351 182 366Q165 389 160 429Z" },
  { name: "orange", color: "#ff8000", d: "M409 244Q459 204 511 189Q518 187 522 191C699 340 552 613 337 582C423 536 465 419 480 347Q488 314 410 259Q400 253 409 244Z" },
  { name: "apricot", color: "#ffae59", d: "M190 385Q195 372 206 380C282 435 364 477 428 461Q378 555 305 573Q226 550 181 474Q170 429 190 385Z" },
] as const;

export const orbitViewBox = "148 135 454 454";

export function orbitSvg(colors: readonly string[] = orbit.map(part => part.color)) {
  return orbit.map(({ d }, i) => `<path d="${d}" fill="${colors[i]}"/>`).join("\n");
}

export function badgeSvg(colors?: readonly string[]) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" role="img" aria-label="Relay" shape-rendering="geometricPrecision">
  <title>Relay</title>
  <style>@media (prefers-color-scheme: dark){rect{fill:#1c1d20}}</style>
  <rect width="64" height="64" rx="14" fill="#ffffff"/>
  <g transform="translate(32 32) scale(.106) translate(-375 -362)">
${orbitSvg(colors)}
  </g>
</svg>\n`;
}
