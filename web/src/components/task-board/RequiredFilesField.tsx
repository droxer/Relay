import { useId, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { parseRequiredFiles } from "../../lib/taskDelivery";

export function RequiredFilesField({ value, onChange, disabled, saved = false }: {
  value?: string;
  onChange: (value: string | undefined) => void;
  disabled: boolean;
  saved?: boolean;
}) {
  const { t } = useTranslation();
  const id = useId();
  const input = useRef<HTMLTextAreaElement>(null);
  const { paths, error, line } = parseRequiredFiles(value);
  if (saved && !paths.length) return null;
  return <div className="grid min-w-0 gap-2">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <strong className="text-sm" id={id}>{t("task_delivery.files")}</strong>
      <span className="meta-text tnum flex-1">{paths.length ? `${paths.length}/20` : t("task_delivery.optional")}</span>
      {!saved && <Button type="button" size="dense" variant="outline" disabled={disabled}
        aria-expanded={value !== undefined} onClick={() => {
          if (value !== undefined) onChange(undefined);
          else {
            onChange("");
            requestAnimationFrame(() => input.current?.focus());
          }
        }}>{t(value === undefined ? "task_delivery.add" : "task_delivery.remove")}</Button>}
    </div>
    {saved ? paths.map(path => <code key={path} className="code wrap-anywhere">{path}</code>)
      : value !== undefined && <Textarea ref={input} rows={3} value={value} disabled={disabled}
        className="max-h-52 font-mono" spellCheck={false} autoCapitalize="none" autoCorrect="off"
        aria-labelledby={id} aria-invalid={!!error} aria-describedby={`${id}-hint`}
        placeholder={"output/checklist.csv\nartifacts/summary.md"} onChange={event => onChange(event.target.value)} />}
    <div className="meta-text grid gap-1" id={`${id}-hint`}>
      {error && <span role="alert" className="text-destructive">{t(error, { line })}</span>}
      {value !== undefined && !saved && <span>{t("task_delivery.format")}</span>}
      <span>{t(saved ? "task_delivery.locked" : paths.length ? "task_delivery.human" : "task_delivery.hint")}</span>
    </div>
  </div>;
}
