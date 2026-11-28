import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@workspace/db", () => ({
  pool: { query: mocks.query },
  withTransientDatabaseRetry: async (fn: () => Promise<unknown>) => fn(),
}));

import { approveMcpOauthPairing, getMcpOauthPairingByCode } from "../aiCoreMcpPairingService.js";

describe("OAuth pairing approval exact challenge boundary", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.query.mockResolvedValue({ rowCount: 0, rows: [] });
  });

  it.each(["", " ", "123", "1234567", "123456789", "notacode", "12 45678"])(
    "rejects a missing or malformed approval code without querying DB: %s",
    async (code) => {
      expect(await approveMcpOauthPairing(code, 2)).toBe(false);
      expect(await getMcpOauthPairingByCode(code)).toBeNull();
      expect(mocks.query).not.toHaveBeenCalled();
    },
  );

  it("rejects a missing or invalid approver ID without querying DB", async () => {
    expect(await approveMcpOauthPairing("12345678", 0)).toBe(false);
    expect(await approveMcpOauthPairing("12345678", NaN)).toBe(false);
    expect(await approveMcpOauthPairing("12345678", 2.5)).toBe(false);
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it("updates only the explicitly identified pending, non-expired pairing", async () => {
    mocks.query.mockResolvedValueOnce({ rowCount: 1, rows: [] });
    expect(await approveMcpOauthPairing("12345678", 2)).toBe(true);
    expect(mocks.query).toHaveBeenCalledTimes(1);
    const [sql, params] = mocks.query.mock.calls[0];
    expect(sql).toContain("WHERE code = $1 AND status = 'pending' AND expires_at > now()");
    expect(sql).not.toContain("ORDER BY created_at DESC");
    expect(params).toEqual(["12345678", 2]);
  });

  it("does not treat stale or unmatched pairing as approved", async () => {
    expect(await approveMcpOauthPairing("12345678", 2)).toBe(false);
  });

  it("reads only a matching, pending, unexpired challenge for approval preview", async () => {
    const stored = {
      id: "11111111-1111-4111-8111-111111111111",
      code: "12345678",
      status: "pending",
      client_id: "https://chatgpt.com/oauth/client.json",
      redirect_uri: "https://chatgpt.com/oauth/callback",
      code_challenge: "test-challenge",
      scope: "ai_core.events offline_access",
      resource: "https://dev.cstlogistic.co.id/api/ai/core-chat/mcp",
      state: "test-state",
      approved_user_id: null,
      expires_at: new Date("2099-01-01T00:00:00Z"),
    };
    mocks.query.mockResolvedValueOnce({ rowCount: 1, rows: [stored] });
    const pairing = await getMcpOauthPairingByCode("12345678");
    expect(pairing).toMatchObject({
      clientId: stored.client_id, scope: stored.scope, approvedUserId: null,
      code: stored.code,
    });
    const [sql, params] = mocks.query.mock.calls[0];
    expect(sql).toContain("WHERE code = $1 AND status = 'pending' AND expires_at > now()");
    expect(params).toEqual(["12345678"]);
  });
});
