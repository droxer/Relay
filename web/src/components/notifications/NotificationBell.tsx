"use client";

import { useEffect, useId, useRef, useState, type HTMLAttributes, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { ActionRemove, ICON, NavMore, NavNotifications } from "../icons";
import { StateMark } from "../StateMark";
import { Button } from "@/components/ui/button";
import { useOptionalDialogs } from "@/components/ui/DialogProvider";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { NotificationsController } from "../../hooks/useNotifications";
import type { NotificationTarget, NotificationView } from "../../lib/notifications";
import { countBadgeText } from "../../lib/countBadge";
import { formatThreadStamp } from "../../lib/threadStamp";

/** Plain left click: the app navigates. Anything else (a new tab, a copied
    link) is the browser's. */
function isPlainClick(event: MouseEvent<HTMLAnchorElement>): boolean {
  return !event.defaultPrevented && event.button === 0 && !event.metaKey && !event.altKey && !event.ctrlKey && !event.shiftKey;
}

export type NotificationBellProps = {
  controller: NotificationsController;
  hrefFor: (target: NotificationTarget) => string;
  settingsHref: string;
  onOpenSettings: () => void;
  /** The trigger's chrome: a rail square on desktop, a top-bar glyph on phones. */
  className?: string;
  /** Icon size matched to host chrome (ICON.lg in SideNav footer, ICON.md in mobile top bar). */
  iconSize?: number;
  variant?: "ghost" | "icon";
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  /** Hover/focus handlers for a host that draws its own hint (the side rail). */
  triggerProps?: Pick<HTMLAttributes<HTMLButtonElement>, "onMouseEnter" | "onMouseLeave" | "onFocus" | "onBlur">;
};

/** The bell's data and destinations; each host (rail, top bar) adds its own chrome. */
export type NotificationBellBinding = Pick<NotificationBellProps, "controller" | "hrefFor" | "settingsHref" | "onOpenSettings">;

/**
 * The inbox bell: an unread count over the glyph, and a panel listing the
 * newest notices. Opening a notice marks it read and goes where it points;
 * a row's dismiss button or "Clear all" removes notices from the inbox.
 * The rail and the phone top bar each mount one, over one shared controller.
 */
export function NotificationBell({
  controller,
  hrefFor,
  settingsHref,
  onOpenSettings,
  className,
  iconSize = ICON.md,
  variant = "ghost",
  side = "bottom",
  align = "end",
  triggerProps,
}: NotificationBellProps) {
  const { t, i18n } = useTranslation();
  const dialogs = useOptionalDialogs();
  const [open, setOpen] = useState(false);
  // The panel's clock: read when it opens, so a row's "3m ago" holds still
  // while the person reads it.
  const [now, setNow] = useState(0);
  const headingId = useId();
  const actionsButton = useRef<HTMLButtonElement>(null);
  const settingsLink = useRef<HTMLAnchorElement>(null);
  const { observeInbox, unreadCount } = controller;
  useEffect(() => {
    if (open) return observeInbox();
  }, [observeInbox, open]);
  const badge = countBadgeText(unreadCount);
  const label = unreadCount > 0
    ? t("notifications.bell_unread", { count: unreadCount })
    : t("notifications.title");

  function onOpenChange(next: boolean) {
    if (next) setNow(Date.now());
    setOpen(next);
  }

  function openNotice(event: MouseEvent<HTMLAnchorElement>, notice: NotificationView) {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    setOpen(false);
    controller.open(notice);
  }

  function openSettings(event: MouseEvent<HTMLAnchorElement>) {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    setOpen(false);
    onOpenSettings();
  }

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant={variant}
            className={`notif-bell ${className ?? ""}`}
            data-nav="notifications"
            data-unread={unreadCount > 0 || undefined}
            aria-label={label}
            {...triggerProps}
          >
            <NavNotifications size={iconSize} aria-hidden="true" />
            {badge ? <span className="count-badge notif-bell-badge tnum" aria-hidden="true">{badge}</span> : null}
          </Button>
        }
      />
      <PopoverContent side={side} align={align} className="notif-panel" aria-labelledby={headingId}>
        <header className="notif-head">
          <h2 id={headingId} className="notif-heading strong-caption">{t("notifications.title")}</h2>
          {controller.notices.length > 0 ? <div className="notif-actions">
            {unreadCount > 0 ? (
              <Button type="button" variant="ghost" size="sm" onClick={event => {
                if (event.detail === 0) actionsButton.current?.focus();
                controller.markAllRead();
              }}>
                {t("notifications.mark_all_read")}
              </Button>
            ) : null}
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger render={(
                <Button ref={actionsButton} type="button" variant="ghost" size="icon" aria-label={t("notifications.more_actions")}>
                  <NavMore size={ICON.md} aria-hidden="true" />
                </Button>
              )} />
              <DropdownMenuContent align="end">
                <DropdownMenuItem danger onClick={async event => {
                  const viaKeyboard = event.detail === 0;
                  if (dialogs) {
                    setOpen(false);
                    const confirmed = await dialogs.confirm({
                      title: t("notifications.clear_all"),
                      confirmLabel: t("notifications.clear_all"),
                      cancelLabel: t("dialog.cancel"),
                      tone: "danger",
                    });
                    if (!confirmed) return;
                  } else if (viaKeyboard) {
                    settingsLink.current?.focus();
                  }
                  controller.clearAll();
                }}>{t("notifications.clear_all")}</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div> : null}
        </header>
        <div className="notif-body">
          <NotificationList
            controller={controller}
            hrefFor={hrefFor}
            now={now}
            locale={i18n.language}
            onOpenNotice={openNotice}
            focusFallback={() => settingsLink.current?.focus()}
          />
        </div>
        <footer className="notif-foot">
          <a ref={settingsLink} className="notif-settings-link" href={settingsHref} onClick={openSettings}>
            {t("notifications.settings_link")}
          </a>
        </footer>
      </PopoverContent>
    </Popover>
  );
}

function NotificationList({
  controller,
  hrefFor,
  now,
  locale,
  onOpenNotice,
  focusFallback,
}: {
  controller: NotificationsController;
  hrefFor: (target: NotificationTarget) => string;
  now: number;
  locale: string;
  onOpenNotice: (event: MouseEvent<HTMLAnchorElement>, notice: NotificationView) => void;
  focusFallback: () => void;
}) {
  const { t } = useTranslation();
  const { notices } = controller;
  const failure = controller.isError ? (
    <div className="notif-load-error">
      <p role="alert">{t("notifications.load_failed")}</p>
      <Button type="button" variant="outline" size="sm" onClick={controller.retry} loading={controller.isFetching}>
        {t("notifications.retry")}
      </Button>
    </div>
  ) : null;
  if (notices.length === 0) {
    if (failure) return failure;
    return <p className="notif-empty" role="status">{t(controller.isPending ? "notifications.loading" : "notifications.empty")}</p>;
  }

  function dismiss(event: MouseEvent<HTMLButtonElement>, notice: NotificationView) {
    if (event.detail === 0) {
      const row = event.currentTarget.closest("li");
      const adjacent = row?.nextElementSibling ?? row?.previousElementSibling;
      const button = adjacent?.querySelector<HTMLButtonElement>(".notif-dismiss");
      if (button) button.focus();
      else focusFallback();
    }
    controller.dismiss(notice);
  }

  return (
    <>
      {failure}
      <ul className="notif-list">
        {notices.map((notice) => (
          <NotificationItem
            key={notice.id}
            notice={notice}
            href={hrefFor(notice.target)}
            stamp={formatThreadStamp(notice.createdAt, locale, now)}
            onOpen={event => onOpenNotice(event, notice)}
            onDismiss={event => dismiss(event, notice)}
          />
        ))}
      </ul>
    </>
  );
}

function NotificationItem({ notice, href, stamp, onOpen, onDismiss }: {
  notice: NotificationView;
  href: string;
  stamp: string;
  onOpen: (event: MouseEvent<HTMLAnchorElement>) => void;
  onDismiss: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const subjectId = useId();
  return (
    <li className="notif-item" data-incident={notice.brief ? true : undefined}>
      <a className="notif-row" href={href} data-unread={notice.unread || undefined} onClick={onOpen}>
        <StateMark tone={notice.tone} shape={notice.unread ? undefined : "muted"} className="notif-mark" />
        <span className="notif-copy">
          <span className="notif-title" id={titleId}>{t(notice.title.key, notice.title.params)}</span>
          <span className="notif-detail" id={subjectId} translate="no">{t(notice.detail.key, notice.detail.params)}</span>
          {notice.brief ? <span className="notif-brief">{t(notice.brief.key, notice.brief.params)}</span> : null}
          <time className="notif-time tnum" dateTime={notice.createdAt}>{stamp}</time>
        </span>
        {notice.unread ? <span className="sr-only">{t("notifications.unread")}</span> : null}
      </a>
      {notice.diagnosticsHref ? <a className="notif-diagnostics" href={notice.diagnosticsHref} target="_blank" rel="noopener noreferrer">{t("notifications.transport_diagnostics")}</a> : null}
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        className="notif-dismiss"
        aria-label={t("notifications.dismiss")}
        aria-describedby={`${titleId} ${subjectId}`}
        title={t("notifications.dismiss")}
        onClick={onDismiss}
      >
        <ActionRemove size={ICON.xs} aria-hidden="true" />
      </Button>
    </li>
  );
}
