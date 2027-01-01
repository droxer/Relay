import { render } from "@testing-library/react";
import { expect, it } from "vitest";
import { ActionSearch, ComposerStop, ICON, ICON_STROKE_LARGE } from "../src/components/icons";

it("keeps small outline icons legible without thickening large artwork", () => {
  const { container, rerender } = render(<ActionSearch />);
  const controlStroke = container.querySelector("svg")?.getAttribute("stroke-width");
  for (const size of [ICON.xs, ICON.sm, ICON.md, ICON.lg, ICON.nav, ICON.xl]) {
    rerender(<ActionSearch size={size} />);
    const svg = container.querySelector("svg")!;
    if (size === ICON.md) expect(svg.getAttribute("stroke-width")).toBe(controlStroke);
    const pixels = Number(svg.getAttribute("stroke-width")) * size / 24;
    expect(pixels).toBeGreaterThanOrEqual(0.85);
    expect(pixels).toBeLessThanOrEqual(1.3);
  }
  rerender(<ActionSearch size={ICON.hero} strokeWidth={ICON_STROKE_LARGE} />);
  expect(container.querySelector("svg")?.getAttribute("stroke-width")).toBe(String(ICON_STROKE_LARGE));
  rerender(<ComposerStop size={ICON.sm} />);
  expect(container.querySelector("svg")?.getAttribute("stroke")).toBe("none");
});
