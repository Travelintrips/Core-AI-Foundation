import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { InternalUser } from "@/hooks/use-internal-auth";
import { AgentCredentialsPanel } from "@/pages/settings";

const auth = vi.hoisted(() => ({ user: null as InternalUser | null, loading: false }));
vi.mock("@/hooks/use-internal-auth", () => ({ useInternalAuth: () => auth }));
vi.mock("@/components/Gpt02CustodyAttestationPanel", () => ({ Gpt02CustodyAttestationPanel: () => null }));
vi.mock("@/components/HandshakeSopSettings", () => ({ default: () => null }));
vi.mock("@workspace/api-client-react", () => ({ useListSettings: vi.fn() }));

const owner: InternalUser = {
  id: 1, email: "owner@example.test", role: "owner", accountType: "internal", status: "active",
  mustChangePassword: false, lastLoginAt: null, createdAt: "2026-01-01T00:00:00Z",
};
const endpoint = "/api/ai/agent-runtime/credentials";
const first = "Issue Automated Owner Reviewer DEV";
const second = "Issue OpenClaw Model DEV";
const fakeToken = "T".repeat(64); // synthetic fixture only
function json(body: unknown, status = 200) { return new Response(JSON.stringify(body), { status }); }
let rows: Array<{ id: string; name: string; scopes: string[]; isActive: boolean }>;
let requestBodies: unknown[];
let copy: ReturnType<typeof vi.fn>;

describe("Owner-only Agent Credentials DEV panel", () => {
  beforeEach(() => {
    auth.user = { ...owner };
    auth.loading = false;
    vi.stubGlobal("location", new URL("https://dev.cstlogistic.co.id/settings"));
    rows = []; requestBodies = [];
    copy = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url !== endpoint) return json({}, 403);
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        requestBodies.push(body);
        expect(init.credentials).toBe("same-origin");
        expect(init.cache).toBe("no-store");
        expect(init.headers).toEqual({ "Content-Type": "application/json" });
        rows.push({ id: String(rows.length + 1), ...body, isActive: true });
        return json({ id: String(rows.length), name: body.name, token: fakeToken }, 201);
      }
      return json({ credentials: rows });
    }));
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("issues each exact scoped identity and never renders token", async () => {
    const view = render(<AgentCredentialsPanel />);
    await waitFor(() => expect(screen.getByRole("button", { name: first })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: first }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Copy token once" })).toBeEnabled());
    expect(view.container.innerHTML).not.toContain(fakeToken);
    expect(requestBodies).toEqual([{ name: "cst-owner-reviewer", scopes: ["agent:presence", "agent:work"] }]);
    expect(screen.getByRole("button", { name: second })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Copy token once" }));
    await waitFor(() => expect(copy).toHaveBeenCalledExactlyOnceWith(fakeToken));
    await waitFor(() => expect(screen.getByRole("button", { name: second })).toBeEnabled());
    expect(screen.getByRole("button", { name: first })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: second }));
    await waitFor(() => expect(requestBodies).toHaveLength(2));
    expect(requestBodies[1]).toEqual({ name: "cst-openclaw-model", scopes: ["model:chat"] });
    expect(view.container.innerHTML).not.toContain(fakeToken);
  });

  it.each([
    ["admin", { ...owner, role: "admin" as const }, "https://dev.cstlogistic.co.id/settings"],
    ["signed out", null, "https://dev.cstlogistic.co.id/settings"],
    ["non-DEV", owner, "https://aicore.cstlogistic.co.id/settings"],
  ])("does not offer dedicated issuance for %s", async (_label, user, url) => {
    auth.user = user;
    vi.stubGlobal("location", new URL(url));
    render(<AgentCredentialsPanel />);
    await waitFor(() => expect(screen.getByText(/Credentials refreshed at/)).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: first })).toBeNull();
    expect(screen.queryByRole("button", { name: second })).toBeNull();
    expect(requestBodies).toHaveLength(0);
  });

  it("clears an unconsumed token when Owner session changes", async () => {
    const view = render(<AgentCredentialsPanel />);
    await waitFor(() => expect(screen.getByRole("button", { name: first })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: first }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Copy token once" })).toBeEnabled());
    await act(async () => { auth.user = { ...owner, id: 2 }; view.rerender(<AgentCredentialsPanel />); });
    expect(screen.queryByRole("button", { name: "Copy token once" })).toBeNull();
    expect(copy).not.toHaveBeenCalled();
    expect(view.container.innerHTML).not.toContain(fakeToken);
  });
  it("preserves a token and copy notice across same-Owner transient auth loading", async () => {
    const view = render(<AgentCredentialsPanel />);
    await waitFor(() => expect(screen.getByRole("button", { name: first })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: first }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Copy token once" })).toBeEnabled());
    await act(async () => { auth.loading = true; view.rerender(<AgentCredentialsPanel />); });
    expect(screen.queryByRole("button", { name: "Copy token once" })).toBeNull();
    await act(async () => { auth.loading = false; view.rerender(<AgentCredentialsPanel />); });
    await waitFor(() => expect(screen.getByRole("button", { name: "Copy token once" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Copy token once" }));
    await waitFor(() => expect(screen.getByText(/Token copied once/)).toBeInTheDocument());
    await act(async () => { auth.loading = true; view.rerender(<AgentCredentialsPanel />); });
    await act(async () => { auth.loading = false; view.rerender(<AgentCredentialsPanel />); });
    expect(screen.getByText(/Token copied once/)).toBeInTheDocument();
    expect(copy).toHaveBeenCalledExactlyOnceWith(fakeToken);
    expect(view.container.innerHTML).not.toContain(fakeToken);
  });

  it("blocks reissue after an ambiguous POST even if a refresh shows no active row", async () => {
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (url !== endpoint) return json({}, 403);
      if (init?.method === "POST") {
        requestBodies.push(JSON.parse(String(init.body)));
        throw new Error("connection lost after POST");
      }
      return json({ credentials: rows });
    });
    render(<AgentCredentialsPanel />);
    await waitFor(() => expect(screen.getByRole("button", { name: first })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: first }));
    await waitFor(() => expect(screen.getByText(/Issuance of cst-owner-reviewer is unresolved/)).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Refresh credentials" }));
    await waitFor(() => expect(screen.getByText(/Credentials refreshed at/)).toBeInTheDocument());
    expect(screen.getByRole("button", { name: first })).toBeDisabled();
    expect(screen.getByRole("button", { name: second })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: first }));
    expect(requestBodies).toHaveLength(1);
    rows.push({ id: "confirmed", name: "cst-owner-reviewer", scopes: ["agent:presence", "agent:work"], isActive: true });
    fireEvent.click(screen.getByRole("button", { name: "Refresh credentials" }));
    await waitFor(() => expect(screen.getByRole("button", { name: second })).toBeEnabled());
    expect(screen.getByRole("button", { name: first })).toBeDisabled();
    expect(requestBodies).toHaveLength(1);
  });

  it("reconciles a committed POST after the Owner changes while response is pending", async () => {
    let resolvePost: ((response: Response) => void) | undefined;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (url !== endpoint) return json({}, 403);
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        requestBodies.push(body);
        rows.push({ id: "committed", ...body, isActive: true });
        return new Promise<Response>(resolve => { resolvePost = resolve; });
      }
      return json({ credentials: rows });
    });
    const view = render(<AgentCredentialsPanel />);
    await waitFor(() => expect(screen.getByRole("button", { name: first })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: first }));
    await waitFor(() => expect(resolvePost).toBeDefined());
    await act(async () => { auth.user = { ...owner, id: 2 }; view.rerender(<AgentCredentialsPanel />); });
    await act(async () => { resolvePost!(json({ id: "committed", name: "cst-owner-reviewer", token: fakeToken }, 201)); });
    await waitFor(() => expect(screen.getByText(/Dedicated credential issuance not confirmed/)).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Copy token once" })).toBeNull();
    expect(screen.getByRole("button", { name: first })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Refresh credentials" }));
    await waitFor(() => expect(screen.getByRole("button", { name: second })).toBeEnabled());
    expect(screen.getByRole("button", { name: first })).toBeDisabled();
    expect(requestBodies).toHaveLength(1);
    expect(view.container.innerHTML).not.toContain(fakeToken);
  });

});
