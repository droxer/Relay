import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants";

const backendUrl = process.env.RELAY_BACKEND_URL ?? process.env.RELAY_DAEMON_URL ?? "http://127.0.0.1:8790";

// One id per build, inlined into the client and written to /version.json, so
// an open tab can tell a newer deploy happened (src/lib/buildFreshness.ts).
// Set on process.env rather than `env`: the build's worker processes inherit
// it, so every bundle and the version file agree. RELAY_BUILD_ID pins it.
process.env.NEXT_PUBLIC_RELAY_BUILD_ID ??= process.env.RELAY_BUILD_ID || Date.now().toString(36);

// The app is a client-routed SPA rendered from a single entry page, so every
// deep link has to resolve back to it. Dev and the hosted build need the same
// list; only their mechanism differs (dev `fallback` rewrites vs. a hosted
// rewrite that runs after static files are matched).
const CLIENT_ROUTES = [
  "/login",
  // Signed-out waitlist pages; an emailed invite hard-loads /join.
  "/waitlist",
  "/join",
  // Forgotten password; an emailed reset link hard-loads /reset-password.
  "/forgot-password",
  "/reset-password",
  "/home",
  "/threads",
  "/threads/:path*",
  "/tasks",
  "/tasks/:path*",
  // The Tasks page lived at /backlog, then /issues; old links still resolve.
  "/issues",
  "/issues/:path*",
  "/backlog",
  "/backlog/:path*",
  "/automations",
  "/automations/:path*",
  // Routines lived at /routines before the rename to /automations.
  "/routines",
  "/routines/:path*",
  "/agents",
  "/agents/:path*",
  "/workflows",
  "/workflows/:path*",
  "/teams",
  "/teams/:path*",
  "/connections",
  "/computers",
  "/computers/:path*",
  "/skills",
  "/skills/:path*",
  "/settings",
  "/settings/:path*",
  "/projects",
  "/projects/:path*",
  "/channels",
  "/admin",
  "/admin/:path*",
  // Computers' address before /computers; the app canonicalizes it.
  "/computer",
] as const;
const spaFallbackRewrites = () => CLIENT_ROUTES.map((source) => ({ source, destination: "/" }));

const backendProxyRewrites = () => [
  { source: "/api/:path*", destination: `${backendUrl}/api/:path*` },
  { source: "/profile-images/:path*", destination: `${backendUrl}/profile-images/:path*` },
  // `curl … /install.sh | sudo bash` and `irm … /install.ps1 | iex` name this
  // origin; the script then fetches the release archive it pins. Nothing else
  // under /computer is proxied.
  { source: "/install.sh", destination: `${backendUrl}/install.sh` },
  { source: "/install.ps1", destination: `${backendUrl}/install.ps1` },
  { source: "/computer/:archive(daemon-[a-f0-9]{64}\\.tar\\.gz)", destination: `${backendUrl}/computer/:archive` },
];

/**
 * Relay ships the web UI two ways, and the build has to differ between them:
 *
 * - **Served by the backend** (default): a static export written to `web/out`,
 *   which the backend serves at `/`. Everything is same-origin.
 * - **Hosted separately** (`RELAY_WEB_HOST=proxy`, e.g. Vercel): a Node build
 *   whose rewrites proxy `/api` and `/profile-images` to the backend, keeping
 *   the browser same-origin so the session cookie needs no cross-site handling.
 *
 * A separately hosted build that instead calls the backend directly
 * (`NEXT_PUBLIC_RELAY_API_ORIGIN` set, backend CORS configured) needs no
 * proxying and stays on the static export.
 */
const nextConfig = (phase: string): NextConfig => {
  const isDev = phase === PHASE_DEVELOPMENT_SERVER;
  const proxyToBackend = !isDev && process.env.RELAY_WEB_HOST === "proxy";
  const experimental = {
    agentUpgrade: "security" as const,
    ...(process.env.RELAY_TEST_BUILD === "1" ? { cpus: 2 } : {}),
  };

  if (isDev) {
    return {
      experimental,
      // Suppress the Next dev-mode indicator badge: it renders fixed at the
      // bottom-left corner and overlaps the SideNav "Settings" control. It
      // never ships, so hiding it only affects local dev ergonomics.
      devIndicators: false,
      async rewrites() {
        return { beforeFiles: backendProxyRewrites(), fallback: spaFallbackRewrites() };
      },
    };
  }

  if (proxyToBackend) {
    return {
      experimental,
      async rewrites() {
        return { beforeFiles: backendProxyRewrites(), fallback: spaFallbackRewrites() };
      },
    };
  }

  return { experimental, output: "export" as const };
};

export default nextConfig;
