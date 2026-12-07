import { render, screen } from "@testing-library/react";
import { createElement } from "react";
import { expect, it } from "vitest";

import { ListSkeleton } from "../src/components/ListSkeleton";
import { DetailSkeleton, type DetailSkeletonVariant } from "../src/components/DetailSkeleton";

it("announces loading by name while drawing rows the shape of the list", () => {
  const { container } = render(createElement(ListSkeleton, { label: "Loading agents", rows: 4 }));
  const status = screen.getByRole("status");
  expect(status.textContent).toContain("Loading agents");
  expect(status.getAttribute("aria-busy")).toBe("true");
  const rows = container.querySelectorAll(".list-skeleton-row");
  expect(rows).toHaveLength(4);
  for (const row of rows) expect(row.getAttribute("aria-hidden")).toBe("true");
});

it("defaults to a screenful of rows and supports compact density", () => {
  const { container } = render(createElement(ListSkeleton, { label: "Loading", compact: true }));
  expect(container.querySelector(".list-skeleton--compact")).not.toBeNull();
  expect(container.querySelectorAll(".list-skeleton-row").length).toBeGreaterThanOrEqual(5);
});

it.each<DetailSkeletonVariant>(["page", "record", "project", "skill", "preview", "file", "section", "transcript"])(
  "renders DetailSkeleton variant %s with accessible status and hidden bars",
  (variant) => {
    const { container } = render(createElement(DetailSkeleton, { label: `Loading ${variant}`, variant }));
    const status = screen.getByRole("status");
    expect(status.textContent).toContain(`Loading ${variant}`);
    expect(status.getAttribute("aria-busy")).toBe("true");
    expect(container.querySelector(`.detail-skeleton--${variant}`)).not.toBeNull();
    expect(container.querySelectorAll(".list-skeleton-bar").length).toBeGreaterThan(0);
  },
);
