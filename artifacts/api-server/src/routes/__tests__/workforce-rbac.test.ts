import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import cookieParser from "cookie-parser";

const { SESSION_COOKIE, users } = vi.hoisted(() => ({
  SESSION_COOKIE: "internal_session",
  users: {
    owner: { id: 1, email: "owner@test.invalid", role: "owner", accountType: "internal", status: "active", mustChangePassword: false },
    admin: { id: 2, email: "admin@test.invalid", role: "admin", accountType: "internal", status: "active", mustChangePassword: false },
    manager: { id: 3, email: "manager@test.invalid", role: "manager", accountType: "internal", status: "active", mustChangePassword: false },
    internal_staff: { id: 4, email: "staff@test.invalid", role: "internal", accountType: "internal", status: "active", mustChangePassword: false },
    pending_password: { id: 5, email: "pending@test.invalid", role: "owner", accountType: "internal", status: "active", mustChangePassword: true },
  },
}));

vi.mock("@workspace/db", () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        orderBy: vi.fn(async () => []),
      })),
    })),
    update: vi.fn(),
    insert: vi.fn(),
  },
  aiDepartmentsTable: { departmentCode: "department_code" },
  aiEmployeesTable: {},
  aiSkillsTable: {},
  aiToolsTable: {},
  aiEmployeeSkillsTable: {},
  aiWorkloadTable: {},
  employeeToolPermissionsTable: {},
  aiProvidersTable: {},
  aiModelsTable: {},
}));

vi.mock("../../services/internalAuthService.js", () => ({
  SESSION_COOKIE_NAME: SESSION_COOKIE,
  verifySessionToken: vi.fn((token: string) => ({ sub: token })),
  getInternalUserById: vi.fn(async (id: string) => {
    const user = Object.values(users).find((candidate) => String(candidate.id) === id);
    return user ?? null;
  }),
}));

vi.mock("../../services/aiAuditService.js", () => ({
  logAudit: vi.fn().mockResolvedValue(undefined),
}));

async function buildApp() {
  const workforceRouter = (await import("../workforce.js")).default;
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/api", workforceRouter);
  return app;
}

describe("Workforce API Owner/Super Admin RBAC", () => {
  let app: express.Express;

  beforeAll(async () => {
    app = await buildApp();
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["owner", "1", 200],
    ["admin", "2", 200],
    ["manager", "3", 403],
    ["internal_staff", "4", 403],
    ["owner requiring password change", "5", 403],
  ] as const)("authorizes %s session correctly", async (_label, userId, expectedStatus) => {
    const response = await request(app)
      .get("/api/ai/workforce/departments")
      .set("Cookie", `${SESSION_COOKIE}=${userId}`);
    expect(response.status).toBe(expectedStatus);
    if (expectedStatus === 200) expect(response.body).toEqual([]);
    if (expectedStatus === 403) expect(response.body).toHaveProperty("error");
  });

  it("rejects anonymous access with 401", async () => {
    const response = await request(app).get("/api/ai/workforce/departments");
    expect(response.status).toBe(401);
  });
});
