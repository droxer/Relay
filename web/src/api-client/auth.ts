import type { Language, Theme } from "../lib/appStorage.ts";
import type { OnboardingPatch } from "../lib/onboarding.ts";
import type { CurrentUser, HomeSnoozesPatch } from "../types.ts";
import { takeEarlyAuthProbe } from "../lib/earlyAuthProbe.ts";
import { apiJson, cancelMessageDeliveryRetries, readApiResponse } from "./client.ts";

/** What a signed-out visitor may do. A flag absent on an older backend reads
    as off. `passwordResetEnabled` is true only while the server can email. */
export interface AuthStatus {
  requiresBootstrap: boolean;
  waitlistEnabled: boolean;
  passwordResetEnabled: boolean;
}

export async function getAuthStatus(signal?: AbortSignal): Promise<AuthStatus> {
  const status = await apiJson<Partial<AuthStatus>>("/auth/status", { signal });
  return {
    requiresBootstrap: status.requiresBootstrap === true,
    waitlistEnabled: status.waitlistEnabled === true,
    passwordResetEnabled: status.passwordResetEnabled === true,
  };
}

/** Server switches every signed-in user's UI depends on. */
export interface SessionCapabilities {
  /** False when the server limits new automation triggers to schedules. */
  automationTriggers?: boolean;
}

type MeResponse = { authenticated: boolean; user?: CurrentUser; capabilities?: SessionCapabilities };

export async function getMe(signal?: AbortSignal): Promise<MeResponse> {
  // The first probe of a page load reuses the request the HTML already started.
  const early = takeEarlyAuthProbe();
  if (early) return readApiResponse<MeResponse>(await early, "GET /auth/me");
  return apiJson<MeResponse>("/auth/me", { signal });
}

export function updateUserPreferences(input: { avatarPreset?: string; theme?: Theme; language?: Language; onboarding?: OnboardingPatch; homeSnoozes?: HomeSnoozesPatch }): Promise<{ user: CurrentUser }> {
  return apiJson<{ user: CurrentUser }>("/auth/preferences", {
    method: "PATCH",
    body: input,
  });
}

export function bootstrapUser(input: { token: string; username: string; password: string; email: string }): Promise<{ user: CurrentUser }> {
  return apiJson<{ user: CurrentUser }>("/auth/bootstrap", {
    method: "POST",
    body: input,
  });
}

export function login(input: { username: string; password: string }): Promise<{ user: CurrentUser }> {
  return apiJson<{ user: CurrentUser }>("/auth/login", {
    method: "POST",
    body: input,
  });
}

export function logout(): Promise<{ ok: boolean }> {
  cancelMessageDeliveryRetries();
  return apiJson<{ ok: boolean }>("/auth/logout", { method: "POST" });
}

/* ---------- Password reset (public) ------------------------------------ */

/** Ask for a reset link. The answer is the same `202` whether or not an
    account matched, so the caller must not read anything into it. */
export function requestPasswordReset(input: { identifier: string; locale?: string }): Promise<{ ok: true }> {
  return apiJson<{ ok: true }>("/auth/password-reset", { method: "POST", body: input });
}

/** Who a live link resets. The token travels in a POST body, never the path,
    so no access log keeps a redeemable link. */
export function getPasswordReset(token: string, signal?: AbortSignal): Promise<{ reset: PasswordResetLink }> {
  return apiJson<{ reset: PasswordResetLink }>("/auth/password-reset/lookup", {
    method: "POST",
    body: { token },
    signal,
  });
}

/** Set the new password. It signs every session out and signs nobody in. */
export function completePasswordReset(token: string, password: string): Promise<{ ok: true; username: string }> {
  return apiJson<{ ok: true; username: string }>("/auth/password-reset/complete", {
    method: "POST",
    body: { token, password },
  });
}

export interface PasswordResetLink {
  username: string;
  expiresAt: string;
}

export function updateAccountProfile(input: { displayName: string; displayRole?: string }): Promise<{ user: CurrentUser }> {
  return apiJson("/auth/profile", { method: "PATCH", body: input });
}

export function changePassword(input: { currentPassword: string; newPassword: string }): Promise<{ ok: boolean }> {
  return apiJson("/auth/password", { method: "POST", body: input });
}
export interface GitHubConnectionStatus {
  comingSoon?: boolean;
  configured: boolean;
  connected: boolean;
  login: string | null;
  manageUrl: string | null;
  reconnectRequired?: boolean;
}

export function getGitHubConnection(): Promise<GitHubConnectionStatus> {
  return apiJson("/account/github");
}

export function startGitHubConnection(returnTo: string): Promise<{ authorizeUrl: string }> {
  return apiJson("/account/github/connect", { method: "POST", body: { returnTo } });
}

export function disconnectGitHub(): Promise<{ connected: false }> {
  return apiJson("/account/github", { method: "DELETE" });
}
