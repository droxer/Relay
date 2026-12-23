"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { login, RelayApiError } from "../api";
import type { CurrentUser } from "../types";
import { AuthCanvas } from "./AuthCanvas";
import { PublicLink } from "./waitlist/PublicLink";
import { usePasswordResetEnabled, useWaitlistEnabled } from "../hooks/useAuthStatus";
import { completedReset, forgetCompletedReset } from "../lib/passwordReset";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

interface LoginScreenProps {
  onAuthenticated: (user: CurrentUser) => void;
}

export function LoginScreen({ onAuthenticated }: LoginScreenProps) {
  const { t } = useTranslation();
  // Arriving from a finished reset: say so, and fill in whose password it was.
  const [resetFor] = useState(completedReset);
  const [username, setUsername] = useState(() => resetFor ?? "");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<"invalid" | "limited" | "unavailable" | "error_generic" | null>(null);
  const [retryAt, setRetryAt] = useState(0);
  const [seconds, setSeconds] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const waitlistEnabled = useWaitlistEnabled();
  const passwordResetEnabled = usePasswordResetEnabled();

  useEffect(() => {
    if (!retryAt) return;
    const timer = window.setInterval(() => {
      const left = Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));
      setSeconds(left);
      if (!left) {
        setRetryAt(0);
        setError(null);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [retryAt]);

  async function handleLogin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isLoading || seconds) return;
    setError(null);
    setIsLoading(true);
    try {
      const result = await login({ username: username.trim(), password });
      forgetCompletedReset();
      onAuthenticated(result.user);
    } catch (err) {
      if (err instanceof RelayApiError && err.status === 429) {
        setError("limited");
        if (err.retryAfterSeconds) {
          setRetryAt(Date.now() + err.retryAfterSeconds * 1000);
          setSeconds(err.retryAfterSeconds);
        }
      } else if (err instanceof RelayApiError) {
        setError(err.status === 401 ? "invalid" : "unavailable");
      } else {
        setError("error_generic");
      }
    } finally {
      setIsLoading(false);
    }
  }

  return (
    <AuthCanvas mode="login">
      <h1 className="login-panel-title" id="login-form-title">
        {t("login.kicker_attach")}
      </h1>

      {resetFor && !error ? (
        <p className="login-note" role="status">{t("login.reset_done")}</p>
      ) : null}

      <form
        className="login-form flex flex-col gap-(--sp-4)"
        aria-labelledby="login-form-title"
        onSubmit={(event) => void handleLogin(event)}
      >
        <Field className="login-field flex flex-col gap-(--sp-2)" label={t("login.username_or_email")}>
          <Input
            className="login-input"
            name="username"
            value={username}
            onChange={(event) => {
              const next = event.target.value;
              if (next.trim().toLowerCase() !== username.trim().toLowerCase()) {
                setRetryAt(0);
                setSeconds(0);
                setError(null);
              }
              setUsername(next);
            }}
            autoComplete="username"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            required
            aria-invalid={error === "invalid" ? true : undefined}
            aria-describedby={error ? "login-error" : undefined}
          />
        </Field>
        <Field className="login-field flex flex-col gap-(--sp-2)" label={t("login.password")}>
          <Input
            className="login-input"
            name="password"
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="current-password"
            required
            aria-invalid={error === "invalid" ? true : undefined}
            aria-describedby={error ? "login-error" : undefined}
          />
        </Field>
        {/* Only when the server can email a link; otherwise the page would
            just say to ask an admin, which this screen cannot know to say. */}
        {passwordResetEnabled === true ? (
          <p className="login-forgot">
            <PublicLink href="/forgot-password">{t("login.forgot_password")}</PublicLink>
          </p>
        ) : null}

        {error && (
          <p className="login-error" id="login-error" role="alert">
            {t(`login.${error}`)}
          </p>
        )}

        <Button
          variant="default"
          size="lg"
          type="submit"
          className="login-submit w-full"
          disabled={seconds > 0}
          loading={isLoading}
          loadingLabel={t("login.loading")}
        >
          {seconds > 0 ? t("login.retry_seconds", { seconds }) : t("login.sign_in")}
        </Button>
      </form>

      {/* Only when the server takes requests: a link to a form that answers
          404 is a dead end dressed as an invitation. */}
      {waitlistEnabled === true ? (
        <p className="login-alt">
          {t("waitlist.no_account")} <PublicLink href="/waitlist">{t("waitlist.request_access")}</PublicLink>
        </p>
      ) : null}
    </AuthCanvas>
  );
}
