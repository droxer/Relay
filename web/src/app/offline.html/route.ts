import { readFileSync } from "node:fs";
import path from "node:path";

export const dynamic = "force-static";

// The worker caches only this HTML. Embed the face so a cold offline
// navigation needs neither a font request nor a second cache entry.
export function GET(): Response {
  const app = path.join(process.cwd(), "src/app");
  const template = readFileSync(path.join(app, "offline.html/template.html"), "utf8");
  const font = readFileSync(path.join(app, "fonts/BricolageGrotesque-Variable-Latin.woff2"));
  return new Response(template.replace("__BRICOLAGE_GROTESQUE__", font.toString("base64")), {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}
