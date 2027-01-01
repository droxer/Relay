import { useTranslation } from "react-i18next";
import type { ProjectPins } from "../hooks/useProjectFolders";
import { ActionPin, ICON } from "./icons";
import { Button } from "./ui/button";

export function ProjectPin({ id, name, pins }: { id: string; name: string; pins: ProjectPins }) {
  const { t } = useTranslation();
  const pinned = pins.ids.includes(id);
  const label = t(pinned ? "folders.unpin" : "folders.pin", { name });
  return (
    <Button type="button" variant="ghost" size="icon" aria-pressed={pinned} title={label}
      aria-label={label} onClick={() => pins.toggle(id)} className="shrink-0 pointer-coarse:min-h-11 pointer-coarse:min-w-11">
      <ActionPin size={ICON.md} aria-hidden="true" fill={pinned ? "currentColor" : "none"} />
    </Button>
  );
}

export function FolderMore({ onClick, busy }: { onClick: () => void; busy?: boolean }) {
  const { t } = useTranslation();
  return <Button type="button" variant="ghost" className="ms-6 text-sm pointer-coarse:min-h-11"
    disabled={busy} aria-busy={busy} onClick={onClick}>{t(busy ? "folders.loading" : "folders.more")}</Button>;
}
