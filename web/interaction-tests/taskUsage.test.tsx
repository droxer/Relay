import { fireEvent, render } from "@testing-library/react";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { expect, it, vi } from "vitest";
import { RecordUsage } from "../src/components/task-record/RecordUsage";
import en from "../src/i18n/locales/en/translation.json";
import cn from "../src/i18n/locales/zh-CN/translation.json";
import tw from "../src/i18n/locales/zh-TW/translation.json";
import type { TaskUsage } from "../src/types";

vi.mock("react-i18next", async (load) => load());

const tokens = { input: 30, output: 10, cache: 1000, total: 1040 };
const full = { runCount: 1, reportedRuns: 1, tokens };
async function mount(usage: TaskUsage, lng = "en") {
  const i18n = createInstance();
  await i18n.init({
    lng, fallbackLng: false, interpolation: { escapeValue: false },
    resources: { en: { translation: en }, "zh-CN": { translation: cn }, "zh-TW": { translation: tw } },
  });
  return render(<RecordUsage usage={usage} />, {
    wrapper: ({ children }) => <I18nextProvider i18n={i18n}>{children}</I18nextProvider>,
  });
}

it("keeps legacy cache reads out of fresh tokens and distinguishes estimates from billed zero", async () => {
  const view = await mount({ ...full, costUsd: 0.000125 });
  const summary = view.getByText("40 fresh tokens");
  expect(summary.textContent).toContain("$0.000125 estimated cost");
  fireEvent.click(summary);
  expect(view.container.querySelector("details")?.open).toBe(true);
  expect(view.getByText("1,040 total tokens · 1 run")).toBeTruthy();
  expect(view.getByText("1,000")).toBeTruthy();
  view.rerender(<RecordUsage usage={{ ...full, costUsd: 0, costFromProvider: true }} />);
  expect(view.getByText("$0.00 reported cost")).toBeTruthy();
});

it("shows coverage outside the disclosure and never prices incomplete usage", async () => {
  const view = await mount({ ...full, runCount: 3, costUsd: 1 });
  expect(view.getByText("1 of 3 runs reported usage").closest("details")).toBeNull();
  expect(view.getByText("Cost unavailable")).toBeTruthy();
  view.rerender(<RecordUsage usage={{ runCount: 3, reportedRuns: 0 }} />);
  expect(view.container.querySelector("details")).toBeNull();
  expect(view.getByText("Usage not reported · Cost unavailable")).toBeTruthy();
});

it.each(["en", "zh-CN", "zh-TW"])("renders localized task totals without a price in %s", async lng => {
  const view = await mount(full, lng);
  expect(view.container.textContent).toContain("1,040");
  expect(view.container.textContent).not.toMatch(/backlog\.|home\.|\$|NaN/);
});
