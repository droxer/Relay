import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { SideNav } from "../src/components/SideNav";

function renderSideNav(sidenavExpanded: boolean, options?: { compactRail?: boolean; onToggle?: (v: boolean) => void; onSearch?: () => void }) {
  const onToggle = options?.onToggle ?? vi.fn();
  const onSearch = options?.onSearch ?? vi.fn();
  return render(
    <SideNav
      sidenavExpanded={sidenavExpanded}
      compactRail={options?.compactRail ?? false}
      setSidenavExpanded={onToggle}
      width={228}
      onResize={vi.fn()}
      onResizeActive={vi.fn()}
      route="home"
      onNavigateRoute={vi.fn()}
      hrefForRoute={(r) => `/${r}`}
      isAdmin={false}
      onLogout={vi.fn()}
      onOpenCommandMenu={onSearch}
    />,
  );
}

it("renders borderless search and collapse buttons in the brand header when expanded", () => {
  const onToggle = vi.fn();
  const onSearch = vi.fn();
  const { container } = renderSideNav(true, { onToggle, onSearch });

  const header = container.querySelector(".sidenav-brand-row")!;
  const footer = container.querySelector(".sidenav-bottom")!;
  const search = header.querySelector('[data-nav="command"]') as HTMLButtonElement;
  const collapse = header.querySelector('[data-nav="collapse"]') as HTMLButtonElement;

  expect(footer.querySelector(".sidenav-bottom-sep")).toBeNull();
  expect(search).toBeTruthy();
  expect(collapse).toBeTruthy();
  expect(container.querySelectorAll('[data-nav="command"]')).toHaveLength(1);
  expect(container.querySelectorAll('[data-nav="collapse"]')).toHaveLength(1);
  expect(footer.querySelector('[data-nav="collapse"]')).toBeNull();
  expect(header.querySelector(".sidenav-search-kbd")).toBeNull();

  fireEvent.click(search);
  expect(onSearch).toHaveBeenCalledTimes(1);

  fireEvent.click(collapse);
  expect(onToggle).toHaveBeenCalledWith(false);
});

it("shows tooltips below the expanded header buttons", () => {
  const { container } = renderSideNav(true);
  const search = container.querySelector('.sidenav-brand-row [data-nav="command"]') as HTMLButtonElement;
  fireEvent.mouseEnter(search);
  const tooltip = screen.getByRole("tooltip");
  expect(tooltip.getAttribute("data-side")).toBe("bottom");
  fireEvent.mouseLeave(search);
});

it("puts expand between the brand and search when collapsed", () => {
  const onToggle = vi.fn();
  const { container } = renderSideNav(false, { onToggle });

  const header = container.querySelector(".sidenav-brand-row")!;
  const footer = container.querySelector(".sidenav-bottom")!;

  expect(header.querySelector('[data-nav="command"]')).toBeNull();
  expect(header.querySelector('[data-nav="collapse"]')).toBeNull();
  expect(container.querySelector('[data-nav="command"]')).toBeTruthy();

  const expand = header.nextElementSibling as HTMLButtonElement;
  expect(expand.dataset.nav).toBe("collapse");
  expect(expand.nextElementSibling?.getAttribute("data-nav")).toBe("command");
  expect(footer.querySelector('[data-nav="collapse"]')).toBeNull();
  fireEvent.click(expand);
  expect(onToggle).toHaveBeenCalledWith(true);
});

it("hides collapse/expand in compact rail mode", () => {
  const { container } = renderSideNav(false, { compactRail: true });
  expect(container.querySelector('[data-nav="command"]')).toBeTruthy();
  expect(container.querySelector('[data-nav="collapse"]')).toBeNull();
});
