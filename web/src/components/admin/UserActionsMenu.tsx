"use client";

import type { TFunction } from "i18next";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ActionEdit, AdminDelete, ICON, NavMore } from "../icons";

export function UserActionsMenu({ name, onEdit, onDelete, deletePending, t }: {
  name: string;
  onEdit?: () => void;
  onDelete?: () => void;
  deletePending: boolean;
  t: TFunction;
}) {
  if (!onEdit && !onDelete) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={
        <Button variant="ghost" size="icon-dense" type="button" className="adm-user-menu"
          aria-label={t("admin.v2.user_actions", { name })}>
          <NavMore size={ICON.md} aria-hidden="true" />
        </Button>
      } />
      <DropdownMenuContent align="end">
        {onEdit ? <DropdownMenuItem onClick={onEdit}>
          <ActionEdit size={ICON.sm} aria-hidden="true" />
          {t("admin.v2.edit_user_action")}
        </DropdownMenuItem> : null}
        {onEdit && onDelete ? <DropdownMenuSeparator /> : null}
        {onDelete ? <DropdownMenuItem danger disabled={deletePending} onClick={onDelete}>
          <AdminDelete size={ICON.sm} aria-hidden="true" />
          {t("admin.v2.delete_user_action")}
        </DropdownMenuItem> : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
