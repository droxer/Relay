"use client";

// The app's styles and English catalogue load with the signed-in entry.
import "./styles/app.css";
import "./i18n/app";

import { lazy, Suspense, useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { DialogProvider } from "./components/ui/DialogProvider";
import { TooltipProvider } from "./components/ui/tooltip";
import { PersonalSpaceProvider } from "./components/PersonalSpaceProvider";
import { BuildUpdateNotice } from "./components/BuildUpdateNotice";
import { AuthChecking } from "./components/AuthChecking";
import { AuthenticatedApp } from "./AuthenticatedApp";
import { applyTheme, normalizeLanguage, readTokens } from "./lib/appStorage";
import { deviceApprovalCode } from "./lib/appRoute";
import { useRelayStore } from "./lib/store";
import { useMutationError } from "./hooks/useMutationError";
import { useLocationPathname } from "./hooks/useLocationPathname";
import { useLocationSearch } from "./hooks/useLocationSearch";
import { useUserPreferences } from "./hooks/useUserPreferences";
import type { CurrentUser } from "./types";

const DeviceApproval = lazy(() => import("./components/computer/DeviceApproval")
  .then(module => ({ default: module.DeviceApproval })));

/**
 * Dialogs, toasts, and tooltips ride the app chunk, not the page's own code,
 * so a visitor on the landing page or the sign-in screen never loads them.
 */
export function SignedInProviders({ children }: { children: ReactNode }) {
  return (
    // One tooltip provider for the app, so the delay before the FIRST
    // tooltip opens is paid once and moving between neighbouring icon
    // buttons swaps the popup instead of re-waiting per control.
    <TooltipProvider>
      <DialogProvider>
        <BuildUpdateNotice />
        {children}
      </DialogProvider>
    </TooltipProvider>
  );
}

interface AppProps {
  user: CurrentUser;
  setUser: (user: CurrentUser | null) => void;
  personalClient: QueryClient;
  onInitialScreenReady?: () => void;
}

export function App(props: AppProps) {
  return (
    <SignedInProviders>
      <SignedInScreen {...props} />
    </SignedInProviders>
  );
}

function SignedInScreen({ user, setUser, personalClient, onInitialScreenReady }: AppProps) {
  const { t, i18n } = useTranslation();
  const { reportMutationError } = useMutationError();
  const setSelectedUser = useRelayStore((s) => s.setSelectedUser);
  const setTokens = useRelayStore((s) => s.setTokens);
  const pathname = useLocationPathname();
  const search = useLocationSearch();
  const preferences = useUserPreferences({
    mounted: true,
    i18n,
    setUser,
    reportMutationError,
    saveErrorMessage: t("errors.save_preferences"),
  });
  const [preferencesReady, setPreferencesReady] = useState(false);
  const userId = user.id;
  // The id the thread views select by: the user's own id, else their login.
  const selectionId = user.userId ?? user.username;

  const { invalidate: invalidatePreferences, adopt: adoptPreferences } = preferences;
  useEffect(() => {
    invalidatePreferences(userId);
    return () => invalidatePreferences(null);
  }, [invalidatePreferences, userId]);

  useEffect(() => {
    if (preferencesReady) return;

    const nextTheme = user.theme ?? "system";
    const nextLanguage = normalizeLanguage(user.language);
    adoptPreferences({ theme: nextTheme, language: nextLanguage });
    applyTheme(nextTheme);
    document.documentElement.lang = nextLanguage;
    const languageChange = i18n.language === nextLanguage
      ? Promise.resolve()
      : i18n.changeLanguage(nextLanguage);
    let cancelled = false;
    void languageChange
      .catch((error: unknown) => console.error("[relay] language change failed", error))
      .finally(() => { if (!cancelled) setPreferencesReady(true); });
    return () => { cancelled = true; };
  }, [adoptPreferences, i18n, preferencesReady, user]);

  useLayoutEffect(() => {
    if (preferencesReady) onInitialScreenReady?.();
  }, [onInitialScreenReady, preferencesReady]);

  // Keyed on the id, not the user object: an auth refetch hands back a new
  // object for the same person, and re-reading storage for it was waste.
  useEffect(() => {
    setTokens(readTokens());
    // The logged-in user's threads are the sessions they own. Pin the
    // selection to self so the chat view always shows the current user's own
    // work (never another user's).
    if (selectionId) setSelectedUser(selectionId);
  }, [selectionId, setTokens, setSelectedUser]);

  if (!preferencesReady) return onInitialScreenReady ? null : <AuthChecking />;

  const deviceCode = deviceApprovalCode(pathname ?? "", search ?? "");
  if (deviceCode) return (
    <Suspense fallback={<AuthChecking />}>
      <DeviceApproval code={deviceCode} user={user} />
    </Suspense>
  );
  return <PersonalSpaceProvider client={personalClient}>
    <AuthenticatedApp user={user} setUser={setUser} preferences={preferences} />
  </PersonalSpaceProvider>;
}
