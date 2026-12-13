import { defineConfig, devices } from "@playwright/test";
import recovery from "./playwright.recovery.config";

export default defineConfig({
  ...recovery,
  testMatch: ["taskQuality.spec.ts", "filterChips.spec.ts"],
  use: { ...recovery.use, launchOptions: {}, timezoneId: "UTC", reducedMotion: "reduce" },
  projects: [
    { name: "chromium", testMatch: ["taskQuality.spec.ts", "filterChips.spec.ts", "browserZoom.spec.ts"], use: { browserName: "chromium" } },
    { name: "firefox", use: { browserName: "firefox", launchOptions: { executablePath: process.env.PLAYWRIGHT_FIREFOX_EXECUTABLE_PATH } } },
    { name: "mobile-webkit", testMatch: ["taskQuality.spec.ts"], use: { ...devices["iPhone 13"] } },
  ],
});
