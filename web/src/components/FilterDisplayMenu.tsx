"use client";

import "../styles/features/filter-display.css";
import { ICON, REUI_GLYPHS } from "./icons";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

export type DisplaySettings = {
  active: number;
  group?: string;
  sort: string;
};

export function FilterDisplayMenu({ children, settings }: { children: ReactNode; settings?: DisplaySettings }) {
  const { t } = useTranslation();
  const label = settings ? t("filters.display_count", { count: settings.active }) : t("filters.display");
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button type="button" variant="icon" size="icon-sm" className="backlog-display-trigger compact-filter"
            data-active={Boolean(settings?.active)} aria-label={label}
            tooltip={[t("filters.display"), settings?.group, settings?.sort].filter(Boolean).join(" · ")}>
            <REUI_GLYPHS.SlidersHorizontalIcon size={ICON.sm} aria-hidden="true" />
          </Button>
        }
      />
      <PopoverContent align="end" className="backlog-display-panel" aria-label={t("filters.display")}>
        {children}
      </PopoverContent>
    </Popover>
  );
}
