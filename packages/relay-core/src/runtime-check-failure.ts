const failurePatterns = {
  subscription_unavailable: [
    /\bsubscription (?:has expired|expired|required|not (?:found|available))\b/i,
    /\bsubscription is (?:inactive|expired|not active|no longer active|unavailable|not available|required)\b/i,
    /\b(?:no active subscription|requires (?:an active|a paid) subscription|subscription_(?:required|expired|inactive|not_found))\b/i,
  ],
  usage_limit: [
    /\bindividual quota reached\b/i,
    /\b(?:usage|quota)[ _]limit[ _](?:reached|exceeded)\b/i,
    /\b(?:hit|reached|exceeded|exhausted) (?:your |the )?(?:current )?quota\b/i,
    /\b(?:hit|reached|exceeded) (?:your |the )?usage limit\b/i,
    /\b(?:insufficient_quota|quota[ _](?:exceeded|exhausted)|billing_hard_limit_reached)\b/i,
  ],
  login_required: [
    /\b(?:not logged in|not signed in|(?:sign[ -]in|login) required|use \/login to log in(?:to)?)\b/i,
    /"loggedIn"\s*:\s*false\b/i,
  ],
  authentication_failed: [
    /\b(?:invalid (?:api[ _-]key|access token|credentials)|(?:access|refresh|oauth) token (?:has expired|expired))\b/i,
    /\b(?:authentication failed|unauthorized|HTTP(?: status)?[ :]+401)\b/i,
  ],
  access_denied: [/\b(?:access (?:denied|forbidden)|permission denied by (?:the )?provider|HTTP(?: status)?[ :]+403)\b/i],
  rate_limited: [
    /\brate[ _-]limit(?:ed|[ _-](?:exceeded|reached|error))\b/i,
    /\b(?:too many requests|HTTP(?: status)?[ :]+429)\b/i,
  ],
  network_error: [
    /\b(?:EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT)\b/,
    /\b(?:(?:connection|connect) (?:refused|reset|timed out)|network (?:error|unreachable))\b/i,
    /\b(?:certificate (?:verify failed|has expired)|failed to resolve host)\b/i,
  ],
  provider_unavailable: [/\b(?:service unavailable|upstream (?:unavailable|overloaded)|overloaded_error|HTTP(?: status)?[ :]+50[0234])\b/i],
  configuration_error: [
    /\b(?:invalid (?:runtime )?config(?:uration)?|unsupported configuration format)\b/i,
    /\bfailed to (?:read|parse|load) (?:the )?config(?:uration)?\b/i,
  ],
};

export type RuntimeCheckFailure = keyof typeof failurePatterns;

/** Classifies explicit CLI diagnostics. Missing usage data and generic exit
 * codes give no evidence about an account's subscription. */
export function classifyRuntimeCheckFailure(detail: string | undefined): RuntimeCheckFailure | undefined {
  if (!detail) return undefined;
  for (const reason of Object.keys(failurePatterns) as RuntimeCheckFailure[]) {
    if (failurePatterns[reason].some((pattern) => pattern.test(detail))) return reason;
  }
  return undefined;
}
