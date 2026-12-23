"use client";

import { userHandleOf } from "../../lib/userHandle";
import { identityMonogram } from "../../lib/identity";
import type { TFunction } from "i18next";
import {
  userSummaryStatus,
  type UserNodeSummary,
} from "./helpers";
import { UserComputers } from "./UserComputers";
import { UserLimits } from "./UserLimits";
import { UserStatusMark } from "./UserStatusMark";
import { UserActionsMenu } from "./UserActionsMenu";

interface UserCardProps {
  member: UserNodeSummary;
  highlight: boolean;
  onDelete?: (userId: string) => void;
  onEdit?: (userId: string) => void;
  deletePending: boolean;
  t: TFunction;
}

export function UserCard({
  member,
  highlight,
  onDelete,
  onEdit,
  deletePending,
  t,
}: UserCardProps) {
  const { tone, key } = userSummaryStatus(member);
  return (
    <article
      className={`adm-node-card adm-emp-card tone-${tone}${highlight ? " is-pulse" : ""}`}
      data-user={member.id}
    >
      <header className="adm-node-card-head">
        {/* Initials, the way the dashboard's top-users list draws the same
            person — one generic people glyph on every card told them apart by
            nothing. */}
        <span className="adm-node-avatar adm-emp-avatar" aria-hidden="true" translate="no">
          {identityMonogram(member.displayName)}
        </span>
        <div className="adm-node-card-identity">
          <div className="adm-emp-id-line flex flex-wrap items-center gap-y-(--sp-1) gap-x-(--sp-2) min-w-0">
            <span className="adm-node-card-name" translate="no">{member.displayName}</span>
            {key === "running" || key === "failed" ? (
              <UserStatusMark member={member} t={t} />
            ) : null}
          </div>
          <span className="adm-emp-card-sub">
            <span className="adm-node-card-handle code" translate="no">@{userHandleOf(member)}</span>
            {member.departmentName ? (
              <span className="adm-emp-card-dept">{member.departmentName}</span>
            ) : null}
          </span>
        </div>
        <UserActionsMenu name={member.displayName} deletePending={deletePending} t={t}
          onEdit={onEdit ? () => onEdit(member.id) : undefined}
          onDelete={onDelete ? () => onDelete(member.id) : undefined} />
      </header>

      <div className="adm-node-card-body">
        <div className="adm-agents adm-emp-nodes flex flex-wrap gap-(--sp-1-5)">
          {/* Every computer the user has, cloud and local alike — the same
              set the list row shows and the READY x/y footer below counts.
              Filtering to local machines made a card with only a cloud
              computer say "No computer assigned." beside READY 0/1. */}
          <UserComputers nodes={member.nodes} t={t} />
        </div>
      </div>

      <footer className="adm-node-card-foot adm-emp-card-foot">
        {/* The two limits an admin sets on this user. Running is the state
            pill above and readiness is each computer's dot, so neither is
            counted again here. */}
        <UserLimits member={member} t={t} />
      </footer>
    </article>
  );
}
