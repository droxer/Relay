"use client";

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { QueryClient, useQueryClient } from "@tanstack/react-query";
import { useAuthRedirect } from "../hooks/useAuthRedirect";
import { AUTH_CAPABILITIES_QUERY_KEY, useAuthSession } from "../hooks/useAuthSession";
import { useLocationPathname } from "../hooks/useLocationPathname";
import i18n from "../i18n";
import { deviceApprovalCode, isLandingPath, parseAppPath } from "../lib/appRoute";
import { applyTheme, normalizeLanguage, readLanguage, readSignedInHint, readTheme, writeLanguage, writeTheme, type Language, type Theme } from "../lib/appStorage";
import { registerPwaServiceWorker } from "../lib/pwa";
import { preloadRouteChunks } from "../lib/routeChunks";
import { configurePersonalQueryCache } from "../lib/personalQueryCache";
import { preloadSessionSnapshot } from "../lib/sessionSnapshotRequest";
import { AuthChecking } from "./AuthChecking";
import { preloadMarkdown } from "./markdownLoader";

const loadApp = () => import("../App");
const loadAuthScreens = () => import("./AuthScreens");
const loadLanding = () => import("./landing/LandingScreen");

type ScreenLoad<Module> = { module: Module } | { error: unknown };

/** Reveal a resolved screen directly so the auth gate adds no Suspense delay. */
function useScreen<Module>(load: () => Promise<Module>, needed: boolean): Module | undefined {
  const [result, setResult] = useState<ScreenLoad<Module>>();
  useEffect(() => {
    if (!needed || result) return;
    let current = true;
    load().then(
      (module) => { if (current) setResult({ module }); },
      (error: unknown) => { if (current) setResult({ error }); },
    );
    return () => { current = false; };
  }, [load, needed, result]);
  if (needed && result && "error" in result) throw result.error;
  return result && "module" in result ? result.module : undefined;
}

function changeTheme(theme: Theme) {
  applyTheme(theme);
  writeTheme(theme);
}

function changeLanguage(language: Language) {
  writeLanguage(language);
  document.documentElement.lang = language;
  void i18n.changeLanguage(language).catch(() => undefined);
}

export function RelayEntry({ landingPreview }: { landingPreview: ReactNode }) {
  const pathname = useLocationPathname();
  const { user, authChecked, setUser } = useAuthSession();
  const [hasOpened, setHasOpened] = useState(false);
  const [publicLanguageReady, setPublicLanguageReady] = useState(false);
  const markOpened = useCallback(() => setHasOpened(true), []);
  const landing = pathname !== null && isLandingPath(pathname);
  const location = pathname === null ? null : parseAppPath(pathname);
  const onAuthPage = Boolean(location?.login || location?.publicPage);
  const signedIn = user !== null;
  const showLanding = !signedIn && landing && (authChecked || !readSignedInHint());
  const admin = user?.role === "admin";
  const accountId = user?.id;
  const authClient = useQueryClient();
  const personalClient = useMemo(() => {
    if (!accountId) return null;
    const client = new QueryClient({ defaultOptions: authClient.getDefaultOptions() });
    configurePersonalQueryCache(client);
    const flags = authClient.getQueryData(AUTH_CAPABILITIES_QUERY_KEY);
    if (flags) client.setQueryData(AUTH_CAPABILITIES_QUERY_KEY, flags);
    return client;
  }, [accountId, authClient]);
  useEffect(() => () => personalClient?.clear(), [personalClient]);

  useAuthRedirect({ ready: pathname !== null && authChecked, signedIn, pathname });
  useEffect(() => { void registerPwaServiceWorker(); }, []);

  useEffect(() => {
    if (signedIn) return;
    const language = readLanguage();
    document.documentElement.lang = language;
    let current = true;
    const ready = i18n.language === language ? Promise.resolve() : i18n.changeLanguage(language);
    void ready.catch(() => undefined).then(() => { if (current) setPublicLanguageReady(true); });
    const scheme = window.matchMedia?.("(prefers-color-scheme: dark)");
    const onChange = () => {
      if (readTheme() === "system") applyTheme("system");
    };
    scheme?.addEventListener("change", onChange);
    return () => {
      current = false;
      scheme?.removeEventListener("change", onChange);
    };
  }, [signedIn]);

  const app = useScreen(loadApp, signedIn);
  const landingScreen = useScreen(loadLanding, showLanding);
  const auth = useScreen(loadAuthScreens,
    location !== null && !signedIn && !landing && (authChecked || onAuthPage));

  // The redirect above resolves returnTo before these downloads start.
  // Load route code alongside the app and any route data requests.
  useEffect(() => {
    if (!personalClient) return;
    const destination = parseAppPath(window.location.pathname);
    const { route, sessionId, notFound } = destination;
    const adminOnly = route === "admin";
    if (!notFound && (!adminOnly || admin)
      && !deviceApprovalCode(window.location.pathname, window.location.search)) {
      preloadRouteChunks(destination);
      if (sessionId) {
        preloadMarkdown();
        if (!app) preloadSessionSnapshot(personalClient, sessionId);
      }
    }
  }, [admin, app, pathname, personalClient]);

  useEffect(() => {
    if (!user || app) return;
    const language = normalizeLanguage(user.language);
    if (i18n.language !== language) void i18n.changeLanguage(language).catch(() => undefined);
  }, [app, user]);

  const keepLandingPreview = pathname === null || showLanding && (!landingScreen || !hasOpened && !publicLanguageReady);
  let publicScreen;
  if (showLanding && landingScreen && !keepLandingPreview) {
    publicScreen = <landingScreen.LandingScreen onThemeChange={changeTheme} onLanguageChange={changeLanguage} />;
  } else if (!signedIn && authChecked && auth) {
    publicScreen = <auth.AuthScreens publicPage={location?.publicPage} onAuthenticated={setUser} />;
  }
  if (publicScreen && !hasOpened) setHasOpened(true);

  return (
    <>
      {keepLandingPreview && landingPreview}
      {!hasOpened && <AuthChecking startup />}
      {user && personalClient && app ? (
        <app.App user={user} setUser={setUser} personalClient={personalClient} key={user.id} onInitialScreenReady={hasOpened ? undefined : markOpened} />
      ) : publicScreen ?? (hasOpened ? <AuthChecking /> : null)}
    </>
  );
}
