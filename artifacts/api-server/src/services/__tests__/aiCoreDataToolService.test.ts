import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
}));

vi.mock("@workspace/db", () => ({
  db: {
    execute: mocks.execute,
  },
}));

import {
  detectAiCoreDataTool,
  getAiCoreDataToolReadiness,
  tryRunAiCoreDataTool,
} from "../aiCoreDataToolService.js";

describe("AI Core read-only data tools", () => {
  beforeEach(() => {
    mocks.execute.mockReset();
  });

  it("detects Sport Center booking lookup with normalized booking code", () => {
    expect(detectAiCoreDataTool("cek booking sc 0992")).toEqual({
      tool: "SPORT_CENTER_BOOKING_LOOKUP",
      bookingNumber: "SC-0992",
    });
  });

  it("detects tenant outstanding summary", () => {
    expect(detectAiCoreDataTool("berapa outstanding tenant sekarang?")).toEqual({
      tool: "TENANT_OUTSTANDING_SUMMARY",
    });
  });

  it("refuses mutation requests even when they contain a supported entity", () => {
    expect(detectAiCoreDataTool("hapus booking SC-0992")).toBeNull();
    expect(detectAiCoreDataTool("batalkan invoice tenant yang outstanding")).toBeNull();
  });

  it("returns booking and payment data without invoking an LLM", async () => {
    mocks.execute
      .mockResolvedValueOnce({
        rows: [
          {
            id: 992,
            booking_number: "SC-0992",
            customer_name: "Test Customer",
            facility_name: "Lapangan",
            booking_date: "2026-09-27",
            start_time: "19:00:00",
            end_time: "21:00:00",
            total_price: "200000",
            payment_status: "paid",
            status: "confirmed",
            payment_method: "qris",
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            payment_number: "SCPAY-SC-0992",
            amount: "200000",
            payment_method: "qris",
            status: "paid",
            paid_at: "2026-09-27T12:00:00.000Z",
          },
        ],
      });

    const result = await tryRunAiCoreDataTool("periksa booking SC-0992");

    expect(result).toMatchObject({
      matched: true,
      tool: "SPORT_CENTER_BOOKING_LOOKUP",
      data: {
        found: true,
        totalPaid: 200000,
      },
    });
    expect(mocks.execute).toHaveBeenCalledTimes(2);
  });

  it("excludes LLM fallback semantics when a recognized data query fails", async () => {
    mocks.execute.mockRejectedValueOnce(new Error("relation unavailable"));

    const result = await tryRunAiCoreDataTool("cek outstanding tenant");

    expect(result).toMatchObject({
      matched: true,
      tool: "TENANT_OUTSTANDING_SUMMARY",
      data: { failed: true },
      warning: "relation unavailable",
    });
  });

  it("reports data tools ready only when all required production columns exist", async () => {
    const rows = [
      ...[
        "id",
        "booking_number",
        "customer_name",
        "facility_id",
        "booking_date",
        "start_time",
        "end_time",
        "total_amount",
        "payment_status",
        "status",
      ].map((column_name) => ({ table_name: "sport_bookings", column_name })),
      ...["id", "name"].map((column_name) => ({ table_name: "sport_facilities", column_name })),
      ...[
        "id",
        "booking_id",
        "payment_number",
        "amount",
        "method",
        "status",
        "paid_at",
      ].map((column_name) => ({ table_name: "sport_payments", column_name })),
      ...[
        "tenant_id",
        "outstanding_amount",
        "total_amount",
        "paid_amount",
        "status",
        "period_start",
        "issued_date",
        "created_at",
      ].map((column_name) => ({ table_name: "tenant_invoices", column_name })),
      ...["id", "business_name"].map((column_name) => ({ table_name: "tenants", column_name })),
    ];
    mocks.execute.mockResolvedValueOnce({ rows });

    await expect(getAiCoreDataToolReadiness()).resolves.toEqual({
      status: "ok",
      tools: {
        sportCenterBookingLookup: { ready: true, missing: [] },
        tenantOutstandingSummary: { ready: true, missing: [] },
      },
    });
  });

  it("reports exactly which table or column blocks a data tool", async () => {
    mocks.execute.mockResolvedValueOnce({
      rows: [
        { table_name: "sport_bookings", column_name: "id" },
        { table_name: "tenants", column_name: "id" },
      ],
    });

    const result = await getAiCoreDataToolReadiness();

    expect(result.status).toBe("degraded");
    expect(result.tools.sportCenterBookingLookup.ready).toBe(false);
    expect(result.tools.sportCenterBookingLookup.missing).toContain(
      "public.sport_bookings.booking_number",
    );
    expect(result.tools.sportCenterBookingLookup.missing).toContain(
      "public.sport_payments",
    );
    expect(result.tools.tenantOutstandingSummary.missing).toContain(
      "public.tenant_invoices",
    );
    expect(result.tools.tenantOutstandingSummary.missing).toContain(
      "public.tenants.business_name",
    );
  });

});


describe("production data tool routing regression", () => {
  beforeEach(() => mocks.execute.mockReset());
  it("keeps the smoke booking query ahead of the semantic gate", async () => {
    const { detectAiCoreDataTool } = await import("../aiCoreDataToolService.js");
    expect(detectAiCoreDataTool("cek booking SC-0992")).toEqual({ tool: "SPORT_CENTER_BOOKING_LOOKUP", bookingNumber: "SC-0992" });
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("../../routes/ai-core-chat.ts", import.meta.url), "utf8");
    const askStart = source.indexOf("async function answerAskMode(");
    const askEnd = source.indexOf("const semantic = await openAiFirstReadOnlyIntent", askStart);
    expect(askStart).toBeGreaterThan(0);
    expect(askEnd).toBeGreaterThan(askStart);
    const preSemantic = source.slice(askStart, askEnd);
    // Exactly one supported read-only lookup before the semantic intent gate:
    // duplicated calls make an otherwise read-only query run twice on misses.
    expect(preSemantic.match(/await tryRunAiCoreDataTool\(routingMessage\)/g)).toHaveLength(1);
    expect(preSemantic).toContain("const prioritizedDataTool = await tryRunAiCoreDataTool");
  });

  it.each([
    "halo",
    "halo apa kabar",
    "apa kabar",
    "maksudnya 23 itu apa",
    "Maksudnya 23 itu apa?",
  ])("never classifies ordinary conversation as a data-tool lookup: %s", (message) => {
    expect(detectAiCoreDataTool(message)).toBeNull();
    expect(mocks.execute).not.toHaveBeenCalled();
  });
});
