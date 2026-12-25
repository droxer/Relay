import { readFileSync } from "node:fs";
import path from "node:path";

// Standalone policy pages have no access to next/font's hashed URL.
export const dynamic = "force-static";

export function GET(): Response {
  const font = readFileSync(path.join(process.cwd(), "src/app/fonts/BricolageGrotesque-Variable-Latin.woff2"));
  return new Response(font, { headers: { "Content-Type": "font/woff2" } });
}
