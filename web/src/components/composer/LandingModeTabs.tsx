import "../../styles/features/landing-mode-tabs.css";
import { useTranslation } from "react-i18next";
import { TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ICON, NavBacklog, NavThreads } from "../icons";

export type LandingMode = "chat" | "task";

export function LandingModeTabs({
  onPointerActivate,
  onTaskTabIntent,
}: {
  onPointerActivate?: (mode: LandingMode) => void;
  onTaskTabIntent?: () => void;
}) {
  const { t } = useTranslation();

  return (
    <div className="landing-mode-tabs-wrap">
      <TabsList
        className="landing-mode-tabs"
        activateOnFocus={false}
        aria-label={t("quick_task.mode_label")}
      >
        <TabsTrigger
          value="chat"
          className="landing-mode-tab"
          onClick={(event) => {
            if (event.detail > 0) onPointerActivate?.("chat");
          }}
        >
          <NavThreads size={ICON.sm} aria-hidden="true" />
          <span>{t("quick_task.mode_chat")}</span>
        </TabsTrigger>
        <TabsTrigger
          value="task"
          className="landing-mode-tab"
          onPointerEnter={onTaskTabIntent}
          onPointerDown={onTaskTabIntent}
          onFocus={onTaskTabIntent}
          onClick={(event) => {
            if (event.detail > 0) onPointerActivate?.("task");
          }}
        >
          <NavBacklog size={ICON.sm} aria-hidden="true" />
          <span>{t("quick_task.mode_task")}</span>
        </TabsTrigger>
      </TabsList>
    </div>
  );
}
