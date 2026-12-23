import { expect, it, vi } from "vitest";

it("keeps popup state selectors non-recursive after mock cleanup", () => {
  // Positioning can check these states after the test's spies are restored.
  vi.restoreAllMocks();
  const dialog = document.createElement("dialog");
  dialog.open = true;
  const matches = dialog.matches.bind(dialog);
  const reentry = vi.spyOn(dialog, "matches").mockReturnValue(false);

  expect(matches(":modal")).toBe(false);
  expect(matches(":fullscreen")).toBe(false);
  expect(reentry).not.toHaveBeenCalled();
  expect(matches("dialog[open]")).toBe(true);
});
