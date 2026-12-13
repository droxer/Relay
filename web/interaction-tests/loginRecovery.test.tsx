import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { readApiResponse } from "../src/api-client/client";
import { LoginScreen } from "../src/components/LoginScreen";

const login = vi.hoisted(() => vi.fn());
vi.mock("../src/api", async original => ({ ...await original<typeof import("../src/api")>(), login }));
vi.mock("../src/hooks/useAuthStatus", () => ({ usePasswordResetEnabled: () => false, useWaitlistEnabled: () => false }));

async function submit(status: number, retry?: string) {
  login.mockImplementationOnce(() => readApiResponse(new Response("{}", {
    status, headers: retry ? { "Retry-After": retry } : {},
  }), "/auth/login"));
  render(<LoginScreen onAuthenticated={vi.fn()} />);
  await act(async () => { fireEvent.submit(screen.getByRole("form")); });
}

it("waits for the server's retry window without marking credentials invalid", async () => {
  vi.useFakeTimers();
  await submit(429, "2");
  expect(screen.getByRole("alert").textContent).toBe("login.limited");
  expect(screen.getByRole("textbox").hasAttribute("aria-invalid")).toBe(false);
  expect(screen.getByRole("button", { name: "login.retry_seconds" }).hasAttribute("disabled")).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("button", { name: "login.sign_in" }).hasAttribute("disabled")).toBe(false);
});

it.each([[401, "invalid"], [429, "limited"], [503, "unavailable"]] as const)(
  "gives a specific recovery message for %i", async (status, key) => {
    await submit(status);
    expect(screen.getByRole("alert").textContent).toBe("login." + key);
    expect(screen.getByRole("textbox").hasAttribute("aria-invalid")).toBe(status === 401);
  },
);

it("lets a different account sign in while the previous account is limited", async () => {
  await submit(429, "60");
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "another-account" } });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("button", { name: "login.sign_in" }).hasAttribute("disabled")).toBe(false);
});
