import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { vi } from "vitest";
import { createContext, useContext, useState, type ReactNode } from "react";
import { TaskHoldupLine } from "../src/components/task-board/TaskHoldupLine";
import type { RelayTaskListItem } from "../src/types";

// Floating UI geometry is exercised in the browser; keep this test on the
// application's disclosure and event behavior, as the inline-field tests do.
vi.mock("@/components/ui/popover", () => {
  const Context = createContext({ open: false, toggle: () => {} });
  return {
    Popover: ({ children }: { children: ReactNode }) => {
      const [open, setOpen] = useState(false);
      return <Context.Provider value={{ open, toggle: () => setOpen(!open) }}>{children}</Context.Provider>;
    },
    PopoverTrigger: ({ children, onClick, ...props }: any) => {
      const { toggle } = useContext(Context);
      return <button {...props} onClick={(event) => { onClick?.(event); toggle(); }}>{children}</button>;
    },
    PopoverContent: ({ children }: { children: ReactNode }) => useContext(Context).open ? <div role="dialog">{children}</div> : null,
    PopoverTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
    PopoverDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
  };
});

it("opens the full blocker explanation without opening the task", async () => {
  const reason = "Production access is required before the migration can continue.";
  render(<TaskHoldupLine task={{ status: "blocked", blockerReason: reason } as RelayTaskListItem} />);
  fireEvent.click(screen.getByRole("button", { name: `backlog.statuses.blocked: ${reason}` }));
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toContain(reason);
});

it("renders distinct compact icons for blocked, waiting, capacity, and prerequisites", () => {
  const queryClient = new QueryClient();
  const cases: Array<{ kind: string; task: Partial<RelayTaskListItem> }> = [
    { kind: "blocked", task: { status: "blocked", blockerReason: "Failed check" } },
    { kind: "waiting", task: { status: "waiting_for_human", awaiting: { text: "Need approval" } as RelayTaskListItem["awaiting"] } },
    { kind: "capacity", task: { status: "queued", dispatchOutcome: { state: "queued", code: "capacity_exhausted" } as RelayTaskListItem["dispatchOutcome"] } },
    { kind: "prerequisites", task: { status: "assigned", waitingOn: ["task-1"] } },
  ];

  const { container } = render(
    <QueryClientProvider client={queryClient}>
      <div>
        {cases.map(({ kind, task }) => (
          <TaskHoldupLine key={kind} compact task={task as RelayTaskListItem} />
        ))}
      </div>
    </QueryClientProvider>,
  );

  const signatures = new Set<string>();
  for (const { kind } of cases) {
    const trigger = container.querySelector(`.task-holdup--compact[data-kind="${kind}"]`);
    expect(trigger, `missing trigger for ${kind}`).toBeTruthy();
    const svg = trigger!.querySelector("svg");
    expect(svg, `missing icon for ${kind}`).toBeTruthy();
    signatures.add(svg!.innerHTML);
  }
  expect(signatures.size).toBe(4);
});

it("uses the dependency icon rather than the assigned status ring for prerequisite holdups", () => {
  const queryClient = new QueryClient();
  const { container } = render(
    <QueryClientProvider client={queryClient}>
      <TaskHoldupLine labeled task={{ status: "assigned", waitingOn: ["task-1"] } as RelayTaskListItem} />
    </QueryClientProvider>,
  );
  const trigger = container.querySelector('.task-holdup[data-kind="prerequisites"]')!;
  expect(trigger.querySelector(".task-status-icon")).toBeNull();
  expect(trigger.querySelector("svg")).toBeTruthy();
});
