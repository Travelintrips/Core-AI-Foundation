import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  select: vi.fn(),
  limit: vi.fn(),
}));

process.env["SUPABASE_DEV_DATABASE_URL"] ??=
  "postgresql://test:test@127.0.0.1:5432/test";

vi.mock("@workspace/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@workspace/db")>();
  return {
    ...actual,
    db: { select: mocks.select },
  };
});

type AuthService = typeof import("../internalAuthService.js");
let auth: AuthService;

beforeAll(async () => {
  auth = await import("../internalAuthService.js");
});

beforeEach(() => {
  mocks.select.mockReset();
  mocks.limit.mockReset();
  mocks.select.mockImplementation(() => ({
    from: () => ({
      where: () => ({
        limit: mocks.limit,
      }),
    }),
  }));
});

const lookups = [
  ["by ID", (service: AuthService) => service.getInternalUserById(2)],
  ["by email", (service: AuthService) => service.getInternalUserByEmail(" OWNER@EXAMPLE.COM ")],
] as const;

const transientAcquireTimeout = () =>
  new Error("Failed query: select internal user", {
    cause: new Error("timeout exceeded when trying to connect"),
  });

describe("internal authentication database retry behavior", () => {
  it.each(lookups)("retries a transient connection-acquisition timeout for user lookup %s", async (_name, lookup) => {
    const user = { id: 2, email: "owner@example.com", role: "owner" };
    mocks.limit
      .mockRejectedValueOnce(transientAcquireTimeout())
      .mockResolvedValueOnce([user]);

    await expect(lookup(auth)).resolves.toEqual(user);
    expect(mocks.limit).toHaveBeenCalledTimes(2);
  });

  it.each(lookups)("stops after the configured three attempts for persistent connection timeout %s", async (_name, lookup) => {
    const error = transientAcquireTimeout();
    mocks.limit.mockRejectedValue(error);

    await expect(lookup(auth)).rejects.toBe(error);
    expect(mocks.limit).toHaveBeenCalledTimes(3);
  });

  it.each(lookups)("does not retry permanent authentication or permission failures for lookup %s", async (_name, lookup) => {
    for (const code of ["28P01", "42501"]) {
      mocks.limit.mockReset();
      const error = Object.assign(new Error("permanent database rejection"), { code });
      mocks.limit.mockRejectedValue(error);

      await expect(lookup(auth)).rejects.toBe(error);
      expect(mocks.limit).toHaveBeenCalledTimes(1);
    }
  });
});
