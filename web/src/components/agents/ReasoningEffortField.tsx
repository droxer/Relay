"use client";

import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Field } from "@/components/ui/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

interface Props {
  className?: string;
  options: string[];
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
}

export function ReasoningEffortField({ className, options, value, onChange, disabled }: Props) {
  const { t } = useTranslation();
  const labelId = useId();
  const unavailable = !options.length && !value;
  const hint = unavailable
    ? t("agents_page.effort_unavailable")
    : value === "ultra" || value === "persistent"
      ? t(`agents_page.effort_hint_${value}`)
      : t("agents_page.effort_hint");
  const label = (level: string) => level === "default"
    ? t("agents_page.model_default")
    : t(`agents_page.effort_${level}`);
  return (
    <Field className={className} wrapper="div" label={t("agents_page.effort_label")}
      labelId={labelId} hint={hint}>
      <Select value={value || "default"} disabled={disabled || unavailable}
        onValueChange={(level) => onChange(level && level !== "default" ? level : "")}>
        <SelectTrigger className="w-full" aria-labelledby={labelId}>
          <SelectValue>{label(value || "default")}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {["default", ...options].map(level => (
            <SelectItem key={level} value={level}>{label(level)}</SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );
}
