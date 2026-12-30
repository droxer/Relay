import { apiJson, privateConditionalJson, type PrivateResponseCache } from "./client.ts";

/** Kinds with individual mute settings. The inbox also handles mandatory decisions. */
export const NOTIFICATION_KINDS = ["task_completed", "approval_requested", "question_requested", "permission_requested", "computer_status", "computer_transport", "client_outdated"] as const;

// Project Bot decisions are always shown and have no preference switch.
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number] | "project_task_decision";

/** One notice as the server stores it. `data` carries facts (ids, names,
    statuses), never prose, and is untrusted: parse it with
    `notificationView` before reading a field. `kind` is a plain string for
    the same reason — a newer server may add one. */
export interface RelayNotification {
  id: string;
  kind: string;
  data: unknown;
  createdAt: string;
  readAt: string | null;
}

export interface NotificationsResponse {
  notifications: RelayNotification[];
  unreadCount: number;
}

export type NotificationInboxCache = PrivateResponseCache<NotificationsResponse>;

export interface NotificationPreferences {
  mutedKinds: string[];
  /** Every kind the server can send, muted or not. */
  kinds: string[];
}

/** Newest first; muted kinds are already left out by the server. */
export function listNotifications(
  signal?: AbortSignal, limit = 50, inboxCache?: NotificationInboxCache,
): Promise<NotificationsResponse> {
  return privateConditionalJson(`/notifications?limit=${limit}`, signal, inboxCache);
}

export async function getUnreadNotificationCount(signal?: AbortSignal): Promise<Pick<NotificationsResponse, "unreadCount">> {
  // A backend that predates the count view still supplies the total with a one-row listing.
  const { unreadCount } = await apiJson<Pick<NotificationsResponse, "unreadCount">>("/notifications?view=count&limit=1", { signal });
  return { unreadCount };
}

/** Mark the named notices read, or every notice with `"all"`. Ids that are
    not the caller's are ignored by the server. */
export function markNotificationsRead(target: readonly string[] | "all"): Promise<{ unreadCount: number }> {
  return apiJson<{ unreadCount: number }>("/notifications/read", {
    method: "POST",
    body: target === "all" ? { all: true } : { ids: [...target] },
  });
}

/** Remove the named notices from the inbox, or every notice with `"all"`.
    A cleared notice never comes back, even if the server replays it. */
export function clearNotifications(target: readonly string[] | "all"): Promise<{ unreadCount: number }> {
  return apiJson<{ unreadCount: number }>("/notifications/clear", {
    method: "POST",
    body: target === "all" ? { all: true } : { ids: [...target] },
  });
}

export function getNotificationPreferences(signal?: AbortSignal): Promise<NotificationPreferences> {
  return apiJson<NotificationPreferences>("/notifications/preferences", { signal });
}

export function updateNotificationPreferences(mutedKinds: readonly string[]): Promise<NotificationPreferences> {
  return apiJson<NotificationPreferences>("/notifications/preferences", {
    method: "PUT",
    body: { mutedKinds: [...mutedKinds] },
  });
}

export function getDecisionEmail(signal?: AbortSignal) {
  return apiJson<{ available: boolean; enabled: boolean }>("/notifications/decision-email", { signal });
}

export function updateDecisionEmail(enabled: boolean) {
  return apiJson<{ available: boolean; enabled: boolean }>("/notifications/decision-email", { method: "PUT", body: { enabled } });
}
