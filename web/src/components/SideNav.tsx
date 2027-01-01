import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  ActionSearch,
  ICON,
  NavAdmin,
  NavAgents,
  NavBacklog,
  NavChannels,
  NavComputer,
  NavConnections,
  NavHome,
  NavLogout,
  NavMore,
  NavPreferences,
  NavProjects,
  NavRoutine,
  NavSidebarCollapse,
  NavSkills,
  NavSidebarExpand,
  NavThreads,
  NavWorkflows,
} from "./icons";
import { Drawer } from "@/components/ui/Drawer";
import { CHANNELS_ENABLED } from "../lib/features";
import { RelayMark } from "./RelayMark";
import { countBadgeText } from "../lib/countBadge";
import { commandShortcutLabel } from "../lib/shortcuts";
import { isAtTabRoot, scrollPanesToTop } from "../lib/tabReselect";
import { Button } from "@/components/ui/button";
import { useOptionalDialogs } from "@/components/ui/DialogProvider";
import { ResizeHandle } from "@/components/ui/ResizeHandle";
import { MobileMoreSheet, type MoreSheetGroup, type MoreSheetRoute } from "./MobileMoreSheet";
import type { AppRoute } from "../lib/viewTypes";
import {
  clampSidenavWidth, maxSidenavWidth, SIDENAV_WIDTH_DEFAULT, SIDENAV_WIDTH_MAX, SIDENAV_WIDTH_MIN,
} from "../lib/sidenav";
import { chatColumnWidth, viewportWidth } from "../lib/shellMetrics";
import { NotificationBell, type NotificationBellBinding } from "./notifications/NotificationBell";

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

type MoreRoute = MoreSheetRoute & { adminOnly?: boolean };

/** Mobile-only More overflow: the destinations that do not fit the bottom tab
 *  bar, in the same sections and order as the desktop rail, so a person who
 *  knows one layout knows the other. A table rather than repeated <a> blocks:
 *  rows differ only in icon, label, and route, and admin only in being gated. */
const MORE_GROUPS: readonly { labelKey: string; routes: readonly MoreRoute[] }[] = [
  { labelKey: "nav.workspace", routes: [
    { route: "routine", Icon: NavRoutine, labelKey: "nav.routine" },
  ] },
  { labelKey: "nav.workforce", routes: [
    { route: "agents", Icon: NavAgents, labelKey: "nav.agents" },
    { route: "workflows", Icon: NavWorkflows, labelKey: "nav.workflows" },
  ] },
  { labelKey: "nav.infra", routes: [
    { route: "computers", Icon: NavComputer, labelKey: "nav.computers" },
    { route: "skills", Icon: NavSkills, labelKey: "nav.skills" },
    { route: "connections", Icon: NavConnections, labelKey: "connections.title" },
    { route: "channels", Icon: NavChannels, labelKey: "nav.channels" },
  ] },
  { labelKey: "nav.manage", routes: [
    { route: "settings", Icon: NavPreferences, labelKey: "nav.settings" },
    { route: "admin", Icon: NavAdmin, labelKey: "nav.admin", adminOnly: true },
  ] },
];

const MORE_ROUTES: readonly AppRoute[] = MORE_GROUPS.flatMap((group) => group.routes.map(({ route }) => route));

/** The groups a person may open: admin-only rows drop out, and so does any
 *  group that leaves empty. */
function visibleMoreGroups(isAdmin: boolean): MoreSheetGroup[] {
  return MORE_GROUPS
    .map(({ labelKey, routes }) => ({
      labelKey,
      routes: routes.filter(({ route, adminOnly }) =>
        isAdmin || (!adminOnly && (route !== "channels" || CHANNELS_ENABLED))),
    }))
    .filter(({ routes }) => routes.length > 0);
}

// Left rail: brand, collapse toggle, route nav, settings/logout. Owns its own
// collapsed-state hover tooltip (only shown while the rail is collapsed).
export function SideNav({ sidenavExpanded, compactRail = false, setSidenavExpanded, width, onResize, onResizeActive, route: workspaceRoute, threadOpen = false, onNavigateRoute, hrefForRoute, isAdmin, onLogout, onOpenCommandMenu, onboarding = null, onOpenOnboarding, notifications, homeNeedsYou = 0 }: {
  sidenavExpanded: boolean;
  compactRail?: boolean;
  setSidenavExpanded: (expanded: boolean) => void;
  width: number;
  onResize: (width: number, commit: boolean) => void;
  onResizeActive: (active: boolean) => void;
  /** null on a page that is not found: no destination is current. */
  route: AppRoute | null;
  /** An open Thread belongs to Threads regardless of its workspace URL. */
  threadOpen?: boolean;
  onNavigateRoute: (route: AppRoute) => void;
  hrefForRoute: (route: AppRoute) => string;
  isAdmin: boolean;
  onLogout: () => void;
  onOpenCommandMenu: () => void;
  /** Setup progress while the onboarding wizard is active; null hides the chip. */
  onboarding?: { done: number; total: number } | null;
  onOpenOnboarding?: () => void;
  notifications?: NotificationBellBinding;
  /** Home's "needs you" count; zero draws no badge. */
  homeNeedsYou?: number;
}) {
  const { t } = useTranslation();
  const dialogs = useOptionalDialogs();
  const route = threadOpen && workspaceRoute ? "main" : workspaceRoute;
  const [navTooltip, setNavTooltip] = useState<{ text: string; x: number; y: number; side: "right" | "bottom" } | null>(null);
  const tooltipSuppressRef = useRef<HTMLElement | null>(null);
  const [setupOpen, setSetupOpen] = useState(false);
  function openChannelSetup() {
    hideNavTooltip();
    setSetupOpen(true);
  }
  const [moreOpen, setMoreOpen] = useState(false);

  useEffect(() => {
    if (!navTooltip) return;
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      tooltipSuppressRef.current = document.activeElement as HTMLElement | null;
      setNavTooltip(null);
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [navTooltip]);

  /* `always` is for chrome icon buttons: they stay unlabelled in BOTH rail
     states, so their hint cannot be gated on the rail being collapsed the way
     a labelled nav row's is. */
  function showNavTooltip(text: string, el: HTMLElement, always = false, side: "right" | "bottom" = "right") {
    if (sidenavExpanded && !always) return;
    if (tooltipSuppressRef.current === el) return;
    const rect = el.getBoundingClientRect();
    setNavTooltip(
      side === "bottom"
        ? { text, x: rect.left + rect.width / 2, y: rect.bottom + 8, side }
        : { text, x: rect.right + 12, y: rect.top + rect.height / 2, side },
    );
  }
  function hideNavTooltip() {
    tooltipSuppressRef.current = null;
    setNavTooltip(null);
  }
  function onMoreOpenChange(open: boolean) {
    if (open) hideNavTooltip();
    setMoreOpen(open);
  }
  function handleRouteClick(event: MouseEvent<HTMLAnchorElement>, nextRoute: AppRoute) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    /* The tab you are on, tapped again at its root: the URL cannot change,
       so do what a native tab bar does and scroll the screen to its top. */
    if (nextRoute === route && isAtTabRoot(hrefForRoute(nextRoute), window.location)) {
      const panel = event.currentTarget.closest(".sidenav-panel");
      const shell = event.currentTarget.closest(".messenger-shell");
      if (shell) scrollPanesToTop(shell, { exclude: panel, smooth: !window.matchMedia?.(REDUCED_MOTION_QUERY).matches });
      return;
    }
    onNavigateRoute(nextRoute);
  }

  /* Ceiling measured against the live chat column — read once per gesture and
     once per key press, never per pointer move. */
  const sidenavCeiling = useCallback(() => maxSidenavWidth(width, chatColumnWidth(), viewportWidth()), [width]);

  const moreActive = route !== null && MORE_ROUTES.includes(route);
  const commandMenuHint = `${t("command.title")} · ${commandShortcutLabel()}`;
  const homeBadge = countBadgeText(homeNeedsYou);

  const isOnboarding = onboarding !== null && onboarding.done < onboarding.total;

  async function handleLogoutClick() {
    hideNavTooltip();
    if (moreOpen) onMoreOpenChange(false);
    if (dialogs) {
      const confirmed = await dialogs.confirm({
        title: t("nav.logout"),
        confirmLabel: t("nav.logout"),
        cancelLabel: t("dialog.cancel"),
      });
      if (!confirmed) return;
    }
    onLogout();
  }

  return (
    <aside
      className="sidenav-panel"
      aria-label={t("nav.brand")}
      data-expanded={sidenavExpanded ? "true" : "false"}
      data-onboarding={isOnboarding ? "true" : undefined}
    >
      <div className="sidenav-brand-row">
        <div className="sidenav-brand" aria-hidden="true">
          <span className="sidenav-brand-mark"><RelayMark size={ICON.xl} tone="brand" /></span>
          <span className="sidenav-brand-copy">
            <span className="sidenav-brand-word sr-only">Relay</span>
          </span>
        </div>
        {sidenavExpanded ? (
          <div className="sidenav-header-actions">
            <button
              type="button"
              className="sidenav-header-btn sidenav-search"
              data-nav="command"
              aria-label={t("command.title")}
              onClick={() => {
                hideNavTooltip();
                onOpenCommandMenu();
              }}
              onMouseEnter={(e) => showNavTooltip(commandMenuHint, e.currentTarget, true, "bottom")}
              onMouseLeave={hideNavTooltip}
              onFocus={(e) => showNavTooltip(commandMenuHint, e.currentTarget, true, "bottom")}
              onBlur={hideNavTooltip}
            >
              <ActionSearch size={ICON.lg} />
            </button>
            {!compactRail ? (
              <Button
                type="button"
                variant="ghost"
                className="sidenav-header-btn sidenav-toggle"
                data-nav="collapse"
                aria-label={t("nav.collapse_sidebar")}
                onClick={() => {
                  hideNavTooltip();
                  setSidenavExpanded(false);
                }}
                onMouseEnter={(e) => showNavTooltip(t("nav.collapse_sidebar"), e.currentTarget, true, "bottom")}
                onMouseLeave={hideNavTooltip}
                onFocus={(e) => showNavTooltip(t("nav.collapse_sidebar"), e.currentTarget, true, "bottom")}
                onBlur={hideNavTooltip}
              >
                <NavSidebarCollapse size={ICON.lg} />
                <span className="sr-only">{t("nav.collapse")}</span>
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      {!compactRail && !sidenavExpanded ? (
        <Button
          type="button"
          variant="ghost"
          className="sidenav-btn sidenav-toggle"
          data-nav="collapse"
          aria-label={t("nav.expand_sidebar")}
          onClick={() => {
            hideNavTooltip();
            setSidenavExpanded(true);
          }}
          onMouseEnter={(e) => showNavTooltip(t("nav.expand_sidebar"), e.currentTarget, true)}
          onMouseLeave={hideNavTooltip}
          onFocus={(e) => showNavTooltip(t("nav.expand_sidebar"), e.currentTarget, true)}
          onBlur={hideNavTooltip}
        >
          <NavSidebarExpand size={ICON.lg} />
          <span className="sr-only">{t("nav.expand")}</span>
        </Button>
      ) : null}
      {!sidenavExpanded ? (
        <button
          type="button"
          className="sidenav-search"
          data-nav="command"
          aria-label={t("command.title")}
          onClick={() => {
            hideNavTooltip();
            onOpenCommandMenu();
          }}
          onMouseEnter={(e) => showNavTooltip(commandMenuHint, e.currentTarget)}
          onMouseLeave={hideNavTooltip}
          onFocus={(e) => showNavTooltip(commandMenuHint, e.currentTarget)}
          onBlur={hideNavTooltip}
        >
          <ActionSearch size={ICON.lg} />
        </button>
      ) : null}
      <nav className="sidenav-nav" aria-label={t("nav.workspace_label")}>
        <div className="sidenav-group" role="group">
          <a
            className={`sidenav-btn ${route === "home" ? "active" : ""}`}
            data-nav="home"
            href={hrefForRoute("home")}
            aria-label={homeNeedsYou ? t("nav.home_needs_you", { count: homeNeedsYou }) : t("nav.home")}
            aria-current={route === "home" ? "page" : undefined}
            onClick={(event) => handleRouteClick(event, "home")}
            onMouseEnter={(e) => showNavTooltip(t("nav.home"), e.currentTarget)}
            onMouseLeave={hideNavTooltip}
            onFocus={(e) => showNavTooltip(t("nav.home"), e.currentTarget)}
            onBlur={hideNavTooltip}
          >
            <NavHome size={ICON.nav} />
            <span className="sidenav-label sr-only">{t("nav.home")}</span>
            {homeBadge ? <span className="count-badge sidenav-count tnum" aria-hidden="true">{homeBadge}</span> : null}
          </a>
          <a
            className={`sidenav-btn ${route === "main" ? "active" : ""}`}
            data-nav="threads"
            href={hrefForRoute("main")}
            aria-label={t("nav.threads")}
            aria-current={route === "main" ? "page" : undefined}
            onClick={(event) => handleRouteClick(event, "main")}
            onMouseEnter={(e) => showNavTooltip(t("nav.threads"), e.currentTarget)}
            onMouseLeave={hideNavTooltip}
            onFocus={(e) => showNavTooltip(t("nav.threads"), e.currentTarget)}
            onBlur={hideNavTooltip}
          >
            <NavThreads size={ICON.nav} />
            <span className="sidenav-label sr-only">{t("nav.threads")}</span>
          </a>
        </div>
        <div className="sidenav-group sidenav-group--separated" role="group" aria-label={t("nav.workspace")}>
          <span className="sidenav-group-label sr-only" aria-hidden="true">{t("nav.workspace")}</span>
          <a
            className={`sidenav-btn ${route === "backlog" ? "active" : ""}`}
            data-nav="backlog"
            href={hrefForRoute("backlog")}
            aria-label={t("nav.backlog")}
            aria-current={route === "backlog" ? "page" : undefined}
            onClick={(event) => handleRouteClick(event, "backlog")}
            onMouseEnter={(e) => showNavTooltip(t("nav.backlog"), e.currentTarget)}
            onMouseLeave={hideNavTooltip}
            onFocus={(e) => showNavTooltip(t("nav.backlog"), e.currentTarget)}
            onBlur={hideNavTooltip}
          >
            <NavBacklog size={ICON.nav} />
            <span className="sidenav-label sr-only">{t("nav.backlog")}</span>
          </a>
          <a
            className={`sidenav-btn sidenav-secondary-item ${route === "routine" ? "active" : ""}`}
            data-nav="routine"
            href={hrefForRoute("routine")}
            aria-label={t("nav.routine")}
            aria-current={route === "routine" ? "page" : undefined}
            onClick={(event) => handleRouteClick(event, "routine")}
            onMouseEnter={(e) => showNavTooltip(t("nav.routine"), e.currentTarget)}
            onMouseLeave={hideNavTooltip}
            onFocus={(e) => showNavTooltip(t("nav.routine"), e.currentTarget)}
            onBlur={hideNavTooltip}
          >
            <NavRoutine size={ICON.nav} />
            <span className="sidenav-label sr-only">{t("nav.routine")}</span>
          </a>
          <a
            className={`sidenav-btn ${route === "projects" ? "active" : ""}`}
            data-nav="projects"
            href={hrefForRoute("projects")}
            aria-label={t("project.projects")}
            aria-current={route === "projects" ? "page" : undefined}
            onClick={(event) => handleRouteClick(event, "projects")}
            onMouseEnter={(e) => showNavTooltip(t("project.projects"), e.currentTarget)}
            onMouseLeave={hideNavTooltip}
            onFocus={(e) => showNavTooltip(t("project.projects"), e.currentTarget)}
            onBlur={hideNavTooltip}
          >
            <NavProjects size={ICON.nav} />
            <span className="sidenav-label sr-only">{t("project.projects")}</span>
          </a>
        </div>
        <div className="sidenav-group sidenav-group--separated" role="group" aria-label={t("nav.workforce")}>
          <span className="sidenav-group-label sr-only" aria-hidden="true">{t("nav.workforce")}</span>
          <a
            className={`sidenav-btn sidenav-secondary-item ${route === "agents" ? "active" : ""}`}
            data-nav="agents"
            href={hrefForRoute("agents")}
            aria-label={t("nav.agents")}
            aria-current={route === "agents" ? "page" : undefined}
            onClick={(event) => handleRouteClick(event, "agents")}
            onMouseEnter={(e) => showNavTooltip(t("nav.agents"), e.currentTarget)}
            onMouseLeave={hideNavTooltip}
            onFocus={(e) => showNavTooltip(t("nav.agents"), e.currentTarget)}
            onBlur={hideNavTooltip}
          >
            <NavAgents size={ICON.nav} />
            <span className="sidenav-label sr-only">{t("nav.agents")}</span>
          </a>
          <a
            className={`sidenav-btn sidenav-secondary-item ${route === "workflows" ? "active" : ""}`}
            data-nav="workflows"
            href={hrefForRoute("workflows")}
            aria-label={t("nav.workflows")}
            aria-current={route === "workflows" ? "page" : undefined}
            onClick={(event) => handleRouteClick(event, "workflows")}
            onMouseEnter={(event) => showNavTooltip(t("nav.workflows"), event.currentTarget)}
            onMouseLeave={hideNavTooltip}
            onFocus={(event) => showNavTooltip(t("nav.workflows"), event.currentTarget)}
            onBlur={hideNavTooltip}
          >
            <NavWorkflows size={ICON.nav} />
            <span className="sidenav-label sr-only">{t("nav.workflows")}</span>
          </a>
        </div>
        <div className="sidenav-group sidenav-group--separated" role="group" aria-label={t("nav.infra")}>
          <span className="sidenav-group-label sidenav-overflow-item sr-only" aria-hidden="true">{t("nav.infra")}</span>
          <a
            className={`sidenav-btn sidenav-secondary-item sidenav-overflow-item ${route === "computers" ? "active" : ""}`}
            data-nav="computers"
            href={hrefForRoute("computers")}
            aria-label={t("nav.computers")}
            aria-current={route === "computers" ? "page" : undefined}
            onClick={(event) => handleRouteClick(event, "computers")}
            onMouseEnter={(e) => showNavTooltip(t("nav.computers"), e.currentTarget)}
            onMouseLeave={hideNavTooltip}
            onFocus={(e) => showNavTooltip(t("nav.computers"), e.currentTarget)}
            onBlur={hideNavTooltip}
          >
            <NavComputer size={ICON.nav} />
            <span className="sidenav-label sr-only">{t("nav.computers")}</span>
          </a>
          <a
            className={`sidenav-btn sidenav-secondary-item sidenav-overflow-item ${route === "skills" ? "active" : ""}`}
            data-nav="skills"
            href={hrefForRoute("skills")}
            aria-label={t("nav.skills")}
            aria-current={route === "skills" ? "page" : undefined}
            onClick={(event) => handleRouteClick(event, "skills")}
            onMouseEnter={(e) => showNavTooltip(t("nav.skills"), e.currentTarget)}
            onMouseLeave={hideNavTooltip}
            onFocus={(e) => showNavTooltip(t("nav.skills"), e.currentTarget)}
            onBlur={hideNavTooltip}
          >
            <NavSkills size={ICON.nav} />
            <span className="sidenav-label sr-only">{t("nav.skills")}</span>
          </a>
          <a
            className={`sidenav-btn sidenav-secondary-item sidenav-overflow-item ${route === "connections" ? "active" : ""}`}
            data-nav="connections"
            href={hrefForRoute("connections")}
            aria-label={t("connections.title")}
            aria-current={route === "connections" ? "page" : undefined}
            onClick={(event) => handleRouteClick(event, "connections")}
            onMouseEnter={(e) => showNavTooltip(t("connections.title"), e.currentTarget)}
            onMouseLeave={hideNavTooltip}
            onFocus={(e) => showNavTooltip(t("connections.title"), e.currentTarget)}
            onBlur={hideNavTooltip}
          >
            <NavConnections size={ICON.nav} />
            <span className="sidenav-label sr-only">{t("connections.title")}</span>
          </a>
          {CHANNELS_ENABLED ? (
            <a
              className={`sidenav-btn sidenav-secondary-item sidenav-overflow-item ${route === "channels" ? "active" : ""}`}
              data-nav="channels"
              href={hrefForRoute("channels")}
              aria-label={t("nav.channels")}
              aria-current={route === "channels" ? "page" : undefined}
              onClick={(event) => handleRouteClick(event, "channels")}
              onMouseEnter={(e) => showNavTooltip(t("nav.channels"), e.currentTarget)}
              onMouseLeave={hideNavTooltip}
              onFocus={(e) => showNavTooltip(t("nav.channels"), e.currentTarget)}
              onBlur={hideNavTooltip}
            >
              <NavChannels size={ICON.nav} />
              <span className="sidenav-label sr-only">{t("nav.channels")}</span>
            </a>
          ) : isAdmin && (
            <Button type="button" variant="ghost" aria-haspopup="dialog"
              className="sidenav-btn sidenav-secondary-item sidenav-overflow-item"
              data-nav="channels"
              aria-label={t("nav.channels")}
              onClick={openChannelSetup}
              onMouseEnter={(e) => showNavTooltip(t("nav.channels"), e.currentTarget)}
              onMouseLeave={hideNavTooltip}
              onFocus={(e) => showNavTooltip(t("nav.channels"), e.currentTarget)}
              onBlur={hideNavTooltip}
            >
              <NavChannels size={ICON.nav} />
              <span className="sidenav-label sr-only">{t("nav.channels")}</span>
            </Button>
          )}
        </div>
        {/* Mobile-only: the destinations that do not fit the bottom tab bar. */}
        <div className="sidenav-group sidenav-group--more" role="group" aria-label={t("nav.more_label")}>
          {/* Opens the More sheet (MobileMoreSheet), rendered below. */}
          <Button
            type="button"
            variant="ghost"
            className={`sidenav-btn sidenav-more-btn ${moreActive || moreOpen ? "active" : ""}`}
            data-nav="more"
            aria-label={t("nav.more_label")}
            aria-haspopup="dialog"
            aria-expanded={moreOpen}
            onClick={() => onMoreOpenChange(true)}
          >
            <NavMore size={ICON.nav} />
            <span className="sidenav-label sr-only">{t("nav.more")}</span>
          </Button>
        </div>
      </nav>
      <div className="sidenav-bottom">
        {/* Setup is still underway: one square back to the wizard, wherever
            the person has wandered. Hidden once the wizard is dismissed. */}
        {onboarding && onOpenOnboarding ? (
          <Button
            type="button"
            variant="ghost"
            className="sidenav-btn sidenav-onboarding"
            data-nav="onboarding"
            aria-label={t("onboarding.chip", onboarding)}
            onClick={() => {
              hideNavTooltip();
              onOpenOnboarding();
            }}
            onMouseEnter={(e) => showNavTooltip(t("onboarding.chip", onboarding), e.currentTarget, true)}
            onMouseLeave={hideNavTooltip}
            onFocus={(e) => showNavTooltip(t("onboarding.chip", onboarding), e.currentTarget, true)}
            onBlur={hideNavTooltip}
          >
            <span className="sidenav-onboarding-top" aria-hidden="true">
              <span className="sidenav-onboarding-label">{t("onboarding.eyebrow")}</span>
              <span className="sidenav-onboarding-count tnum">{onboarding.done}/{onboarding.total}</span>
            </span>
            <span className="sidenav-onboarding-track" aria-hidden="true">
              <span
                style={{ width: `${onboarding.total > 0 ? Math.min(100, Math.round((onboarding.done / onboarding.total) * 100)) : 0}%` }}
              />
            </span>
            <span className="sr-only">{t("onboarding.chip", onboarding)}</span>
          </Button>
        ) : null}
        {notifications ? (
          <NotificationBell
            {...notifications}
            className="sidenav-btn"
            iconSize={ICON.lg}
            side="right"
            align="end"
            triggerProps={{
              onMouseEnter: (e) => showNavTooltip(t("notifications.title"), e.currentTarget, true),
              onMouseLeave: hideNavTooltip,
              onFocus: (e) => showNavTooltip(t("notifications.title"), e.currentTarget, true),
              onBlur: hideNavTooltip,
            }}
          />
        ) : null}
        {/* Settings is a direct footer link; sign-out used to hide inside its
            menu, which made the gear an account surface instead of a
            destination. Two controls, one job each. */}
        <a
          className={`sidenav-btn ${route === "settings" ? "active" : ""}`}
          data-nav="settings"
          href={hrefForRoute("settings")}
          aria-label={t("nav.settings")}
          aria-current={route === "settings" ? "page" : undefined}
          onClick={(event) => handleRouteClick(event, "settings")}
          onMouseEnter={(e) => showNavTooltip(t("nav.settings"), e.currentTarget, true)}
          onMouseLeave={hideNavTooltip}
          onFocus={(e) => showNavTooltip(t("nav.settings"), e.currentTarget, true)}
          onBlur={hideNavTooltip}
        >
          <NavPreferences size={ICON.lg} />
          <span className="sr-only">{t("nav.settings")}</span>
        </a>
        {isAdmin ? (
          <a
            className={`sidenav-btn sidenav-admin ${route === "admin" ? "active" : ""}`}
            data-nav="admin"
            href={hrefForRoute("admin")}
            aria-label={t("nav.admin")}
            aria-current={route === "admin" ? "page" : undefined}
            onClick={(event) => handleRouteClick(event, "admin")}
            onMouseEnter={(e) => showNavTooltip(t("nav.admin"), e.currentTarget, true)}
            onMouseLeave={hideNavTooltip}
            onFocus={(e) => showNavTooltip(t("nav.admin"), e.currentTarget, true)}
            onBlur={hideNavTooltip}
          >
            <NavAdmin size={ICON.lg} />
            <span className="sr-only">{t("nav.admin")}</span>
          </a>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          className="sidenav-btn"
          data-nav="logout"
          aria-label={t("nav.logout")}
          onClick={() => void handleLogoutClick()}
          onMouseEnter={(e) => showNavTooltip(t("nav.logout"), e.currentTarget, true)}
          onMouseLeave={hideNavTooltip}
          onFocus={(e) => showNavTooltip(t("nav.logout"), e.currentTarget, true)}
          onBlur={hideNavTooltip}
        >
          <NavLogout size={ICON.lg} />
          <span className="sr-only">{t("nav.logout")}</span>
        </Button>
      </div>
      {isAdmin && !CHANNELS_ENABLED && setupOpen && (
        <Drawer open title={t("nav.channels")} kicker={t("nav.infra")} onClose={() => setSetupOpen(false)}>
          <div className="grid gap-4 text-sm">
            <p>{t("admin.v2.chat_setup_disabled")}</p>
            <div className="grid gap-1 break-all">
              <code>RELAY_CHANNELS_ENABLED=1</code>
              <code>RELAY_CHAT_SECRET_KEY</code>
            </div>
            <p>{t("admin.v2.chat_setup_web")}</p>
            <code className="break-all">NEXT_PUBLIC_RELAY_CHANNELS_ENABLED=1</code>
            <p>{t("admin.v2.chat_setup_next")}</p>
          </div>
        </Drawer>
      )}
      <MobileMoreSheet
        onChannelSetup={CHANNELS_ENABLED ? undefined : openChannelSetup}
        open={moreOpen}
        onOpenChange={onMoreOpenChange}
        groups={visibleMoreGroups(isAdmin)}
        currentRoute={route}
        hrefForRoute={hrefForRoute}
        onNavigate={handleRouteClick}
        onSearch={onOpenCommandMenu}
        onboarding={onboarding}
        onOpenOnboarding={onOpenOnboarding}
        onLogout={() => void handleLogoutClick()}
      />
      {navTooltip ? createPortal(
        <div
          className="sidenav-tooltip"
          data-side={navTooltip.side}
          role="tooltip"
          style={{ top: navTooltip.y, left: navTooltip.x }}
        >
          {navTooltip.text}
        </div>,
        document.body,
      ) : null}
      {/* Only the expanded rail is resizable — the collapsed rail is a fixed
          icon column with nothing for a drag to reveal. Hidden at <=820px
          with the other separators (responsive.css), where the shell is
          single-column. */}
      {sidenavExpanded ? (
        <ResizeHandle
          className="sidenav-resize"
          label={t("nav.resize_label")}
          width={width}
          min={SIDENAV_WIDTH_MIN}
          max={SIDENAV_WIDTH_MAX}
          defaultWidth={SIDENAV_WIDTH_DEFAULT}
          /* The rail is the leftmost track, so dragging right grows it. */
          grows="inline-end"
          clamp={clampSidenavWidth}
          ceiling={sidenavCeiling}
          onResize={onResize}
          onResizeActive={onResizeActive}
        />
      ) : null}
    </aside>
  );
}
