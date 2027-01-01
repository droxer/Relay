"use client";

import { lazy, Suspense, useState, type FormEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { changePassword, updateAccountProfile, updateUserPreferences } from "../../api";
import type { CurrentUser } from "../../types";
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH, passwordProblem } from "../../lib/passwordPolicy";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { AccountAvatar } from "../AccountAvatar";
import { AVATAR } from "../icons";

const PresetAvatarGrid = lazy(() => import("../PresetAvatarGrid").then(m => ({ default: m.PresetAvatarGrid })));

const IDENTITY_AVATAR_SIZE = AVATAR.xl;

/** Who is signed in: the saved name, never the draft being typed. */
function AccountIdentity({ user }: { user: CurrentUser }) {
  const name = user.displayName ?? user.username;
  return (
    <div className="account-identity">
      <AccountAvatar user={user} size={IDENTITY_AVATAR_SIZE} />
      <div className="account-identity-copy flex flex-col gap-(--sp-1) min-w-0">
        <p className="account-identity-name">{name}</p>
        <p className="account-identity-meta">
          <span>@{user.username}</span>
          {user.email ? <span>{user.email}</span> : null}
        </p>
      </div>
    </div>
  );
}

/** A group label over a framed panel, the same grammar as the notification
    and appearance option lists. The footer holds the panel's one action. */
function AccountPanel({ id, title, footer, children }: {
  id: string;
  title: string;
  footer: ReactNode;
  children: ReactNode;
}) {
  return (
    <>
      <h3 id={id} className="pref-group-label">{title}</h3>
      <div className="account-panel">
        <div className="account-panel-body">{children}</div>
        <div className="account-panel-footer">{footer}</div>
      </div>
    </>
  );
}

export function AccountSection({ user, onUserChange }: {
  user: CurrentUser;
  onUserChange: (user: CurrentUser) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<string | undefined>();
  const [savingAvatar, setSavingAvatar] = useState(false);
  const [avatarError, setAvatarError] = useState(false);
  const saved = user.avatarPreset ?? "";
  const [name, setName] = useState(user.displayName ?? user.username);
  const [displayRole, setDisplayRole] = useState(user.displayRole ?? "");
  const roleChanged = displayRole.trim() !== (user.displayRole ?? "");
  const profileChanged = roleChanged || name.trim() !== (user.displayName ?? user.username);
  const [profileBusy, setProfileBusy] = useState(false);
  const [profileError, setProfileError] = useState("");
  const [profileSaved, setProfileSaved] = useState(false);
  const [current, setCurrent] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [passwordError, setPasswordError] = useState("");
  const [passwordSaved, setPasswordSaved] = useState(false);

  async function saveAvatar() {
    if (draft === undefined || savingAvatar || profileBusy) return;
    setSavingAvatar(true);
    setAvatarError(false);
    try {
      const result = await updateUserPreferences({ avatarPreset: draft });
      onUserChange(result.user);
      setDraft(undefined);
    } catch {
      setAvatarError(true);
    } finally {
      setSavingAvatar(false);
    }
  }

  async function saveProfile(event: FormEvent) {
    event.preventDefault();
    if (profileBusy || savingAvatar || !name.trim() || !profileChanged) return;
    setProfileBusy(true);
    setProfileError("");
    setProfileSaved(false);
    try {
      const result = await updateAccountProfile({
        displayName: name.trim(),
        ...(roleChanged ? { displayRole: displayRole.trim() } : {}),
      });
      onUserChange(result.user);
      setName(result.user.displayName ?? result.user.username);
      setDisplayRole(result.user.displayRole ?? "");
      setProfileSaved(true);
    } catch (error) {
      setProfileError(error instanceof Error ? error.message : t("account.save_error"));
    } finally { setProfileBusy(false); }
  }

  async function savePassword(event: FormEvent) {
    event.preventDefault();
    if (passwordBusy) return;
    setPasswordSaved(false);
    const problem = passwordProblem(password, [user.username, user.displayName, user.email]);
    if (problem || password !== confirm || password === current) {
      setPasswordError(problem
        ? t(`waitlist.password_problem_${problem}`, { min: MIN_PASSWORD_LENGTH, max: MAX_PASSWORD_LENGTH })
        : t(password !== confirm ? "account.password_mismatch" : "account.password_same"));
      return;
    }
    setPasswordBusy(true);
    setPasswordError("");
    try {
      await changePassword({ currentPassword: current, newPassword: password });
      setCurrent(""); setPassword(""); setConfirm("");
      setPasswordSaved(true);
    } catch (error) {
      setPasswordError(error instanceof Error ? error.message : t("account.save_error"));
    } finally { setPasswordBusy(false); }
  }

  return (
    <div className="account-settings flex flex-col gap-(--sp-6)">
      <div className="flex items-center justify-between gap-2">
        <AccountIdentity user={user} />
        <Button variant="outline" onClick={() => setDraft(saved)} disabled={draft !== undefined}>
          {t("account.choose_avatar")}
        </Button>
      </div>
      {draft !== undefined && (
        <div className="flex flex-col gap-3">
          <Suspense fallback={null}>
            <PresetAvatarGrid kind="agents" value={draft || null} onChange={setDraft} disabled={savingAvatar} />
          </Suspense>
          {avatarError && <Alert>{t("account.save_error")}</Alert>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" disabled={savingAvatar || !draft} onClick={() => setDraft("")}>
              {t("account.reset_avatar")}
            </Button>
            <Button variant="outline" disabled={savingAvatar} onClick={() => { setDraft(undefined); setAvatarError(false); }}>
              {t("dialog.cancel")}
            </Button>
            <Button variant={draft === saved ? "outline" : "default"} loading={savingAvatar} disabled={savingAvatar || profileBusy || draft === saved} onClick={saveAvatar}>
              {t("account.save_avatar")}
            </Button>
          </div>
        </div>
      )}

      <form className="account-group" onSubmit={(event) => void saveProfile(event)} aria-labelledby="account-profile-title" aria-busy={profileBusy}>
        <AccountPanel
          id="account-profile-title"
          title={t("account.profile")}
          footer={<>
            {profileSaved ? <p className="account-panel-note" role="status">{t("account.profile_saved")}</p> : <span className="account-panel-note" />}
            <Button type="submit" variant={profileChanged && name.trim() ? "default" : "outline"} loading={profileBusy} disabled={profileBusy || savingAvatar || !name.trim() || !profileChanged}>{t("account.save_profile")}</Button>
          </>}
        >
          <Field label={t("account.display_name")}>
            <Input aria-invalid={Boolean(profileError) || undefined} aria-describedby={profileError ? "account-profile-hint account-profile-error" : "account-profile-hint"} value={name} onChange={(event) => { setName(event.target.value); setProfileSaved(false); setProfileError(""); }} required maxLength={100} autoComplete="nickname" disabled={profileBusy} />
          </Field>
          <p id="account-profile-hint" className="account-field-hint">{t("account.profile_hint")}</p>
          <Field label={t("account.display_role")}>
            <Input aria-invalid={Boolean(profileError) || undefined} aria-describedby={profileError ? "account-profile-error" : undefined} value={displayRole} maxLength={60} disabled={profileBusy} onChange={(event) => {
              setDisplayRole(event.target.value);
              setProfileSaved(false);
              setProfileError("");
            }} />
          </Field>
          {profileError ? <Alert id="account-profile-error">{profileError}</Alert> : null}
        </AccountPanel>
      </form>

      <form className="account-group" onSubmit={(event) => void savePassword(event)} aria-labelledby="account-password-title" aria-busy={passwordBusy}>
        <AccountPanel
          id="account-password-title"
          title={t("account.change_password")}
          footer={<>
            {passwordSaved
              ? <p className="account-panel-note" role="status">{t("account.password_saved")}</p>
              : <p className="account-panel-note">{t("account.sessions_hint")}</p>}
            <Button type="submit" variant={current && password && confirm ? "default" : "outline"} loading={passwordBusy} disabled={passwordBusy || !current || !password || !confirm}>{t("account.change_password")}</Button>
          </>}
        >
          <Input className="sr-only" tabIndex={-1} aria-hidden="true" value={user.username} readOnly autoComplete="username" />
          <Field label={t("account.current_password")}>
            <Input type="password" aria-invalid={Boolean(passwordError) || undefined} aria-describedby={passwordError ? "account-password-error" : undefined} value={current} onChange={(event) => { setCurrent(event.target.value); setPasswordSaved(false); setPasswordError(""); }} autoComplete="current-password" required maxLength={MAX_PASSWORD_LENGTH} disabled={passwordBusy} />
          </Field>
          <Field label={t("account.new_password")}>
            <Input type="password" aria-invalid={Boolean(passwordError) || undefined} aria-describedby={passwordError ? "account-password-hint account-password-error" : "account-password-hint"} value={password} onChange={(event) => { setPassword(event.target.value); setPasswordSaved(false); setPasswordError(""); }} autoComplete="new-password" required minLength={MIN_PASSWORD_LENGTH} maxLength={MAX_PASSWORD_LENGTH} disabled={passwordBusy} />
          </Field>
          <p id="account-password-hint" className="account-field-hint">{t("account.password_hint", { min: MIN_PASSWORD_LENGTH })}</p>
          <Field label={t("account.confirm_password")}>
            <Input type="password" aria-invalid={Boolean(passwordError) || undefined} aria-describedby={passwordError ? "account-password-error" : undefined} value={confirm} onChange={(event) => { setConfirm(event.target.value); setPasswordSaved(false); setPasswordError(""); }} autoComplete="new-password" required maxLength={MAX_PASSWORD_LENGTH} disabled={passwordBusy} />
          </Field>
          {passwordError ? <Alert id="account-password-error">{passwordError}</Alert> : null}
        </AccountPanel>
      </form>
    </div>
  );
}
