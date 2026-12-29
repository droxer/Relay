import { expect, test as base, type Locator } from "@playwright/test";

const test = base.extend<{ designTheme: "light" | "dark" | undefined; designReady: void }>({
  designTheme: [undefined, { option: true }],
  // Cold dev-server startup must not consume the test body's interaction budget.
  designReady: [async ({ page, designTheme }, use) => {
    if (designTheme) {
      await page.goto("/dev/design-system");
      await page.getByRole("button", { name: `${designTheme === "light" ? "Light" : "Dark"} theme` }).click();
    }
    await use();
  }, { auto: true, timeout: 60_000 }],
});

// Resolve the expected token through the browser in the consumer's scope.
async function tokenStyle(locator: Locator, property: string, value: string) {
  return locator.evaluate((element, { property, value }) => {
    const probe = document.createElement("span");
    const styles = getComputedStyle(element);
    for (const name of styles) {
      if (name.startsWith("--")) probe.style.setProperty(name, styles.getPropertyValue(name));
    }
    probe.style.setProperty(property, value);
    // Inputs are void elements; probes must be siblings to participate in layout.
    element.parentElement!.appendChild(probe);
    const result = getComputedStyle(probe).getPropertyValue(property);
    probe.remove();
    return result;
  }, { property, value });
}

for (const theme of ["light", "dark"] as const) {
  test.describe(theme, () => {
    test.use({ designTheme: theme });

    test("responsive controls keep keyboard focus and readable labels", async ({ page }) => {
      const preview = page.getByTestId("layout-preview");
      const row = preview.locator(".inline-cluster");
      const height = await row.evaluate(el => el.clientHeight);
      await page.getByRole("button", { name: "Compact rows" }).click();
      expect(await row.evaluate(el => el.clientHeight)).toBeLessThan(height);
      await page.getByRole("button", { name: "Narrow preview" }).click();
      expect(await row.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      const save = preview.getByRole("button");
      await page.getByRole("button", { name: "Preview loading" }).focus();
      await page.keyboard.press("Tab");
      await expect(save).toBeFocused();
      await expect(save).toHaveCSS("outline-style", "solid");
      await page.keyboard.press("Enter");
      await expect(preview.getByRole("status")).toHaveText("Saving changes");
      await expect(save).toBeDisabled();
    });

    test("workspace typography follows viewport, pointer and language", async ({ page }) => {
      const fine = await page.evaluate(() => matchMedia("(pointer: fine)").matches);
      const answer = page.getByTestId("transcript-sample").locator("p").first();
      for (const width of [320, 390, 768, 820, 821, 1024, 1440]) {
        await page.setViewportSize({ width, height: 850 });
        const desktop = width > 820 && fine;
        for (const lang of ["en", "zh-CN", "zh-TW"]) {
          await page.evaluate(locale => { document.documentElement.lang = locale; }, lang);
          const metrics = await answer.evaluate(el => {
            const css = getComputedStyle(el);
            return [parseFloat(getComputedStyle(document.body).fontSize), parseFloat(css.fontSize),
              parseFloat(css.lineHeight), parseFloat(css.getPropertyValue("--type-label-track")),
              el.scrollWidth - el.clientWidth];
          });
          expect(metrics[0]).toBeCloseTo(14, 1);
          expect(metrics[1]).toBeCloseTo(15, 1);
          expect(metrics[2]).toBeCloseTo(lang === "en" ? 24 : 26.7, 1);
          expect(metrics[3]).toBe(desktop && lang === "en" ? -0.01 : 0);
          expect(metrics[4]).toBeLessThanOrEqual(1);
        }
      }
    });

    test("controls and file lists stay compact while documents use a reading hierarchy", async ({ page }) => {
      const field = page.getByRole("textbox", { name: "Page input", exact: true });
      const desktop = await page.evaluate(() => matchMedia("(min-width: 821px) and (pointer: fine)").matches);
      const reading = await tokenStyle(field, "font-size", "var(--fs-2)");
      const caption = await tokenStyle(field, "font-size", "var(--fs-1)");
      const documentBody = await tokenStyle(field, "font-size", "var(--fs-document)");
      const documentTitle = await tokenStyle(field, "font-size", "var(--fs-6)");
      const documentSection = await tokenStyle(field, "font-size", "var(--fs-5)");
      const documentSubheading = await tokenStyle(field, "font-size", "var(--fs-document-subheading)");
      const touch = await page.evaluate(() => matchMedia("(pointer: coarse)").matches);
      const fieldSize = touch ? await tokenStyle(field, "font-size", "var(--fs-input-touch)") : reading;
      const buttons = page.locator("section").filter({ has: page.getByRole("heading", { name: "Button sizes", exact: true }) }).getByRole("button");
      for (const button of await buttons.all()) await expect(button).toHaveCSS("font-size", reading);
      await expect(field).toHaveCSS("font-size", fieldSize);
      await expect(page.getByRole("combobox", { name: "Page select", exact: true })).toHaveCSS("font-size", fieldSize);
      await expect(page.getByRole("combobox", { name: "Small select", exact: true })).toHaveCSS("font-size", fieldSize);
      await expect(page.getByText("Standalone label", { exact: true })).toHaveCSS("font-size", reading);
      await expect(page.getByText("A hint under the control.", { exact: true })).toHaveCSS("font-size", reading);
      await expect(page.locator(".workspace-pick-title")).toHaveCSS("font-size", reading);
      await expect(page.locator(".workspace-pick-meta")).toHaveCSS("font-size", reading);
      const answer = page.getByTestId("transcript-sample");
      await expect(answer.locator("p").first()).toHaveCSS("font-size", await tokenStyle(answer, "font-size", "var(--fs-transcript)"));
      await expect(answer.locator("p").first()).toHaveCSS("margin-bottom", desktop ? "12px" : "20px");
      await expect(answer.locator("code")).toHaveCSS("padding-inline-start", "4px");
      await expect(page.locator(".doc-prose")).toHaveCSS("font-size", documentBody);
      await expect(page.locator(".doc-prose h1")).toHaveCSS("font-size", documentTitle);
      await expect(page.locator(".doc-prose h2")).toHaveCSS("font-size", documentSection);
      await expect(page.locator(".doc-prose h3")).toHaveCSS("font-size", documentSubheading);
      await expect(page.getByTestId("warning-badge")).toHaveCSS("font-size", caption);
      await page.getByRole("button", { name: "Open menu", exact: true }).click();
      await expect(page.getByRole("menuitem").first()).toHaveCSS("font-size", reading);
    });

    test("reading text and mobile fields follow a larger font preference", async ({ page }) => {
      // Doubling the root size models the rem scale under a larger browser
      // font preference; the touch floor must grow rather than stay at 16px.
      await page.evaluate(() => { document.documentElement.style.fontSize = "175%"; });
      const fileName = page.locator(".workspace-pick-title");
      const desktop = await page.evaluate(() => matchMedia("(min-width: 821px) and (pointer: fine)").matches);
      const reading = await tokenStyle(fileName, "font-size", "var(--fs-2)");
      expect(parseFloat(reading)).toBeCloseTo(28, 1);
      await expect(fileName).toHaveCSS("font-size", reading);
      const documentBody = await tokenStyle(fileName, "font-size", "var(--fs-document)");
      expect(parseFloat(documentBody)).toBeCloseTo(32, 1);
      const answer = page.getByTestId("transcript-sample");
      await expect(answer.locator("p").first()).toHaveCSS("font-size", await tokenStyle(answer, "font-size", "var(--fs-transcript)"));
      await expect(answer.locator("p").first()).toHaveCSS("margin-bottom", desktop ? "12px" : "20px");
      await expect(answer.locator("code")).toHaveCSS("padding-inline-start", "4px");
      await expect(page.locator(".doc-prose")).toHaveCSS("font-size", documentBody);
      const field = page.getByRole("textbox", { name: "Page input", exact: true });
      const touch = await page.evaluate(() => matchMedia("(pointer: coarse)").matches);
      const fieldSize = touch ? await tokenStyle(field, "font-size", "var(--fs-input-touch)") : reading;
      await expect(field).toHaveCSS("font-size", fieldSize);
      if (touch) expect(parseFloat(fieldSize)).toBeGreaterThan(16);
      // The text must fit, not merely compute to the larger requested size.
      const buttons = page.locator("section").filter({ has: page.getByRole("heading", { name: "Button sizes", exact: true }) }).getByRole("button");
      for (const control of [field, ...await buttons.all()]) {
        const dimensions = await control.evaluate((element) => {
          const style = getComputedStyle(element);
          return {
            available: element.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom),
            line: parseFloat(style.lineHeight),
          };
        });
        expect(dimensions.available).toBeGreaterThanOrEqual(Math.floor(dimensions.line));
      }
    });

    test("compound fields grow with text and remain operable", async ({ page }) => {
      await page.evaluate(() => { document.documentElement.style.fontSize = "175%"; });
      const date = page.getByRole("button", { name: /Run date/ });
      const number = page.getByRole("textbox", { name: "Quantity", exact: true });
      for (const control of [date, number]) {
        const box = await control.evaluate((element) => {
          const cs = getComputedStyle(element);
          return {
            height: element.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom),
            line: parseFloat(cs.lineHeight),
            parentHeight: element.parentElement!.clientHeight,
            controlHeight: element.getBoundingClientRect().height,
          };
        });
        expect(box.height).toBeGreaterThanOrEqual(Math.floor(box.line));
        expect(box.parentHeight).toBeGreaterThanOrEqual(Math.floor(box.controlHeight));
      }
      await number.focus();
      await page.keyboard.press("ArrowUp");
      await expect(number).toHaveValue("4");
      await expect(number.locator("..")).toHaveCSS("outline", await tokenStyle(number, "outline", "var(--focus-outline)"));
      await expect(number).toHaveCSS("outline-style", "none");
      await expect(number.locator("..")).toHaveCSS("border-top-color", await tokenStyle(number, "color", "var(--field-border)"));
      await date.click();
      await expect(page.locator("[data-slot=popover-content]")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(date).toBeFocused();
    });

    test("admin tabs leave space for the shared focus ring", async ({ page }) => {
      const tab = page.getByRole("button", { name: "Users", exact: true });
      await page.keyboard.press("Tab");
      await tab.focus();
      const geometry = await tab.evaluate(element => {
        const cs = getComputedStyle(element);
        const nav = element.closest("nav")!.getBoundingClientRect();
        const box = element.getBoundingClientRect();
        const extent = parseFloat(cs.outlineWidth) + parseFloat(cs.outlineOffset);
        const frame = element.closest(".adm-users-tabs")!;
        const rule = frame.getBoundingClientRect().bottom - parseFloat(getComputedStyle(frame).borderBottomWidth);
        return {
          top: box.top - extent - nav.top,
          bottom: nav.bottom - box.bottom - extent,
          offset: parseFloat(cs.outlineOffset),
          underlineGap: rule - box.bottom,
        };
      });
      // The ring's breathing room must not lift the underline off the hairline.
      expect(Math.abs(geometry.underlineGap)).toBeLessThanOrEqual(0.5);
      expect(geometry.offset).toBeGreaterThan(0);
      expect(geometry.top).toBeGreaterThanOrEqual(0);
      expect(geometry.bottom).toBeGreaterThanOrEqual(0);
    });

    test("select and checked switch retain their control chrome", async ({ page }) => {
      const select = page.getByRole("combobox", { name: "Page select", exact: true });
      await expect(select).toHaveCSS("border-top-style", "solid");
      expect(parseFloat(await select.evaluate(el => getComputedStyle(el).borderTopWidth))).toBeGreaterThan(0);
      const control = page.getByRole("switch", { name: "Example switch" });
      await control.click();
      await expect(control).toBeChecked();
      await expect(control).toHaveCSS("background-color", await tokenStyle(control, "background-color", "var(--action)"));
    });

    /* A chip that was migrated onto Badge must keep the primitive's SHAPE and
       differ only in fill, ink, or its own layout residue. Three surfaces used
       to draw their own radius, hairline, inline pad and label size; nothing
       but review memory kept them equal to the primitive afterwards, which is
       how they drifted in the first place. Geometry is compared property by
       property against a reference Badge rather than asserted as literals, so
       this test follows the primitive when it is tuned instead of pinning it. */
    test("consolidated chips keep the Badge geometry", async ({ page }) => {
      const GEOMETRY = [
        "borderRadius", "borderTopWidth",
        "paddingLeft", "paddingRight", "paddingTop", "paddingBottom",
        "fontSize", "fontWeight", "lineHeight", "height",
      ];
      const measured = await page.evaluate((props) => {
        const read = (selector: string) => {
          const el = document.querySelector(selector);
          if (!el) return null;
          const cs = getComputedStyle(el);
          return Object.fromEntries(props.map((p) => [p, cs[p as never] as string]));
        };
        return {
          reference: read(".badge-probe-ref"),
          inventory: read(".adm-agent-inventory-pill"),
          emptyTag: read(".adm-dash-empty-tag"),
          langBadge: read(".pref-lang-badge"),
        };
      }, GEOMETRY);

      expect(measured.reference).not.toBeNull();
      for (const key of ["inventory", "emptyTag", "langBadge"] as const) {
        expect(measured[key], `${key} is missing from the specimen`).not.toBeNull();
        // The inventory pill is also `.code`: Space Mono ships Regular only
        // and font-synthesis is off, so the code face is set at 400 rather
        // than claiming a 500 it cannot draw. Every other property must match.
        const expected = key === "inventory" ? { ...measured.reference, fontWeight: "400" } : measured.reference;
        expect(measured[key], `${key} drifted from the Badge geometry`).toEqual(expected);
      }
    });

    test("menu and select highlights share concentric inset corners", async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      const touch = await page.evaluate(() => matchMedia("(pointer: coarse)").matches && innerWidth <= 820);
      const check = async (popup: Locator, row: Locator) => {
        await expect(popup).toBeVisible();
        await expect(popup).toHaveCSS("padding-left", await tokenStyle(popup, "padding-left", touch ? "var(--sp-2)" : "var(--sp-1)"));
        const outer = await popup.boundingBox();
        const inner = await row.boundingBox();
        expect(outer).not.toBeNull();
        expect(inner).not.toBeNull();
        const geometry = await popup.evaluate(el => {
          const css = getComputedStyle(el);
          return { radius: parseFloat(css.borderTopLeftRadius), inset: parseFloat(css.paddingLeft) };
        });
        expect(inner!.x - outer!.x).toBeCloseTo(geometry.inset, 1);
        const radius = await row.evaluate(el => parseFloat(getComputedStyle(el).borderTopLeftRadius));
        expect(radius).toBeCloseTo(geometry.radius - geometry.inset, 1);
      };

      await page.getByRole("button", { name: "Open menu", exact: true }).click();
      await check(page.locator('[data-slot="dropdown-menu-content"]'), page.getByRole("menuitem", { name: "First action", exact: true }));
      await page.keyboard.press("Escape");
      for (const name of ["Page select", "Grouped select"]) {
        await page.getByRole("combobox", { name, exact: true }).click();
        const popup = page.locator('[data-slot="select-content"][data-open]');
        await check(popup, popup.getByRole("option").first());
        /* The popup opens over the trigger, under the resting pointer, so a
           hover can take the highlight back from the keyboard. Park the
           pointer and confirm End landed before Enter commits it. */
        await page.mouse.move(0, 0);
        await page.keyboard.press("End");
        await expect(popup.getByRole("option", { name: "Second option" })).toHaveAttribute("data-highlighted", "");
        await page.keyboard.press("Enter");
        await expect(page.getByRole("combobox", { name, exact: true })).toContainText("Second option");
      }
    });

    test("offline status uses the reusable compact Badge geometry", async ({ page }) => {
      const offline = page.locator(".offline-badge").first();
      const compact = page.getByTestId("compact-badge");
      await expect(offline).toHaveAttribute("data-size", "compact");
      await expect(compact).toBeVisible();
      for (const property of ["min-height", "padding-left", "padding-right", "border-radius", "line-height"]) {
        await expect(offline).toHaveCSS(property, await compact.evaluate((el, prop) => getComputedStyle(el).getPropertyValue(prop), property));
      }
      await expect(compact).toHaveCSS("border-radius", await tokenStyle(compact, "border-radius", "var(--r-1)"));
      const height = await compact.evaluate(el => el.getBoundingClientRect().height);
      const normal = page.locator(".badge-probe-ref");
      expect(height).toBeLessThan(await normal.evaluate(el => el.getBoundingClientRect().height));
    });

    test("status edges resolve each component's tone", async ({ page }) => {
      for (const [id, tone] of [["warning-badge", "--warn"], ["error-badge", "--err"], ["live-badge", "--live"]]) {
        const badge = page.getByTestId(id);
        await expect(badge).toHaveCSS("border-top-color", await tokenStyle(badge, "border-top-color", `color-mix(in oklab, var(${tone}) 42%, transparent)`));
      }
      const alert = page.getByRole("alert").filter({ hasText: "Unable to save" });
      await expect(alert).toHaveCSS("border-top-color", await tokenStyle(alert, "border-top-color", "color-mix(in oklab, var(--err) 42%, transparent)"));
    });

    test("drawer fields preserve the field border and an invalid one", async ({ page }) => {
      await page.getByRole("button", { name: "Open drawer" }).click();
      const field = page.getByRole("textbox", { name: "Overlay input", exact: true });
      await expect(field).toHaveCSS("border-top-color", await tokenStyle(field, "border-top-color", "var(--field-border)"));
      for (const input of [field, page.getByRole("textbox", { name: "Overlay notes" })]) {
        await input.focus();
        await expect(input).toHaveCSS("border-top-width", "1px");
        await expect(input).toHaveCSS("outline-offset", "2px");
        await expect(input).toHaveCSS("outline", await tokenStyle(input, "outline", "var(--focus-outline)"));
        await expect(input).toHaveCSS("border-top-color", await tokenStyle(input, "color", "var(--field-border)"));
      }
      const invalid = page.getByRole("textbox", { name: "Invalid overlay input" });
      await expect(invalid).toHaveCSS("border-top-color", await tokenStyle(invalid, "border-top-color", "var(--err)"));
      await expect(invalid).toHaveCSS("border-top-width", "1px");
      await expect(invalid).toHaveCSS("border-top-style", "solid");
      await expect(invalid).toHaveCSS("outline-style", "none");
      await page.keyboard.press("Shift+Tab");
      await expect(invalid).toBeFocused();
      await expect(invalid).toHaveCSS("border-top-width", "1px");
      await expect(invalid).toHaveCSS("outline", await tokenStyle(invalid, "outline", "var(--focus-outline-danger)"));
      await expect(invalid).toHaveCSS("outline-offset", "2px");
      await page.keyboard.press("Shift+Tab");
      await expect(field).toBeFocused();
      await expect(field).toHaveCSS("outline", await tokenStyle(field, "outline", "var(--focus-outline)"));
      await expect(invalid).toHaveCSS("outline-style", "none");
    });

    test("prompt fields keep the shared field border and keyboard focus", async ({ page }) => {
      await page.getByRole("button", { name: "Open prompt" }).click();
      const field = page.getByRole("textbox", { name: "Example prompt" });
      await expect(field).toBeFocused();
      await expect(field).toHaveValue("Draft");
      expect(await field.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd])).toEqual([0, 5]);
      await expect(field).toHaveCSS("outline-style", "solid");
      await page.keyboard.press("Tab");
      await expect(field).toHaveCSS("border-top-color", await tokenStyle(field, "border-top-color", "var(--field-border)"));
      await page.keyboard.press("Escape");
      await expect(page.getByRole("button", { name: "Open prompt" })).toBeFocused();
    });

    test("switch track keeps its geometry on touch", async ({ page }, testInfo) => {
      const control = page.getByRole("switch", { name: "Example switch" });
      await expect(control).toHaveCSS("height", "20px");
      await expect(control).toHaveCSS("width", "36px");
      const target = await control.evaluate(el => {
        const track = getComputedStyle(el);
        const hit = getComputedStyle(el, "::after");
        return { width: parseFloat(track.width) - parseFloat(hit.left) - parseFloat(hit.right), height: parseFloat(track.height) - parseFloat(hit.top) - parseFloat(hit.bottom) };
      });
      expect(target.width).toBeGreaterThanOrEqual(44);
      expect(target.height).toBeGreaterThanOrEqual(44);
      await page.screenshot({ path: testInfo.outputPath("specimen.png"), fullPage: true });
    });

    test("disabled controls use the shared opacity", async ({ page }) => {
      for (const control of [page.getByRole("button", { name: "Disabled action" }), page.getByRole("textbox", { name: "Disabled input" })]) {
        await expect(control).toHaveCSS("opacity", await tokenStyle(control, "opacity", "var(--opacity-disabled)"));
      }
    });

    test("small controls have matching heights", async ({ page }) => {
      const button = page.getByRole("button", { name: "Small button" });
      const select = page.getByRole("combobox", { name: "Small select" });
      await expect(button).toHaveCSS("height", await select.evaluate(el => getComputedStyle(el).height));
    });

    /* The menu keyboard contract. The two rail menus this primitive replaced
       implemented ArrowUp/ArrowDown and Escape by hand and implemented neither
       typeahead nor Home/End — omissions that are invisible on screen, which
       is why they want a test rather than a review. */
    test("dropdown menu carries the full menu keyboard contract", async ({ page }) => {
      const trigger = page.getByRole("button", { name: "Open menu" });
      await expect(trigger).toHaveAttribute("aria-haspopup", "menu");

      await trigger.click();
      const menu = page.getByRole("menu");
      await expect(menu).toBeVisible();
      await expect(trigger).toHaveAttribute("aria-expanded", "true");

      // Arrow keys move the highlight; Home/End jump to the ends.
      await page.keyboard.press("ArrowDown");
      await expect(page.getByRole("menuitem", { name: "First action" })).toBeFocused();
      await page.keyboard.press("End");
      await expect(page.getByRole("menuitem", { name: "Destructive action" })).toBeFocused();
      await page.keyboard.press("Home");
      await expect(page.getByRole("menuitem", { name: "First action" })).toBeFocused();

      // Typeahead — the part neither hand-rolled menu had.
      await page.keyboard.type("sec");
      await expect(page.getByRole("menuitem", { name: "Second action" })).toBeFocused();

      // Escape closes and returns focus to the trigger.
      await page.keyboard.press("Escape");
      await expect(menu).toBeHidden();
      await expect(trigger).toBeFocused();
    });

    test("menus and selects share their floating or mobile sheet surface", async ({ page }) => {
      const touch = await page.evaluate(() => matchMedia("(pointer: coarse)").matches && innerWidth <= 820);
      const check = async (popup: Locator) => {
        await expect(popup).toBeVisible();
        const elevation = touch ? "0 0 0 100vmax var(--scrim)" : "var(--shadow-2)";
        const expected = await tokenStyle(popup, "box-shadow", elevation);
        // Phone action sheets dim the page; pointer popups use soft elevation.
        // Wait for their opening transition before measuring the painted state.
        await expect.poll(async () => (await popup.evaluate(el => getComputedStyle(el).boxShadow))
          .replaceAll("rgba(0, 0, 0, 0) 0px 0px 0px 0px, ", "")).toBe(expected);
        await expect(popup).toHaveCSS("background-color", await tokenStyle(popup, "background-color", "var(--popover)"));
        await expect(popup).toHaveCSS("border-top-left-radius", await tokenStyle(popup, "border-radius", touch ? "var(--r-sheet)" : "var(--radius-container)"));
        await expect(popup).toHaveCSS("border-bottom-left-radius", touch ? "0px" : await tokenStyle(popup, "border-radius", "var(--r-3)"));
      };
      await page.getByRole("button", { name: "Open menu" }).click();
      await check(page.locator('[data-slot="dropdown-menu-content"][data-open]'));
      await page.keyboard.press("Escape");
      await page.getByRole("combobox", { name: "Page select", exact: true }).click();
      await check(page.locator('[data-slot="select-content"][data-open]'));
    });

    /* The highlighted row has to be visible against the popup it sits in, and
       read as RAISED toward the ink. `--accent` once pointed at --surface-1:
       in light that equals --popover (#ffffff on #ffffff, an invisible
       highlight), in dark it sank below the menu. Composited on a canvas so a
       translucent wash is measured as painted, not as a declared value. */
    test("menu highlight lifts off the popup toward the ink", async ({ page }) => {
      await page.getByRole("button", { name: "Open menu" }).click();
      await page.keyboard.press("ArrowDown");
      const item = page.getByRole("menuitem", { name: "First action" });
      await expect(item).toHaveAttribute("data-highlighted", "");
      const menu = page.locator('[data-slot="dropdown-menu-content"]');
      const popup = await menu.evaluate(el => getComputedStyle(el).backgroundColor);
      const wash = await item.evaluate(el => getComputedStyle(el).backgroundColor);
      const ink = await menu.evaluate(el => getComputedStyle(el).color);
      const [popupL, highlightL, inkL] = await page.evaluate(({ popup, wash, ink }) => {
        const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
        const paint = (...layers: string[]) => {
          ctx.clearRect(0, 0, 1, 1);
          for (const fill of layers) { ctx.fillStyle = fill; ctx.fillRect(0, 0, 1, 1); }
          const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
          const lin = (c: number) => { const v = c / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
          return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
        };
        return [paint(popup), paint(popup, wash), paint(ink)];
      }, { popup, wash, ink });
      const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      expect(contrast(highlightL, popupL)).toBeGreaterThan(1.1);
      expect(Math.sign(highlightL - popupL)).toBe(Math.sign(inkL - popupL));
    });

    /* The splitter's `grows` prop is the one thing the shared ResizeHandle can
       get silently wrong: a panel whose arrow keys run backwards screenshots
       identically and only fails under the hand. The three shell splitters do
       not agree on direction — the rail and thread list grow rightward, the
       space panel grows leftward — so both directions are pinned here. */
    test("resize handle keyboard follows its grow direction", async ({ page }) => {
      const growsEnd = page.getByRole("separator", { name: "Grows inline-end" });
      await expect(growsEnd).toHaveAttribute("aria-valuenow", "240");
      await growsEnd.focus();
      await page.keyboard.press("ArrowRight");
      // Grows inline-end: the right arrow widens it.
      await expect(growsEnd).toHaveAttribute("aria-valuenow", "256");
      await page.keyboard.press("ArrowLeft");
      await expect(growsEnd).toHaveAttribute("aria-valuenow", "240");

      const growsStart = page.getByRole("separator", { name: "Grows inline-start" });
      await growsStart.focus();
      await page.keyboard.press("ArrowRight");
      // Grows inline-start: the SAME key narrows it. The inversion is the point.
      await expect(growsStart).toHaveAttribute("aria-valuenow", "224");

      // Home restores the default in both orientations.
      await page.keyboard.press("Home");
      await expect(growsStart).toHaveAttribute("aria-valuenow", "240");
    });

    test("resize handle exposes the splitter value contract", async ({ page }) => {
      const handle = page.getByRole("separator", { name: "Grows inline-end" });
      // A focusable separator with a value is an ARIA splitter; all three
      // readings must be present or a screen reader announces no position.
      await expect(handle).toHaveAttribute("aria-valuemin", "100");
      await expect(handle).toHaveAttribute("aria-valuemax", "400");
      await expect(handle).toHaveAttribute("aria-orientation", "vertical");
      await expect(handle).toHaveAttribute("tabindex", "0");
    });

    test("toast uses floating surface and motion roles", async ({ page }) => {
      await page.getByRole("button", { name: "Show toast" }).click();
      const toast = page.locator('[data-slot="toast"]').first();
      await expect(toast).toBeVisible();
      const shadow = await toast.evaluate(el => getComputedStyle(el).boxShadow);
      const ring = await tokenStyle(toast, "box-shadow", "var(--shadow-2)");
      // Tailwind prepends zero-size transparent ring slots; only the visible
      // shadow must equal the shared floating edge and soft-shadow recipe.
      expect(shadow.replaceAll("rgba(0, 0, 0, 0) 0px 0px 0px 0px, ", "")).toBe(ring);
      const slow = await tokenStyle(toast, "transition-duration", "var(--t-slow)");
      await expect(toast).toHaveCSS("transition-property", "transform, opacity");
      await expect(toast).toHaveCSS("transition-duration", [slow, slow].join(", "));
      await page.emulateMedia({ reducedMotion: "reduce" });
      expect(await toast.evaluate(el => parseFloat(getComputedStyle(el).transitionDuration))).toBeLessThan(0.001);
    });
  });
}

test("token preview compares both themes at comfortable and compact densities", async ({ page }) => {
  await page.goto(new URL("../../docs/design-options/tokens.html", import.meta.url).href);
  for (const theme of ["dark", "light"]) {
    const frame = page.frameLocator(`iframe[data-theme="${theme}"]`);
    const row = frame.locator(".row").first();
    await expect(row).toHaveCSS("padding-top", "12px");
    await expect(frame.locator("#type")).toContainText("14 / 22 px");
    const prose = frame.locator(".agent-prose:visible");
    await expect(prose.locator("p").first()).toHaveCSS("margin-bottom", "12px");
    await expect(prose.locator("code")).toHaveCSS("padding-inline-start", "4px");
    const checkbox = row.getByRole("checkbox");
    await checkbox.press("Space");
    await expect(checkbox).not.toBeChecked();
    await expect(row).toHaveCSS("outline-style", "solid");
    const assignee = row.locator(".task-assignee-name");
    await expect(assignee).toHaveCSS("color", await tokenStyle(assignee, "color", "var(--ink-2)"));
  }
  await page.selectOption("#density", "compact");
  await page.selectOption("#language", "zh-CN");
  for (const theme of ["dark", "light"]) {
    const frame = page.frameLocator(`iframe[data-theme="${theme}"]`);
    await expect(frame.locator(".row").first()).toHaveCSS("padding-top", "8px");
    await expect(frame.locator(".agent-prose:visible")).toContainText("重试");
    await expect(frame.locator("#type")).toContainText("14 / 24 px");
    expect(await frame.locator("article").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  await page.selectOption("#scale", "base");
  for (const theme of ["dark", "light"]) {
    const frame = page.frameLocator(`iframe[data-theme="${theme}"]`);
    await expect(frame.locator("#type")).toContainText("15 / 27 px");
    expect(await frame.locator("article").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
});
