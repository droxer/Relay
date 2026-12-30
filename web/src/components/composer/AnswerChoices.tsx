import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";

/** Keep a set together. A wide glyph takes roughly two Latin character
 * spaces. CSS still wraps the whole button at narrow widths. */
export function choiceLayout(choices: readonly { label: string; effect?: string; description?: string }[]) {
  return choices.some(({ label, effect, description }) =>
    effect || description || label.includes("\n") || label.replace(/[\u2e80-\u9fff\uac00-\ud7af\uff01-\uff60]/gu, "xx").length > 26,
  ) ? "rows" : "inline";
}

/** These are draft starters, never approvals or messages sent on the user's behalf. */
export function RequestChanges({ label, busy, onReply, onPrefill }: {
  label: string;
  busy: boolean;
  onReply: () => void;
  onPrefill?: (text: string) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  if (!open || !onPrefill) {
    return <Button type="button" variant="ghost" size="dense" disabled={busy} onClick={() => {
      if (onPrefill) setOpen(true);
      onReply();
    }}>{label}</Button>;
  }
  return (
    <div className="flex min-w-0 flex-wrap gap-1" role="group" aria-label={label}>
      {[t("awaiting.evidence"), t("awaiting.edge_cases"), t("awaiting.criteria")].map(text =>
        <Button type="button" variant="secondary" size="dense" key={text} disabled={busy} onClick={() => {
          setOpen(false);
          onPrefill(text);
        }}>{text}</Button>,
      )}
      <Button type="button" variant="ghost" size="dense" disabled={busy} onClick={() => {
        setOpen(false);
        onReply();
      }}>{t("awaiting.write_own")}</Button>
    </div>
  );
}
