import "../styles/features/message-meta.css";

import type { RelaySession } from "../types";
import { AdminChannel, ICON } from "./icons";

export function chatProviderName(provider: RelaySession["chatProvider"], language: string) {
  if (provider === "telegram") return "Telegram";
  if (provider === "feishu") return language === "zh-TW" ? "飛書" : language.startsWith("zh") ? "飞书" : "Feishu";
  return "";
}

export function ChatSource({ name }: { name: string }) {
  return name ? (
    <span className="chat-source">
      <AdminChannel size={ICON.xs} aria-hidden="true" />
      {name}
    </span>
  ) : null;
}
