import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { createRef, type ComponentProps } from "react";
import { Composer, type ComposerHandle } from "../src/components/composer/Composer";
import { uploadThreadImage } from "../src/api-client/sessions";
import type { DaemonNodeMonitorRecord } from "../src/types";
import { TooltipProvider } from "../src/components/ui/tooltip";

vi.mock("../src/api-client/sessions", () => ({ uploadThreadImage: vi.fn() }));

function stubPreviewUrl(revoke = vi.fn()) {
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = () => "blob:preview";
    static revokeObjectURL = revoke;
  });
}

const node = (outdated?: boolean) => ({ id: "computer", name: "Computer", agents: {}, capabilities: ["image-attachments"], clientOutdated: outdated }) as DaemonNodeMonitorRecord;
function composer(overrides: Partial<ComponentProps<typeof Composer>> = {}) {
  return (<TooltipProvider delay={0}><Composer
    logicalAgents={[]} activeLogicalAgentId={null} onLogicalAgentPicked={vi.fn()}
    activeAgentDisplayName="Codex" selectedUser="user" initializingThread={false}
    runtimeNodes={[]} runtimeNodeId="computer" selectedRuntimeNode={node(false)} activeRuntimeNode={node(false)}
    onRuntimeNodeChange={vi.fn()} running={false} onSend={vi.fn()} onCancelRun={vi.fn()}
    {...overrides}
  /></TooltipProvider>);
}

function setup(overrides: Partial<ComponentProps<typeof Composer>> = {}) {
  return render(composer(overrides));
}

function openAddMenu() {
  fireEvent.click(screen.getByRole("button", { name: "composer.add_menu.trigger" }));
}

it("disables upload for the Thread's outdated Computer and explains how to enable it", () => {
  const { container } = setup({ activeRuntimeNode: node(true) });
  openAddMenu();
  expect((screen.getByRole("button", { name: "composer.attach_image" }) as HTMLButtonElement).disabled).toBe(true);
  expect((container.querySelector('input[type="file"]') as HTMLInputElement).disabled).toBe(true);
  const trigger = screen.getByRole("group", { name: "composer.attach_image" });
  expect(trigger.tabIndex).toBe(0);
  expect(document.getElementById(trigger.getAttribute("aria-describedby")!)?.textContent).toBe("composer.upload_client_outdated");
});

it("blocks screenshot paste and file-change events while leaving text messages enabled", () => {
  vi.mocked(uploadThreadImage).mockClear();
  const { container } = setup({ activeRuntimeNode: node(true) });
  const image = new File(["png"], "screenshot.png", { type: "image/png" });
  fireEvent.paste(screen.getByRole("textbox"), { clipboardData: { files: [image] } });
  fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [image] } });
  expect(uploadThreadImage).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Text still works" } });
  expect((screen.getByRole("button", { name: "composer.send" }) as HTMLButtonElement).disabled).toBe(false);
});

it("uses the selected Computer while composing a new Thread", () => {
  setup({ initializingThread: true, selectedRuntimeNode: node(true), activeRuntimeNode: node(false) });
  openAddMenu();
  expect((screen.getByRole("button", { name: "composer.attach_image" }) as HTMLButtonElement).disabled).toBe(true);
});

it("keeps upload enabled for a current client or an older backend without the outdated flag", () => {
  setup({ activeRuntimeNode: node() });
  openAddMenu();
  expect((screen.getByRole("button", { name: "composer.attach_image" }) as HTMLButtonElement).disabled).toBe(false);
});

it("keeps upload enabled when a compatible Computer has a newer client available", () => {
  setup({ activeRuntimeNode: { ...node(false), clientUpdateAvailable: true } });
  openAddMenu();
  expect(screen.getByRole("button", { name: "composer.attach_image" })).toHaveProperty("disabled", false);
});

it("blocks an image draft after switching to an outdated Computer and enables it after updating", async () => {
  stubPreviewUrl();
  vi.mocked(uploadThreadImage).mockResolvedValue({ id: "image-1", mediaType: "image/png", bytes: 3, sha256: "a".repeat(64) });
  const props = { initializingThread: true, selectedRuntimeNode: node(false), activeRuntimeNode: node(true) };
  const { container, rerender } = setup(props);
  openAddMenu();
  expect((screen.getByRole("button", { name: "composer.attach_image" }) as HTMLButtonElement).disabled).toBe(false);
  fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [new File(["png"], "image.png", { type: "image/png" })] } });
  await waitFor(() => expect(container.querySelector(".composer-images img")).toBeTruthy());
  rerender(composer({ ...props, selectedRuntimeNode: node(true) }));
  expect((screen.getByRole("button", { name: "composer.attach_image" }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole("button", { name: "composer.send" }) as HTMLButtonElement).disabled).toBe(true);
  rerender(composer(props));
  expect((screen.getByRole("button", { name: "composer.send" }) as HTMLButtonElement).disabled).toBe(false);
});

it("removes an attached image and releases its preview URL", async () => {
  const revoke = vi.fn();
  stubPreviewUrl(revoke);
  vi.mocked(uploadThreadImage).mockResolvedValue({ id: "image-1", mediaType: "image/png", bytes: 3, sha256: "a".repeat(64) });
  const { container } = setup();
  openAddMenu();
  fireEvent.click(screen.getByRole("button", { name: "composer.attach_image" }));
  fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [new File(["png"], "image.png", { type: "image/png" })] } });
  const remove = await screen.findByRole("button", { name: "composer.remove_image" });
  fireEvent.click(remove);
  expect(container.querySelector(".composer-images img")).toBeNull();
  expect(revoke).toHaveBeenCalledWith("blob:preview");
});

it("releases only the confirmed attachments and keeps the next draft's image", async () => {
  const revoke = vi.fn();
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = vi.fn().mockReturnValueOnce("blob:sent").mockReturnValueOnce("blob:next");
    static revokeObjectURL = revoke;
  });
  const ref = createRef<ComposerHandle>();
  const image = { mediaType: "image/png" as const, bytes: 3, sha256: "a".repeat(64) };
  vi.mocked(uploadThreadImage).mockResolvedValueOnce({ ...image, id: "sent" }).mockResolvedValueOnce({ ...image, id: "next" });
  const { container } = setup({ ref, sessionId: "thread" });
  const files = ["sent", "next"].map(name => new File(["png"], name + ".png", { type: "image/png" }));
  fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files } });
  await waitFor(() => expect(container.querySelectorAll(".composer-images img")).toHaveLength(2));
  act(() => ref.current!.removeAttachments(["sent"]));
  expect(container.querySelectorAll(".composer-images img")).toHaveLength(1);
  expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:sent");
});

it.each([true, false])("retains text and images across Workflow controls with storage available=%s", async (storageAvailable) => {
  if (!storageAvailable) {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("full"); });
  }
  const revoke = vi.fn();
  stubPreviewUrl(revoke);
  const draftKey = "workflow-draft";
  const { container, rerender, unmount } = setup({ draftKey });
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Review the screenshot" } });
  fireEvent.change(container.querySelector('input[type="file"]')!, {
    target: { files: [new File(["png"], "image.png", { type: "image/png" })] },
  });
  await waitFor(() => expect(container.querySelector(".composer-images img")).toBeTruthy());
  rerender(composer({ draftKey, workflowControls: { prompt: <span>Waiting for review</span> } }));
  expect(screen.getByRole("textbox")).toHaveProperty("value", "Review the screenshot");
  expect(container.querySelector(".composer-images img")).toBeTruthy();
  expect(screen.getByText("Waiting for review")).toBeTruthy();
  expect(revoke).not.toHaveBeenCalled();
  rerender(composer({ draftKey }));
  expect(screen.getByRole("textbox")).toHaveProperty("value", "Review the screenshot");
  expect(container.querySelector(".composer-images img")).toBeTruthy();
  rerender(composer({ draftKey: "different-thread" }));
  expect(screen.getByRole("textbox")).toHaveProperty("value", "");
  expect(container.querySelector(".composer-images img")).toBeNull();
  unmount();
  expect(revoke).toHaveBeenCalledWith("blob:preview");
});

it.each([true, false])("queues text throughout an open Workflow with running=%s", async running => {
  const onSend = vi.fn();
  const onSendNow = vi.fn();
  const onQueue = vi.fn().mockResolvedValue(true);
  const { container, rerender } = setup({
    running, workflowControls: { prompt: <span>Review</span> }, activeLogicalAgentId: "lead",
    mentionCandidates: [{ id: "lead", displayName: "Lead", eligible: true }],
    onSend, onSendNow, onQueue,
  });
  const draft = screen.getByRole("textbox");
  fireEvent.change(draft, { target: { value: "Check the report" } });
  expect(container.querySelector(".send-button, .composer-send-now")).toBeNull();
  fireEvent.keyDown(draft, { key: "Enter" });
  await waitFor(() => expect(draft).toHaveProperty("value", ""));
  expect(onQueue).toHaveBeenCalledExactlyOnceWith("Check the report", { addressAgentIds: ["lead"] });
  expect(onSendNow).not.toHaveBeenCalled();
  expect(onSend).not.toHaveBeenCalled();
  rerender(composer({ onSend }));
  fireEvent.change(draft, { target: { value: "Later" } });
  fireEvent.keyDown(draft, { key: "Enter" });
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
});

it("keeps permissions in the footer as a Workflow prompt appears", () => {
  const props = {
    running: true, showWorkingLine: true, discussionProgress: <span>Discussion</span>,
    permissionMode: "yolo" as const, onPermissionModeChange: vi.fn(),
  };
  const { container, rerender } = setup({ ...props, workflowControls: {} });
  const mode = screen.getByRole("combobox", { name: "composer.permission_mode" });
  expect(mode.closest(".composer-targets")).toBeTruthy();
  expect(container.querySelector(".workflow-controls, .composer-working-line")).toBeNull();
  expect(screen.queryByText("Discussion")).toBeNull();
  rerender(composer({ ...props, permissionModePending: true, workflowControls: { prompt: <span>Review</span> } }));
  expect(container.querySelector(".workflow-controls")?.textContent).toBe("Review");
  expect(mode.closest(".composer-targets")).toBeTruthy();
  expect(mode.getAttribute("aria-busy")).toBe("true");
  expect(mode).toHaveProperty("disabled", true);
});
