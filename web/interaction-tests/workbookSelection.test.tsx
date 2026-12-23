import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { WorkbookTablePreview } from "../src/components/preview/TablePreview";

it("identifies the visible sheet when an updated workbook has fewer sheets", () => {
  const sheets = ["A", "B", "C"].map(name => ({
    name, headers: [name], rows: [], totalRows: 0, truncated: false,
  }));
  const { rerender } = render(<WorkbookTablePreview workbook={{ sheets }} />);
  fireEvent.click(screen.getByRole("button", { name: "C" }));
  rerender(<WorkbookTablePreview workbook={{ sheets: sheets.slice(0, 2) }} />);
  expect(screen.getByRole("button", { name: "B", pressed: true })).toBeTruthy();
  expect(screen.getByRole("columnheader", { name: "B" })).toBeTruthy();
});
