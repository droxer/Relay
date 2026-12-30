import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { MobileTopbarSlotContext, PHONE_QUERY } from "../src/components/MobileTopbarSlot";
import { TaskRecordPage } from "../src/components/task-record/TaskRecordPage";
import type { CurrentUser, RelayTaskListItem } from "../src/types";

vi.mock("../src/hooks/useInlineTaskEdits", () => ({ useInlineTaskEdits: () => null }));
vi.mock("../src/components/workspace/RecordLayout", () => ({ RecordLayout: () => null }));

it("a phone record names the run and returns to its Automation, while a drawer leaves the bar alone", () => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === PHONE_QUERY, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }));
  const client = new QueryClient({ defaultOptions: { queries: { enabled: false } } });
  const lead = document.createElement("div");
  const title = document.createElement("div");
  const onOpenRun = vi.fn();
  const task = {
    id: "run", title: "Run", createdAt: "2026-09-01", updatedAt: "2026-09-01",
    status: "done", priority: "normal", linkedSessionIds: [], isRoutine: false,
  } as RelayTaskListItem;
  const record = (presentation: "page" | "drawer") => (
    <QueryClientProvider client={client}>
      <MobileTopbarSlotContext.Provider value={{ lead, title, actions: null }}>
        <TaskRecordPage
          task={task} parentRoutine={{ id: "weekly", title: "Weekly report" }}
          presentation={presentation} runningRoutineIds={new Set()} busyAction={null}
          currentUser={{ userId: "u" } as CurrentUser} onOpenRun={onOpenRun}
          onOpenThread={vi.fn()} onRun={vi.fn()} onResume={vi.fn()} onCancel={vi.fn()}
          onDone={vi.fn()} onEdit={vi.fn()} onDelete={vi.fn()}
        />
      </MobileTopbarSlotContext.Provider>
    </QueryClientProvider>
  );
  const view = render(record("page"));
  expect(within(title).getByRole("heading", { level: 1 }).textContent).toBe("record.run_of");
  fireEvent.click(within(lead).getByRole("button", { name: "Weekly report" }));
  expect(onOpenRun).toHaveBeenCalledWith("weekly");
  view.rerender(record("drawer"));
  expect(lead.childElementCount).toBe(0);
  expect(title.childElementCount).toBe(0);
  client.clear();
});
