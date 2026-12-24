import { expect, type Locator } from "@playwright/test";

// The committed reference images use Chromium's macOS font rasterization.
export async function compareAppearance(
  target: Locator,
  name: string,
  options: { maxDiffPixels?: number } = {},
) {
  const page = target.page();
  if (process.platform !== "darwin" || page.context().browser()?.browserType().name() !== "chromium") return;
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await expect(target).toHaveScreenshot(name + ".png", { maxDiffPixels: options.maxDiffPixels ?? 50 });
}
