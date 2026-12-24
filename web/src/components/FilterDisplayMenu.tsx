"use client";

import "../styles/features/filter-display.css";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

/** Keep grouping and sorting together in one phone toolbar control. */
export function FilterDisplayMenu({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button type="button" variant="outline" size="sm" className="backlog-display-trigger px-2">
            {t("filters.display")}
          </Button>
        }
      />
      <PopoverContent align="end" className="backlog-display-panel" aria-label={t("filters.display")}>
        {children}
      </PopoverContent>
    </Popover>
  );
}
