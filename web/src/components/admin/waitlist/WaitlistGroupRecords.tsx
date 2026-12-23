"use client";

import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { WaitlistEntry, WaitlistInviteResult } from "../../../types";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { TonePill } from "../../StatusPill";
import { formatRelativeTime } from "../../../lib/adminHelpers";
import { deliveryFailed, deliveryLabelKey, deliveryTone, inviteState, isAdminInvite } from "../../../lib/waitlist";
import { WaitlistActions } from "./WaitlistActions";

/** Company and role on one line — whichever the person gave. */
function affiliation(entry: WaitlistEntry): string {
  return [entry.role, entry.company].filter(Boolean).join(" · ");
}

function entrySource(entry: WaitlistEntry, t: TFunction): string | undefined {
  if (isAdminInvite(entry)) return t("admin.waitlist.invited_directly");
  if (entry.source) return t("admin.waitlist.via", { source: entry.source });
}

function PersonIdentity({ entry, t, compact = false }: { entry: WaitlistEntry; t: TFunction; compact?: boolean }) {
  const context = compact ? "" : affiliation(entry);
  const source = compact ? undefined : entrySource(entry, t);
  return (
    <>
      <p className="adm-emp-name" translate="no">{entry.name || entry.email}</p>
      {entry.name || context || source ? <p className="adm-emp-meta">
        {entry.name ? <span className="code" translate="no">{entry.email}</span> : null}
        {context ? <span>{context}</span> : null}
        {source ? <span>{source}</span> : null}
      </p> : null}
    </>
  );
}

function RequestDetails({ entry, t }: { entry: WaitlistEntry; t: TFunction }) {
  const context = affiliation(entry);
  const source = entrySource(entry, t);
  if (!context && !source && !entry.useCase && !entry.adminNote) return null;
  return (
    <details className="adm-waitlist-record-details">
      <summary>{t("admin.waitlist.request_details")}</summary>
      <div className="adm-waitlist-record-context">
        {context ? <p>{context}</p> : null}
        {source ? <p>{source}</p> : null}
        {entry.useCase || entry.adminNote ? <dl>
          {entry.useCase ? <div>
            <dt>{t("admin.waitlist.col_use_case")}</dt>
            <dd>{entry.useCase}</dd>
          </div> : null}
          {entry.adminNote ? <div>
            <dt>{t("admin.waitlist.internal_note")}</dt>
            <dd>{entry.adminNote}</dd>
          </div> : null}
        </dl> : null}
      </div>
    </details>
  );
}

/** The fact each band is read for: when they asked, while waiting; whether
    the link still works and whether the mail went out, once invited. */
function StatusDetail({ entry, t }: { entry: WaitlistEntry; t: TFunction }) {
  const invite = inviteState(entry);
  return (
    <div className="adm-waitlist-detail inline-cluster flex-wrap min-w-0">
      {invite === "expired" ? (
        <TonePill tone="bad" label={t("admin.waitlist.invite_expired")} />
      ) : invite === "live" && entry.inviteExpiresAt ? (
        <span className="adm-waitlist-when">
          {t("admin.waitlist.invite_expires", { date: new Date(entry.inviteExpiresAt).toLocaleDateString() })}
        </span>
      ) : (
        <span className="adm-waitlist-when">
          {t(isAdminInvite(entry) ? "admin.waitlist.added" : "admin.waitlist.requested", {
            when: formatRelativeTime(entry.createdAt, t),
          })}
        </span>
      )}
      {entry.lastDeliveryStatus && entry.status === "invited" ? (
        <TonePill
          tone={deliveryTone(entry.lastDeliveryStatus)}
          label={t(deliveryLabelKey(entry.lastDeliveryStatus))}
          title={entry.lastDeliveryError ?? undefined}
        />
      ) : null}
      {entry.status === "invited" && deliveryFailed(entry.lastDeliveryStatus) && entry.lastDeliveryError ? (
        <span className="adm-waitlist-delivery-error">{entry.lastDeliveryError}</span>
      ) : null}
    </div>
  );
}

/**
 * One status band's records. The compact list puts delivery and actions
 * ahead of the application text. The table keeps columns for scanning.
 */
export function WaitlistGroupRecords({
  label,
  entries,
  onInvited,
  compact,
}: {
  label: string;
  entries: WaitlistEntry[];
  onInvited: (results: WaitlistInviteResult[]) => void;
  compact: boolean;
}) {
  const { t } = useTranslation();
  if (compact) {
    return (
      <ul className="adm-waitlist-records m-0 p-0 list-none" role="list" aria-label={label}>
        {entries.map((entry) => (
          <li key={entry.id} data-waitlist-entry={entry.id} className="adm-waitlist-record">
            <div className="adm-waitlist-record-head">
              <div className="adm-waitlist-identity"><PersonIdentity entry={entry} t={t} compact /></div>
              <WaitlistActions entry={entry} onInvited={onInvited} />
            </div>
            <StatusDetail entry={entry} t={t} />
            <RequestDetails entry={entry} t={t} />
          </li>
        ))}
      </ul>
    );
  }
  return (
    <Table data-density="compact" aria-label={label} className="adm-waitlist-table">
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          <TableHead>{t("admin.waitlist.col_person")}</TableHead>
          <TableHead>{t("admin.waitlist.col_use_case")}</TableHead>
          <TableHead className="adm-waitlist-col-detail">{t("admin.waitlist.col_detail")}</TableHead>
          <TableHead className="adm-emp-col-actions text-right">{t("admin.v2.col_actions")}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {entries.map((entry) => (
          <TableRow key={entry.id} data-waitlist-entry={entry.id}>
            <TableCell><PersonIdentity entry={entry} t={t} /></TableCell>
            <TableCell>
              <p className="adm-waitlist-use-case" title={entry.useCase ?? undefined}>
                {entry.useCase || <span className="ink-dim">{t("admin.waitlist.no_use_case")}</span>}
              </p>
              {entry.adminNote ? (
                <p className="adm-emp-meta" title={entry.adminNote}>
                  {t("admin.waitlist.note_label", { note: entry.adminNote })}
                </p>
              ) : null}
            </TableCell>
            <TableCell className="adm-waitlist-col-detail">
              <StatusDetail entry={entry} t={t} />
            </TableCell>
            <TableCell className="adm-emp-col-actions text-right">
              <WaitlistActions entry={entry} onInvited={onInvited} />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
