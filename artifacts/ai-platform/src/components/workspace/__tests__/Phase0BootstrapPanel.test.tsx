import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Phase0BootstrapPanel, type Phase0Client } from "../Phase0BootstrapPanel";

const action = "REQUEST_DEV_ONLY_NOLOGIN_SCHEMA_BOOTSTRAP";
const scope = {
  scope: "DEV_ONLY_NOLOGIN_SCHEMA", purpose: "CST_DEV_POLICY_B_BOOTSTRAP_SCHEMA_NOLOGIN_ONLY_V1",
  ownerAuthenticated: true, policyBOwnerApprovalRecorded: false, policyBOtpRecorded: false,
  canApplySchema: false, canEnableLogin: false, releaseAuthorized: false,
  workerDispatchAuthorized: false, prodAuthorized: false,
};
const challenge = { nonce: "a".repeat(48), csrf: "b".repeat(64), contextSha256: "c".repeat(64) };
const issued = () => ({
  ...scope, ...challenge, code: "PHASE0_CHALLENGE_ISSUED", bootstrapIntentRecorded: false,
  expiresAt: new Date(Date.now() + 120_000).toISOString(),
});
const receipt = {
  ...scope, code: "PHASE0_AUTHENTICATED_INTENT_RECORDED", bootstrapIntentRecorded: true,
  receiptId: "11111111-1111-4111-8111-111111111111", payloadSha256: "d".repeat(64),
};
function fixture() {
  return {
    issue: vi.fn<Phase0Client["issue"]>().mockImplementation(async () => issued()),
    confirm: vi.fn<Phase0Client["confirm"]>().mockResolvedValue(receipt),
  };
}
const click = async (name: string) => {
  await act(async () => { fireEvent.click(screen.getByRole("button", { name })); });
};
const check = () => fireEvent.click(screen.getByRole("checkbox"));
const start = "Periksa permintaan";
const submit = "Catat permintaan";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("is inactive without an authenticated host client", () => {
  render(<Phase0BootstrapPanel />);
  expect(screen.getByRole("status").textContent).toContain("belum aktif");
  expect(screen.queryByRole("button")).toBeNull();
});

it("requires explicit review and confirmation, passing only the server contract", async () => {
  const client = fixture();
  render(<Phase0BootstrapPanel client={client} />);
  expect(client.issue).not.toHaveBeenCalled();
  await click(start);
  expect(client.issue).toHaveBeenCalledWith({ explicitAction: action }, expect.anything());
  expect(screen.getByRole("button", { name: submit }).hasAttribute("disabled")).toBe(true);
  expect(screen.getByRole("timer").textContent).toContain("120 detik");
  check();
  expect(client.confirm).not.toHaveBeenCalled();
  for (const value of Object.values(challenge)) expect(document.body.innerHTML).not.toContain(value);
  await click(submit);
  expect(client.confirm).toHaveBeenCalledExactlyOnceWith({ ...challenge, explicitAction: action },
    { "x-cst-owner-csrf": challenge.csrf }, expect.anything());
  expect(screen.getByText(receipt.receiptId)).toBeTruthy();
  expect(screen.getByText(receipt.payloadSha256)).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
});

it("cancels locally and requires a new explicit acknowledgement", async () => {
  const client = fixture();
  render(<Phase0BootstrapPanel client={client} />);
  await click(start);
  check();
  await click("Batal");
  expect(screen.queryByRole("timer")).toBeNull();
  await click(start);
  expect(client.issue).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("button", { name: submit }).hasAttribute("disabled")).toBe(true);
  expect(client.confirm).not.toHaveBeenCalled();
});

it.each(["timer", "delayed browser timer"])("expires before confirmation even with %s", async mode => {
  vi.useFakeTimers();
  const client = fixture();
  render(<Phase0BootstrapPanel client={client} />);
  await click(start);
  check();
  if (mode === "timer") {
    act(() => { vi.advanceTimersByTime(120_000); });
  } else {
    vi.setSystemTime(Date.now() + 120_000);
    await click(submit);
  }
  expect(screen.getByRole("status").textContent).toContain("habis");
  expect(client.confirm).not.toHaveBeenCalled();
});

it.each([
  { scope: "PROD" }, { purpose: "other" }, { code: "OTHER" }, { ownerAuthenticated: false },
  { nonce: "short" }, { csrf: null }, { contextSha256: 1 }, { expiresAt: "invalid" },
  { expiresAt: "2000-01-01T00:00:00.000Z" }, { expiresAt: "2099-01-01T00:00:00.000Z" },
  { bootstrapIntentRecorded: true }, { policyBOtpRecorded: true }, { canApplySchema: true },
  { releaseAuthorized: true }, { canEnableLogin: true }, { prodAuthorized: true },
  { policyBOwnerApprovalRecorded: true }, { workerDispatchAuthorized: undefined },
])("does not offer confirmation for an invalid challenge %#", async change => {
  const client = fixture();
  client.issue.mockResolvedValue({ ...issued(), ...change });
  render(<Phase0BootstrapPanel client={client} />);
  await click(start);
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(client.confirm).not.toHaveBeenCalled();
});

it("distinguishes missing source review from a revoked review", async () => {
  const client = fixture();
  client.issue.mockResolvedValueOnce({ code: "PHASE0_CURRENT_REVIEW_REQUIRED" });
  client.confirm.mockResolvedValue({ code: "PHASE0_REVIEW_REVOKED", bootstrapIntentRecorded: false });
  render(<Phase0BootstrapPanel client={client} />);
  await click(start);
  expect(screen.getByRole("status").textContent).toContain("belum memenuhi syarat");
  expect(screen.queryByRole("checkbox")).toBeNull();
  await click(start);
  check();
  await click(submit);
  expect(screen.getByRole("status").textContent).toContain("ditolak");
  expect(screen.queryByText(receipt.receiptId)).toBeNull();
});

it.each([
  { receiptId: "invalid" }, { payloadSha256: "invalid" }, { code: "OTHER" },
  { scope: "LOGIN" }, { purpose: "OTP" }, { bootstrapIntentRecorded: false },
  { ownerAuthenticated: false }, { canApplySchema: true }, { prodAuthorized: undefined },
  { workerDispatchAuthorized: true }, { policyBOtpRecorded: true }, { releaseAuthorized: true },
])("does not claim success or retry after an inconsistent receipt %#", async change => {
  const client = fixture();
  client.confirm.mockResolvedValue({ ...receipt, ...change });
  render(<Phase0BootstrapPanel client={client} />);
  await click(start);
  check();
  await click(submit);
  expect(screen.getByRole("status").textContent).toContain("Periksa catatan audit");
  expect(screen.queryByText(receipt.receiptId)).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
  expect(client.confirm).toHaveBeenCalledTimes(1);
});

it("does not display server errors or retry ambiguous confirmations", async () => {
  const client = fixture();
  const fault = new Error("synthetic-private-diagnostic");
  client.issue.mockRejectedValueOnce(fault);
  client.confirm.mockRejectedValueOnce(fault);
  render(<Phase0BootstrapPanel client={client} />);
  await click(start);
  expect(document.body.textContent).not.toContain(fault.message);
  await click(start);
  check();
  await click(submit);
  expect(document.body.textContent).not.toContain(fault.message);
  expect(screen.getByRole("status").textContent).toContain("audit");
  expect(screen.queryByRole("button")).toBeNull();
  expect(client.confirm).toHaveBeenCalledTimes(1);
});

it("blocks double submission and ignores a late receipt after a session change", async () => {
  let finish!: (value: unknown) => void;
  const client = fixture();
  client.confirm.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const { rerender } = render(<Phase0BootstrapPanel client={client} />);
  await click(start);
  check();
  const button = screen.getByRole("button", { name: submit });
  act(() => { button.click(); button.click(); });
  expect(client.confirm).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("button")).toBeNull();
  rerender(<Phase0BootstrapPanel client={fixture()} />);
  expect(client.confirm.mock.calls[0][2].aborted).toBe(true);
  await act(async () => { finish(receipt); });
  expect(screen.queryByText(receipt.receiptId)).toBeNull();
  expect(screen.getByRole("button", { name: start })).toBeTruthy();
});

it("aborts an outstanding request on unmount", async () => {
  const client = fixture();
  client.issue.mockReturnValue(new Promise(() => {}));
  const { unmount } = render(<Phase0BootstrapPanel client={client} />);
  await click(start);
  expect(screen.queryByRole("button")).toBeNull();
  unmount();
  expect(client.issue.mock.calls[0][1].aborted).toBe(true);
});

it.each(["request", "confirm"])("bounds a stalled %s and ignores its late response", async phase => {
  vi.useFakeTimers();
  let finish!: (value: unknown) => void;
  const stalled = new Promise(resolve => { finish = resolve; });
  const client = fixture();
  if (phase === "request") client.issue.mockReturnValue(stalled);
  else client.confirm.mockReturnValue(stalled);
  render(<Phase0BootstrapPanel client={client} />);
  await click(start);
  if (phase === "confirm") {
    check();
    await click(submit);
  }
  act(() => { vi.advanceTimersByTime(30_000); });
  await act(async () => { finish(phase === "request" ? issued() : receipt); });
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.queryByText(receipt.receiptId)).toBeNull();
  if (phase === "confirm") {
    expect(client.confirm.mock.calls[0][2].aborted).toBe(true);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("audit");
  } else {
    expect(client.issue.mock.calls[0][1].aborted).toBe(true);
    expect(screen.getByRole("button", { name: start })).toBeTruthy();
  }
});
