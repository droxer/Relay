import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import type { AppLocationState } from "../lib/appRoute";
import type { CurrentUser } from "../types";
import { LoginScreen } from "./LoginScreen";
import { ForgotPasswordScreen } from "./password-reset/ForgotPasswordScreen";
import { ResetPasswordScreen } from "./password-reset/ResetPasswordScreen";
import { JoinScreen } from "./waitlist/JoinScreen";
import { WaitlistScreen } from "./waitlist/WaitlistScreen";

export function AuthScreens({ publicPage, onAuthenticated }: {
  publicPage: AppLocationState["publicPage"];
  onAuthenticated: (user: CurrentUser) => void;
}) {
  const { t } = useTranslation();
  useEffect(() => { document.title = t("app.title"); }, [t]);

  switch (publicPage) {
    case "waitlist": return <WaitlistScreen />;
    case "join": return <JoinScreen onAuthenticated={onAuthenticated} />;
    case "forgot-password": return <ForgotPasswordScreen />;
    case "reset-password": return <ResetPasswordScreen />;
    default: return <LoginScreen onAuthenticated={onAuthenticated} />;
  }
}
