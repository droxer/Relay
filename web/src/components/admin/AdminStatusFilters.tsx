"use client";

import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { FilterSelect } from "../FiltersBar";

export function AdminStatusFilters<K extends string>({ filters, selected, counts, labelFor, onChange }: {
  filters: readonly K[];
  selected: K;
  counts: Record<K, number>;
  labelFor: (filter: K) => string;
  onChange: (filter: K) => void;
}) {
  const { t } = useTranslation();
  const label = t("admin.v2.filter_label");
  const options = filters.filter(filter => filter === "all" || filter === selected || counts[filter] > 0);
  return (
    <>
      <div className="adm-fleet-filters" role="group" aria-label={label}>
        {options.map(filter => (
          <Button key={filter} variant="ghost" size="dense" type="button" className="adm-fleet-chip"
            data-active={filter === selected ? "true" : "false"} aria-pressed={filter === selected}
            onClick={() => onChange(filter)}>
            <span>{labelFor(filter)}</span>
            <span className="adm-fleet-chip-count tnum">{counts[filter]}</span>
          </Button>
        ))}
      </div>
      <FilterSelect name="admin-status-filter" label={label} className="adm-fleet-filter-select" size="sm"
        value={selected} onValueChange={onChange} options={options.map(value => ({
          value,
          label: `${value === "all" ? t("backlog.all_statuses") : labelFor(value)} · ${counts[value]}`,
        }))} />
    </>
  );
}
