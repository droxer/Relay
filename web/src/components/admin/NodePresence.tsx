import "../../styles/features/computer-presence.css";
import "../../styles/features/admin-v2-nodes.css";
import type { TFunction } from "i18next";
import type { UserRosterComputer } from "../../types";
import { formatRelativeTime, isNodeOnline } from "../../lib/adminHelpers";
import { Badge, BadgeLabel } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

interface NodePresenceProps {
  node: Pick<UserRosterComputer, "stale" | "online" | "lastSeenAt">;
  t: TFunction;
  className?: string;
  withLabel?: boolean;
  /** Connected, but still reconnecting: the pill says so instead of "Online". */
  unsettled?: boolean;
}

/**
 * Brightness-tier online/offline cue for a single computer. Online = a filled, calm
 * dot with a slow breathing halo (motion carries "alive"); offline = a static,
 * bright hollow ring ("dark / no signal", and bright so it catches the eye).
 * The animation is disabled under prefers-reduced-motion. Pass withLabel to
 * wrap the dot in a hairline pill with an explicit Online/Offline readout.
 */
export function NodePresence({ node, t, className, withLabel = false, unsettled = false }: NodePresenceProps) {
  const online = isNodeOnline(node);
  const reconnecting = online && unsettled;
  const label = reconnecting
    ? t("nodes.presence_unsettled")
    : online
      ? t("nodes.presence_online")
      : t("nodes.presence_offline");
  const title = reconnecting
    ? t("nodes.presence_unsettled_title")
    : online
      ? t("nodes.presence_online_title")
      : t("nodes.presence_offline_title", { time: formatRelativeTime(node.lastSeenAt, t) });
  const dataOnline = online ? "true" : "false";
  const dataUnsettled = reconnecting ? "true" : undefined;
  if (withLabel) {
    return (
      <Badge className={cn("adm-presence-pill", className)} data-online={dataOnline} title={title}>
        <span className="adm-presence" data-online={dataOnline} data-unsettled={dataUnsettled} aria-hidden="true" />
        <BadgeLabel className="adm-presence-pill-label">{label}</BadgeLabel>
      </Badge>
    );
  }
  return (
    <span
      className={`adm-presence${className ? ` ${className}` : ""}`}
      data-online={dataOnline}
      data-unsettled={dataUnsettled}
      role="img"
      aria-label={label}
      title={title}
    />
  );
}
