"use client";

import "../styles/features/composer-slip.css";
import "../styles/features/chat-panel.css";
import "../styles/features/chat.css";
import "../styles/features/awaiting-input.css";
import "../styles/features/thread-task-status.css";
import "../styles/thread-collaboration.css";

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";

// The Project dashboard shares the Thread list but never renders a transcript.
export default function ConversationPanel({ landing, onboardingOnly, children }: {
  landing: boolean;
  onboardingOnly?: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <section
      id="chat-panel"
      className={cn("chat-panel", landing && "chat-panel--landing")}
      data-onboarding-only={onboardingOnly || undefined}
      aria-label={t("nav.threads")}
      tabIndex={-1}
    >
      {children}
    </section>
  );
}
