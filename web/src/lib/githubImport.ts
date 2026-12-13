/** Codes the backend answers that have their own copy; anything else reads
 *  as the generic failure. */
export const GITHUB_ERROR_CODES = [
  "github_repository_required",
  "github_connection_invalid",
  "connection_not_found",
  "connection_unavailable",
  "connection_reconnect_required",
  "connection_access_denied",
  "connections_not_configured",
  "github_repository_invalid",
  "github_repository_moved",
  "github_token_invalid",
  "github_token_rejected",
  "github_not_found",
  "github_issues_disabled",
  "github_forbidden",
  "github_rate_limited",
  "github_timeout",
  "github_unreachable",
  "github_unavailable",
  "github_reconnect_required",
] as const;

/** The i18n key for a failure code from either route. */
export function githubErrorKey(code: string | undefined): string {
  return code && (GITHUB_ERROR_CODES as readonly string[]).includes(code)
    ? `github_import.errors.${code}`
    : "github_import.errors.generic";
}

/** Only a github.com link is ever rendered as one. */
export function safeGitHubUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname === "github.com" ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}
