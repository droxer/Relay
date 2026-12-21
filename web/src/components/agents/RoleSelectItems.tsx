"use client";

import { useTranslation } from "react-i18next";
import { SDLC_STAGES } from "../../domain-types/agents";
import type { AgentRole } from "../../types";
import { SelectGroup, SelectItem, SelectLabel } from "@/components/ui/select";

/** Every role picker's options: the roles in Pipeline order, each with the
    one line that tells it apart. The trigger keeps the title alone. */
export function RoleSelectItems({ label }: { label: (role: AgentRole) => string }) {
  const { t } = useTranslation();
  return SDLC_STAGES.map(({ id, roles }) => (
    <SelectGroup key={id}>
      <SelectLabel>{t(`sdlc.${id}`)}</SelectLabel>
      {roles.map(role => (
        <SelectItem key={role} value={role} aria-label={label(role)}>
          <span className="flex min-w-0 flex-col gap-0.5">
            <span>{label(role)}</span>
            <span className="text-sm leading-normal text-muted-foreground">{t(`role_hints.${role}`)}</span>
          </span>
        </SelectItem>
      ))}
    </SelectGroup>
  ));
}
