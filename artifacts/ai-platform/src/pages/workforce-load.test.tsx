// @vitest-environment happy-dom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import Workforce from "./workforce";

// Isolate the page from application-shell health/auth effects on baseline too.
vi.mock("@/components/layout", () => ({ Layout: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));
const { toast } = vi.hoisted(() => ({ toast: vi.fn() }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

function mockFetch(response: () => Promise<unknown>) {
  // The existing node test project uses classic JSX rather than the React plugin.
  vi.stubGlobal("React", React);
  const fetchMock = vi.fn(response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const ok = () => Promise.resolve({ ok: true, json: async () => [] });

describe("workforce load failures", () => {
  it.each([
    ["HTTP error", () => Promise.resolve({ ok: false, json: async () => ({ error: "Unauthorized" }) })],
    ["invalid shape", () => Promise.resolve({ ok: true, json: async () => ({ error: "error" }) })],
    ["invalid JSON", () => Promise.resolve({ ok: true, json: async () => { throw new Error("invalid JSON"); } })],
    ["network failure", () => Promise.reject(new Error("offline"))],
  ])("shows unavailable counts instead of empty workforce on %s", async (_name, response) => {
    const fetchMock = mockFetch(response);
    render(<Workforce />);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getAllByText("—")).toHaveLength(4);
    expect(screen.queryByText("No employees found")).toBeNull();
    expect(screen.queryByText("Seed Workforce")).toBeNull();
    expect(fetchMock.mock.calls).toHaveLength(2);
  });

  it("keeps seed hidden and counts unavailable while loading", () => {
    mockFetch(() => new Promise(() => {}));
    render(<Workforce />);
    expect(screen.getAllByText("—")).toHaveLength(4);
    expect(screen.queryByText("Seed Workforce")).toBeNull();
  });

  it("retries read-only requests and distinguishes successful empty data", async () => {
    const fetchMock = mockFetch(() => Promise.reject(new Error("offline")));
    render(<Workforce />);
    await screen.findByRole("alert");
    fetchMock.mockImplementation(ok);
    fireEvent.click(screen.getByText("Retry"));
    await screen.findByText("No employees found");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getAllByText("0")).toHaveLength(4);
    expect(screen.getAllByText("Seed Workforce")).toHaveLength(2);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    expect(fetchMock.mock.calls.every((call) => !((call as unknown[])[1] as RequestInit)?.method)).toBe(true);
  });
});
