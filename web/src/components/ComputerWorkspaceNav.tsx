"use client";
import "../styles/features/tasks-workspace.css";

import { useRef } from "react";
import { useStripScroll } from "../hooks/useStripScroll";
import { useTranslation } from 'react-i18next';
import { computerWorkHref } from '../lib/workspaceScope';
import { navigateToAppPath } from '../lib/appRoute';
import { Button } from "@/components/ui/button";
import { ActionAdd, ICON } from "./icons";
import { taskCreateIntent } from "../lib/taskCreateIntent";
import type { AppRoute } from '../lib/viewTypes';

export function ComputerWorkspaceNav({ computerId, label, route, readOnly }: { readOnly?: boolean; computerId: string; label: string; route: AppRoute }) {
  const { t } = useTranslation();
  const tabs = useRef<HTMLDivElement>(null);
  useStripScroll(tabs, route, '[aria-current="page"]');
  return <nav className="computer-workspace-nav" aria-label={label}>
    <a href="/computers" onClick={event => { if (!event.metaKey && !event.ctrlKey && !event.shiftKey && event.button === 0) { event.preventDefault(); void navigateToAppPath('/computers'); } }}>{label}</a>
    {route === "backlog" && !readOnly && (
      <Button type="button" className="computer-new-task" onClick={() => taskCreateIntent()?.queue()}>
        <ActionAdd size={ICON.md} />{t("backlog.new_task")}
      </Button>
    )}
    {route !== 'main' && <div ref={tabs} className="computer-workspace-tabs flex flex-wrap gap-(--sp-3)">
      {(['main', 'backlog', 'routine'] as const).map(section => <a key={section} href={computerWorkHref(computerId, section)} aria-current={route === section ? 'page' : undefined}
        onClick={event => { if (!event.metaKey && !event.ctrlKey && !event.shiftKey && event.button === 0) { event.preventDefault(); void navigateToAppPath(computerWorkHref(computerId, section)); } }}>
        {t(section === 'main' ? 'nav.threads' : section === 'backlog' ? 'nav.backlog' : 'nav.routine')}
      </a>)}
    </div>}
  </nav>;
}
