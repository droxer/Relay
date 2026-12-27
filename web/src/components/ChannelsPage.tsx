"use client";

import "../styles/channels.css";

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ActionAdd, ICON } from "./icons";
import { PageHeader } from "./PageHeader";
import { PHONE_QUERY } from "./MobileTopbarSlot";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { ChannelsView, type ChannelSummary } from "./admin/ChannelsView";
import { Button } from "@/components/ui/button";

// Channels is a top-level Resources route, wearing the same inline --header-h
// PageHeader and --page-gutter body grammar as Computers, Skills, and Agents.
export function ChannelsPage() {
  const { t } = useTranslation();
  const phone = useMediaQuery(PHONE_QUERY);
  const [createOpen, setCreateOpen] = useState(false);
  const [summary, setSummary] = useState<ChannelSummary>({ total: 0, active: 0 });
  const [hasSelected, setHasSelected] = useState(false);
  const hasChannels = summary.total > 0;

  const countLabel = hasChannels
    ? `${summary.total} · ${summary.active} ${t("admin.v2.chat_metric_active").toLocaleLowerCase()}`
    : undefined;

  const createAction = hasChannels ? (
    phone ? (
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="page-header-icon-action page-header-icon-action--primary"
        aria-label={t("admin.v2.chat_create")}
        tooltip={t("admin.v2.chat_create")}
        onClick={() => setCreateOpen(true)}
      >
        <ActionAdd size={ICON.md} aria-hidden="true" />
      </Button>
    ) : (
      <Button
        type="button"
        variant={hasSelected ? "outline" : "default"}
        size="sm"
        className="page-header-create-action"
        onClick={() => setCreateOpen(true)}
      >
        <ActionAdd size={ICON.sm} aria-hidden="true" />
        <span>{t("admin.v2.chat_create")}</span>
      </Button>
    )
  ) : null;

  return (
    <section
      id="channels-panel"
      className="channels-page"
      aria-label={t("admin.v2.title_channels")}
      tabIndex={-1}
    >
      <PageHeader
        title={t("admin.v2.title_channels")}
        count={countLabel}
        titleVariant="display"
        topbarActions
        actions={createAction}
      />
      <div className="channels-page-body">
        <ChannelsView
          createOpen={createOpen}
          onCreateOpenChange={setCreateOpen}
          onSummaryChange={setSummary}
          onSelectedChange={setHasSelected}
          showToolbarCreate={false}
        />
      </div>
    </section>
  );
}
