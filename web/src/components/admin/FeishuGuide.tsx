import type { ChatIntegration } from "../../types";
import { useTranslation } from "react-i18next";
import { ActionPrompt, ICON } from "../icons";

export function FeishuPermissions() {
  const { t } = useTranslation();
  return (
    <>
      <p>{t("admin.v2.feishu_receive_messages")} <code translate="no">im:message.p2p_msg:readonly</code></p>
      <p>{t("admin.v2.feishu_send_messages")} <code translate="no">im:message:send_as_bot</code></p>
    </>
  );
}

export function FeishuGuide({ channel }: { channel?: ChatIntegration }) {
  const { t } = useTranslation();
  const appId = channel?.config.appId;
  const botId = typeof appId === "string" ? appId.trim() : "";

  return (
    <div className="adm-chat-feishu-help">
      {botId && (
        <a
          className="adm-chat-external-link"
          href={`https://applink.feishu.cn/client/bot/open?appId=${encodeURIComponent(botId)}`}
          target="_blank"
          rel="noopener noreferrer"
        >
          {t("admin.v2.feishu_open_bot")}
          <ActionPrompt size={ICON.xs} aria-hidden="true" />
        </a>
      )}
      <details className="adm-chat-guide">
        <summary>{t("admin.v2.feishu_guide")}</summary>
        <ol>
          <li>
            <strong>{t("admin.v2.feishu_guide_app")}</strong>
            {channel && (
              <a href="https://open.feishu.cn/app" target="_blank" rel="noopener noreferrer">
                {t("admin.v2.chat_open_feishu")}
                <ActionPrompt size={ICON.xs} aria-hidden="true" />
              </a>
            )}
            <p>{t("admin.v2.chat_prepare_feishu")}</p>
            <FeishuPermissions />
          </li>
          <li>
            <strong>{t("admin.v2.chat_connection_title")}</strong>
            {channel && <p>{t("admin.v2.chat_credentials_feishu")}</p>}
            <p>{t("admin.v2.feishu_guide_create")}</p>
          </li>
          <li>
            <strong>{t("admin.v2.chat_callback_url")}</strong>
            <p>{t("admin.v2.feishu_guide_copy")}</p>
            <p>{t("admin.v2.feishu_guide_events")}</p>
          </li>
          <li>
            <strong>{t("admin.v2.feishu_guide_publish")}</strong>
            <p>{t("admin.v2.feishu_guide_access")}</p>
            <p>{t("admin.v2.feishu_guide_find")}</p>
          </li>
          <li>
            <strong>{t("admin.v2.channel_link_title")}</strong>
            <p>{t("admin.v2.channel_link_help")}</p>
            <p>{t("admin.v2.feishu_guide_activate")}</p>
            <p>{t("admin.v2.channel_next")}</p>
          </li>
        </ol>
        <strong>{t("admin.v2.feishu_guide_trouble")}</strong>
        <p>{t("admin.v2.feishu_guide_missing")}</p>
        <p>{t("admin.v2.feishu_guide_silent")}</p>
      </details>
    </div>
  );
}
