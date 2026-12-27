import { File as NodeFile } from "node:buffer";
import { useState, type FormEvent } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TaskAttachment } from "relay-core";
import { taskAttachmentUrl, uploadTaskAttachment } from "../src/api-client/tasks";
import { TaskDrawer } from "../src/components/task-board/TaskDrawer";
import { TaskRecordDefinition } from "../src/components/task-record/TaskRecordDefinition";
import { useBacklogTaskForm } from "../src/hooks/useBacklogTaskForm";
import { emptyBacklogForm, emptyRoutineForm, type TaskBoardFormState } from "../src/lib/taskBoardForm";
import type { CurrentUser, ProjectRecord, RelayTaskListItem } from "../src/types";

const createTaskMock = vi.fn();
const updateTaskMock = vi.fn();

vi.mock("../src/api", async (original) => ({
  ...(await original<typeof import("../src/api")>()),
  getMe: vi.fn(async () => ({ authenticated: true })),
  previewSchedule: vi.fn(async () => ({ summary: "", next: [] })),
  createTask: (...args: unknown[]) => createTaskMock(...args),
  updateTask: (...args: unknown[]) => updateTaskMock(...args),
}));
vi.mock("@/components/ui/Drawer", () => ({
  Drawer: ({ children, footer }: { children: React.ReactNode; footer?: React.ReactNode }) => (
    <>
      {children}
      {footer}
    </>
  ),
}));
vi.mock("@/components/ui/DialogProvider", () => ({
  useDialogs: () => ({ announce: vi.fn(), confirm: vi.fn(async () => true) }),
}));
vi.mock("../src/components/assignment/AssignmentField", () => ({
  AssignmentField: () => <div data-testid="assignment-options" />,
}));
vi.mock("../src/components/connections/ConnectionGrantField", () => ({
  ConnectionGrantField: () => null,
}));

const user = { userId: "u-1", username: "owner" } as CurrentUser;
const projects = [
  { id: "proj-1", name: "Launch", enabled: true, members: [] },
] as unknown as ProjectRecord[];

function makeFile(name: string, type: string, content: string | Uint8Array = "hello"): File {
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
  const file = new NodeFile([bytes], name, { type }) as unknown as File;
  if (typeof file.arrayBuffer !== "function") {
    Object.defineProperty(file, "arrayBuffer", {
      value: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    });
  }
  return file;
}

function DrawerHarness({
  initial,
  projectChoice,
  onSave,
}: {
  initial: TaskBoardFormState;
  projectChoice?: "required" | "optional" | "locked";
  onSave: (form: TaskBoardFormState) => void;
}) {
  const [client] = useState(() => new QueryClient());
  const [form, setForm] = useState<TaskBoardFormState>(initial);
  return (
    <QueryClientProvider client={client}>
      <TaskDrawer
        open
        form={form}
        projectChoice={projectChoice}
        onChange={setForm}
        onSubmit={() => onSave(form)}
        onClose={vi.fn()}
        saving={false}
        title="Task"
        subtitle="Task"
        projects={projects}
        logicalAgents={[]}
        teams={[]}
      />
    </QueryClientProvider>
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  createTaskMock.mockReset();
  updateTaskMock.mockReset();
});

describe("uploadTaskAttachment", () => {
  it("uploads raw bytes via arrayBuffer with encoded filename and fallback Content-Type", async () => {
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
    const file = makeFile("quarterly report #1.pdf", "", bytes);
    const buffer = await file.arrayBuffer();
    vi.spyOn(file, "arrayBuffer").mockResolvedValue(buffer);
    const expected: TaskAttachment = {
      id: "11111111-1111-4111-8111-111111111111",
      filename: "quarterly report #1.pdf",
      mediaType: "application/pdf",
      bytes: bytes.length,
      sha256: "a".repeat(64),
    };
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      expect(init.body).toBe(buffer);
      return new Response(JSON.stringify(expected), { status: 201 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const controller = new AbortController();
    await expect(uploadTaskAttachment(file, controller.signal)).resolves.toEqual(expected);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/task-attachments?filename=quarterly%20report%20%231.pdf"),
      expect.objectContaining({
        method: "POST",
        credentials: "include",
        signal: controller.signal,
        headers: { "Content-Type": "application/octet-stream" },
      }),
    );
  });

  it("aborts before fetch if cancelled while reading bytes", async () => {
    const file = makeFile("spec.txt", "text/plain", "hello");
    const controller = new AbortController();
    vi.spyOn(file, "arrayBuffer").mockImplementation(async () => {
      controller.abort();
      return new ArrayBuffer(5);
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(uploadTaskAttachment(file, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("preserves server error details", async () => {
    const file = makeFile("notes.md", "text/markdown", "# notes");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ detail: "Attachment contents do not match its file format." }), { status: 400 })),
    );
    await expect(uploadTaskAttachment(file)).rejects.toThrow("Attachment contents do not match its file format.");
  });
});

describe("TaskDrawer attachments", () => {
  it.each([
    { label: "Project Task", projectId: "proj-1", projectChoice: "locked" as const },
    { label: "Standalone Task", projectId: undefined, projectChoice: "optional" as const },
  ])("stages mixed image and document uploads, handles pending/failure/retry/remove for $label", async ({ projectId, projectChoice }) => {
    let resolvePng!: (value: Response) => void;
    let csvAttempts = 0;
    const pngAtt: TaskAttachment = {
      id: "11111111-1111-4111-8111-111111111111",
      filename: "diagram.png",
      mediaType: "image/png",
      bytes: 1200,
      sha256: "b".repeat(64),
    };
    const csvAtt: TaskAttachment = {
      id: "22222222-2222-4222-8222-222222222222",
      filename: "metrics.csv",
      mediaType: "text/csv",
      bytes: 420,
      sha256: "c".repeat(64),
    };

    const fetchMock = vi.fn((url: string) => {
      if (url.includes("diagram.png")) {
        return new Promise<Response>((resolve) => {
          resolvePng = resolve;
        });
      }
      if (url.includes("metrics.csv")) {
        csvAttempts += 1;
        if (csvAttempts === 1) {
          return Promise.resolve(new Response(JSON.stringify({ detail: "Temporary storage error" }), { status: 503 }));
        }
        return Promise.resolve(new Response(JSON.stringify(csvAtt), { status: 201 }));
      }
      return Promise.resolve(new Response(JSON.stringify({ workflows: [] }), { status: 200 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const onSave = vi.fn();
    const { container } = render(
      <DrawerHarness
        initial={{ ...emptyBacklogForm(user), title: "Audit inputs", projectId }}
        projectChoice={projectChoice}
        onSave={onSave}
      />,
    );

    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]');
    expect(fileInput).not.toBeNull();

    const pngFile = makeFile("diagram.png", "image/png", "pngdata");
    const csvFile = makeFile("metrics.csv", "text/csv", "a,b\n1,2");
    fireEvent.change(fileInput!, { target: { files: [pngFile, csvFile] } });

    // Both drafts are pending, but only one request may be in flight.
    await waitFor(() => expect(resolvePng).toBeDefined());
    expect(screen.getAllByText(/backlog\.attachment_uploading/)).toHaveLength(2);
    expect(csvAttempts).toBe(0);
    expect((screen.getByRole("button", { name: "backlog.create_task" }) as HTMLButtonElement).disabled).toBe(true);

    // Finishing the PNG starts the CSV, which fails on the first attempt.
    resolvePng(new Response(JSON.stringify(pngAtt), { status: 201 }));
    expect(await screen.findByText("Temporary storage error")).toBeTruthy();
    expect(csvAttempts).toBe(1);
    await waitFor(() => {
      expect(screen.queryByText(/backlog\.attachment_uploading/)).toBeNull();
    });

    // Retry CSV -> succeeds.
    fireEvent.click(screen.getByRole("button", { name: "backlog.attachment_retry_named" }));
    await waitFor(() => {
      expect(screen.queryByText("Temporary storage error")).toBeNull();
    });
    expect(screen.getByText("diagram.png")).toBeTruthy();
    expect(screen.getByText("metrics.csv")).toBeTruthy();

    // Remove diagram.png, keep metrics.csv.
    const removeButtons = screen.getAllByRole("button", { name: "backlog.attachment_remove_named" });
    expect(removeButtons).toHaveLength(2);
    fireEvent.click(removeButtons[0]);
    expect(screen.queryByText("diagram.png")).toBeNull();
    expect(screen.getByText("metrics.csv")).toBeTruthy();

    // Submit persists the remaining attachment list.
    fireEvent.click(screen.getByRole("button", { name: "backlog.create_task" }));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      title: "Audit inputs",
      attachments: [csvAtt],
    }));
  });

  it("does not render attachments on Automation templates or Automation-generated tasks", () => {
    const { container: routineContainer } = render(
      <DrawerHarness initial={{ ...emptyRoutineForm(user), title: "Nightly check" }} onSave={vi.fn()} />,
    );
    expect(routineContainer.querySelector('input[type="file"]')).toBeNull();

    const { container: runContainer } = render(
      <DrawerHarness
        initial={{ ...emptyBacklogForm(user), id: "occ-1", sourceRoutineId: "routine-1", title: "Nightly run" }}
        projectChoice="locked"
        onSave={vi.fn()}
      />,
    );
    expect(runContainer.querySelector('input[type="file"]')).toBeNull();
  });
});

describe("useBacklogTaskForm attachment payload semantics", () => {
  const existingAtt: TaskAttachment = {
    id: "33333333-3333-4333-8333-333333333333",
    filename: "brief.pdf",
    mediaType: "application/pdf",
    bytes: 2048,
    sha256: "d".repeat(64),
  };

  function wrapper({ children }: { children: React.ReactNode }) {
    const [client] = useState(() => new QueryClient());
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  }

  it("omits attachmentIds when editing other fields and sends [] when all attachments are removed", async () => {
    updateTaskMock.mockResolvedValue({
      id: "task-1",
      title: "Updated title",
      description: "",
      status: "backlog",
      priority: "normal",
      linkedSessionIds: [],
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:01:00Z",
      attachments: [existingAtt],
    });

    const { result } = renderHook(() => useBacklogTaskForm({ currentUser: user, allowIntake: true }), { wrapper });
    const existingTask = {
      id: "task-1",
      title: "Initial title",
      description: "",
      status: "backlog",
      priority: "normal",
      projectId: "proj-1",
      attachments: [existingAtt],
    } as unknown as RelayTaskListItem;

    act(() => result.current.editTask(existingTask));
    act(() => result.current.setForm((prev) => (prev ? { ...prev, title: "Updated title" } : prev)));
    await act(async () => {
      await result.current.submit({ preventDefault: vi.fn() } as unknown as FormEvent<HTMLFormElement>);
    });

    expect(updateTaskMock).toHaveBeenCalledTimes(1);
    const firstPayload = updateTaskMock.mock.calls[0][1];
    expect(firstPayload).not.toHaveProperty("attachmentIds");

    // Now remove all attachments -> PATCH must send attachmentIds: []
    act(() => result.current.editTask(existingTask));
    act(() => result.current.setForm((prev) => (prev ? { ...prev, attachments: [] } : prev)));
    await act(async () => {
      await result.current.submit({ preventDefault: vi.fn() } as unknown as FormEvent<HTMLFormElement>);
    });

    expect(updateTaskMock).toHaveBeenCalledTimes(2);
    expect(updateTaskMock.mock.calls[1][1]).toMatchObject({ attachmentIds: [] });
  });

  it("handles legacy tasks omitting attachments without sending attachmentIds", async () => {
    updateTaskMock.mockResolvedValue({
      id: "legacy-1",
      title: "Legacy edited",
      description: "",
      status: "backlog",
      priority: "normal",
      linkedSessionIds: [],
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:01:00Z",
    });

    const { result } = renderHook(() => useBacklogTaskForm({ currentUser: user, allowIntake: true }), { wrapper });
    const legacyTask = {
      id: "legacy-1",
      title: "Legacy",
      description: "",
      status: "backlog",
      priority: "normal",
    } as unknown as RelayTaskListItem;

    act(() => result.current.editTask(legacyTask));
    act(() => result.current.setForm((prev) => (prev ? { ...prev, title: "Legacy edited" } : prev)));
    await act(async () => {
      await result.current.submit({ preventDefault: vi.fn() } as unknown as FormEvent<HTMLFormElement>);
    });

    expect(updateTaskMock).toHaveBeenCalledTimes(1);
    expect(updateTaskMock.mock.calls[0][1]).not.toHaveProperty("attachmentIds");
  });
});

describe("TaskRecordDefinition attachments", () => {
  it("renders image preview + ?download=1 link and document download link", () => {
    const image: TaskAttachment = {
      id: "img-1",
      filename: "mockup.png",
      mediaType: "image/png",
      bytes: 5120,
      sha256: "e".repeat(64),
    };
    const doc: TaskAttachment = {
      id: "doc-1",
      filename: "specification.pdf",
      mediaType: "application/pdf",
      bytes: 102400,
      sha256: "f".repeat(64),
    };
    const task = {
      id: "task-9",
      title: "Build UI",
      description: "Check attached mockup and spec.",
      status: "backlog",
      priority: "normal",
      tags: [],
      attachments: [image, doc],
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
    } as unknown as RelayTaskListItem;

    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <TaskRecordDefinition task={task} variant="task" />
      </QueryClientProvider>,
    );

    const imgEl = screen.getByRole("img", { name: "mockup.png" }) as HTMLImageElement;
    expect(imgEl.getAttribute("src")).toBe(taskAttachmentUrl({ taskId: "task-9", attachmentId: "img-1" }));

    const previewLink = screen.getByRole("link", { name: "backlog.attachment_preview_named" }) as HTMLAnchorElement;
    expect(previewLink.getAttribute("href")).toBe(taskAttachmentUrl({ taskId: "task-9", attachmentId: "img-1" }));

    const downloadLinks = screen.getAllByRole("link", { name: "backlog.attachment_download_named" }) as HTMLAnchorElement[];
    expect(downloadLinks).toHaveLength(2);
    expect(downloadLinks[0].getAttribute("href")).toBe(taskAttachmentUrl({ taskId: "task-9", attachmentId: "img-1", download: true }));
    expect(downloadLinks[1].getAttribute("href")).toBe(taskAttachmentUrl({ taskId: "task-9", attachmentId: "doc-1" }));
  });

  it("hides attachments section when legacy record omits attachments", () => {
    const task = {
      id: "task-legacy",
      title: "Old task",
      description: "No files",
      status: "backlog",
      priority: "normal",
      tags: [],
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
    } as unknown as RelayTaskListItem;

    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <TaskRecordDefinition task={task} variant="task" />
      </QueryClientProvider>,
    );

    expect(screen.queryByRole("region", { name: "backlog.attachments" })).toBeNull();
  });
});
