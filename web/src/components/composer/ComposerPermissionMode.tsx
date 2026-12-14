import { useTranslation } from "react-i18next";
import type { ThreadPermissionMode } from "relay-core";
import { ComposerPermissionShield, ICON } from "../icons";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

export function ComposerPermissionMode({ mode, pending, onChange }: {
  mode: ThreadPermissionMode | undefined;
  pending?: boolean;
  onChange?: (mode: ThreadPermissionMode) => void;
}) {
  const { t } = useTranslation();
  // Reserve the trigger's space while a deep link loads its permission mode.
  const loading = mode === undefined;
  const askLabel = t("composer.permission_ask_option");
  const yoloLabel = t("composer.permission_yolo_option");
  return (
    <Select
      value={mode ?? "ask"}
      onValueChange={(value) => { if (value) onChange?.(value); }}
      disabled={loading || pending || !onChange}
    >
      <SelectTrigger
        className={loading ? "composer-permission-mode invisible" : "composer-permission-mode"}
        data-mode={mode}
        aria-label={t("composer.permission_mode")}
        aria-busy={pending || undefined}
      >
        <ComposerPermissionShield size={ICON.sm} aria-hidden="true" />
        <SelectValue>{t(mode === "yolo" ? "composer.permission_yolo" : "composer.permission_ask")}</SelectValue>
      </SelectTrigger>
      <SelectContent side="top" align="start" alignItemWithTrigger={false} className="composer-permission-content">
        <SelectItem value="ask" label={askLabel} aria-label={askLabel}>
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="font-medium text-foreground">{askLabel}</span>
            <span className="text-sm leading-normal text-muted-foreground">{t("composer.permission_ask_desc")}</span>
          </span>
        </SelectItem>
        <SelectItem value="yolo" label={yoloLabel} aria-label={yoloLabel}>
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="font-medium text-foreground">{yoloLabel}</span>
            <span className="text-sm leading-normal text-muted-foreground">{t("composer.permission_yolo_desc")}</span>
          </span>
        </SelectItem>
      </SelectContent>
    </Select>
  );
}
