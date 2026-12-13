import { useTranslation } from "react-i18next";
import { RelayApiError } from "../api-client/client";
import { Button } from "./ui/button";

export function SkillLoadError({ error, message, retry, className, file = false }: {
  error: unknown;
  message: string;
  retry: () => void;
  className: string;
  file?: boolean;
}) {
  const { t } = useTranslation();
  const missing = error instanceof RelayApiError && error.status === 404;
  return (
    <div className={className}>
      <span role="alert">{missing && !file ? t("skills.not_found") : message}</span>
      {!missing && (
        <Button type="button" variant="outline" size="sm" onClick={retry}>{t("skills.try_again")}</Button>
      )}
    </div>
  );
}
