import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverDescription, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { ICON, StatusInfo } from "./icons";

export function ContextHelp({ topic }: { topic: "agents" | "workflows" | "skills" | "automations" }) {
  const { t } = useTranslation();
  const title = t(`guidance.${topic}.title`);
  return (
    <Popover>
      <PopoverTrigger render={<Button type="button" data-help={topic} size="icon-dense" variant="ghost" aria-label={title} />}>
        <StatusInfo size={ICON.md} aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent align="end">
        <PopoverTitle>{title}</PopoverTitle>
        <PopoverDescription>{t(`guidance.${topic}.body`)}</PopoverDescription>
      </PopoverContent>
    </Popover>
  );
}
