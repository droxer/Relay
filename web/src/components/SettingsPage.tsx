"use client";

import "../styles/features/settings-page.css";
import "../styles/features/preferences.css";

import { lazy, Suspense } from "react";
import { SectionShell, SectionRailPanel } from "./SectionShell";
import { useTranslation } from "react-i18next";
import { PageHeader } from "./PageHeader";
import { SectionNav, type SectionNavItem } from "./SectionNav";
import { settingsSections } from "../lib/settingsSections";
import { hrefForSettingsSection } from "../lib/appRoute";
import { AppearanceSection, LanguageSection } from "./settings/PreferenceSections";
import type { CurrentUser } from "../types";
import { AccountSection } from "./settings/AccountSection";
import { NotificationsSection } from "./settings/NotificationsSection";
import {
  IdentityUser,
  NavNotifications,
  PrefAppearance,
  PrefTags,
} from "./icons";
import type { Language, Theme } from "../lib/appStorage";
import type { SettingsSection } from "../lib/viewTypes";

const TagsSection = lazy(() => import("./settings/TagsSection").then(m => ({ default: m.TagsSection })));

type SettingsPageProps = {
  user: CurrentUser;
  onUserChange: (user: CurrentUser) => void;
  section: SettingsSection;
  onSelectSection: (section: SettingsSection) => void;
  theme: Theme;
  onThemeChange: (theme: Theme) => void;
  language: Language;
  onLanguageChange: (language: Language) => void;
};

/**
 * Personal settings: what the app tells a person about, and how it looks and
 * speaks. The rail-and-content shape is the shared one (see section-rail.css),
 * the same the control panel uses for the org-level equivalents. Each section
 * is a plain option list, so the column gives it a header and a scrolling
 * body. The command menu uses the same section labels and destinations.
 */
export function SettingsPage({
  user,
  onUserChange,
  section,
  onSelectSection,
  theme,
  onThemeChange,
  language,
  onLanguageChange,
}: SettingsPageProps) {
  const { t } = useTranslation();

  const icons = {
    account: IdentityUser,
    notifications: NavNotifications,
    tags: PrefTags,
    appearance: PrefAppearance,
  };
  const items: SectionNavItem<SettingsSection>[] = settingsSections.map(({ id, labelKey }) => ({
    id, label: t(labelKey), Icon: icons[id], href: hrefForSettingsSection(id),
  }));
  const activeNavSection: SettingsSection = section === "language" ? "appearance" : section;
  const sectionLabel = items.find((item) => item.id === activeNavSection)?.label ?? t("nav.settings");

  return (
    <SectionShell storageScope="settings"
      id="settings-panel"
      className="settings-page sec-shell"
      data-settings-section={section}
      aria-label={t("nav.settings")}
      tabIndex={-1}
    >
      <SectionRailPanel>
        {/* Title alone, like every other list rail in the app — see the
            note on the control panel's rail. */}
        <PageHeader
          title={t("nav.settings")}
          titleAs="h1"
          titleVariant="title"
        />
        <SectionNav
          items={items}
          value={activeNavSection}
          onChange={onSelectSection}
          label={t("nav.settings")}
        />
      </SectionRailPanel>

      <div className="sec-main">
        <PageHeader title={sectionLabel} titleAs="h2" titleVariant="title" />
        <div className="sec-section-body">
          {section === "account" ? (
            <AccountSection key={user.id} user={user} onUserChange={onUserChange} />
          ) : section === "notifications" ? (
            <NotificationsSection />
          ) : section === "tags" ? (
            <Suspense fallback={null}>
              <TagsSection />
            </Suspense>
          ) : (
            <div className="account-sections">
              <AppearanceSection theme={theme} onThemeChange={onThemeChange} />
              <LanguageSection language={language} onLanguageChange={onLanguageChange} />
            </div>
          )}
        </div>
      </div>
    </SectionShell>
  );
}
