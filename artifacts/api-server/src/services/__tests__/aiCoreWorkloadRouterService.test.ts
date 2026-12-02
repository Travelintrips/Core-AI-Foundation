import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  models: [] as any[],
  keys: new Set<string>(),
}));

vi.mock("../aiModelService.js", () => ({
  getAllActiveModels: vi.fn(async () => mocks.models),
}));

vi.mock("../aiSecretService.js", () => ({
  getProviderApiKey: vi.fn((slug: string) =>
    mocks.keys.has(slug.toLowerCase()) ? "configured" : null,
  ),
}));

import {
  classifyAiCoreWorkload,
  selectCloudModelForWorkload,
} from "../aiCoreWorkloadRouterService.js";

function row(input: {
  provider: string;
  model: string;
  capabilities: string[];
  cost: string;
  failures?: number;
}) {
  return {
    provider: {
      slug: input.provider,
      consecutiveFailures: input.failures ?? 0,
    },
    model: {
      modelId: input.model,
      capabilities: input.capabilities,
      costPerOutputToken: input.cost,
      maxOutputTokens: 4096,
    },
  };
}

describe("AI Core workload router", () => {
  beforeEach(() => {
    mocks.models = [];
    mocks.keys = new Set();
  });

  it("routes operational status to deterministic zero-token execution", () => {
    expect(classifyAiCoreWorkload("cek status")).toMatchObject({
      workload: "DETERMINISTIC",
      costClass: "ZERO",
      useLlm: false,
    });
  });

  it.each([
    "cek apakah Ollama GPU aktif di production",
    "cek worker yang aktif",
    "audit production runtime read-only",
    "check GCP VM status",
    "verify runtime config state without changing anything",
  ])("keeps read-only runtime inspection deterministic: %s", (message) => {
    expect(classifyAiCoreWorkload(message)).toMatchObject({
      workload: "DETERMINISTIC",
      costClass: "ZERO",
      requiresAgent: false,
    });
  });

  it.each([
    "Verifikasi deployment production AI Core apakah patch sudah live? Berikan bukti E2E read-only.",
    "Cek deployment production AI Core terakhir untuk commit a5241bf dan status patch",
    "Apakah deployment production sudah live?",
    "Cek status deployment production AI Core terakhir: apakah patch PR #1017 sudah live? Berikan bukti E2E. Hanya baca, jangan lakukan perubahan.",
  ])("allows observational deployment verification without approval: %s", (message) => {
    expect(classifyAiCoreWorkload(message)).toMatchObject({
      workload: "DETERMINISTIC",
      requiresApproval: false,
      requiresAgent: false,
    });
  });

  it.each([
    "perbaiki routing AI Core",
    "restart VM",
    "deploy production",
  ])("does not downgrade mutating intent to read-only: %s", (message) => {
    expect(classifyAiCoreWorkload(message).workload).not.toBe("DETERMINISTIC");
  });

  it.each([
    "perbaiki langsung Docker WA Gateway di Hostinger",
    "fix runtime Hostinger jangan route ke Coding Orchestrator",
    "restart container gateway di VPS",
    "reconnect WhatsApp session runtime",
    "benahi Redis queue pada Docker production",
  ])("keeps runtime mutations on the control plane instead of coding: %s", (message) => {
    expect(classifyAiCoreWorkload(message)).toMatchObject({
      workload: "CRITICAL_ACTION",
      requiresAgent: true,
    });
  });

  it.each([
    "retry task CWS-10F05E80 setelah cek status worker",
    "requeue workstream WS-001 di worker tanpa mengubah repository",
    "pulihkan task blocked lalu verifikasi status setelahnya",
    "jalankan ulang task autonomous sesudah memeriksa GitHub",
    "recover task dan cek status runtime worker",
  ])("does not downgrade actionable recovery to read-only: %s", (message) => {
    expect(classifyAiCoreWorkload(message)).toMatchObject({
      workload: "CRITICAL_ACTION",
      requiresAgent: true,
      useLlm: false,
    });
  });

  it("still routes explicit source-code changes to coding even when runtime context is mentioned", () => {
    expect(
      classifyAiCoreWorkload("perbaiki kode service Docker Hostinger di repository"),
    ).toMatchObject({
      workload: "CODING",
      requiresAgent: true,
    });
  });

  it("routes the Command Center website repair instruction to coding", () => {
    expect(
      classifyAiCoreWorkload("@pakai akun travelincars : perbaiki website aifront.cstlogistic.co.id"),
    ).toMatchObject({
      workload: "CODING",
      requiresAgent: true,
      requiresApproval: false,
    });
  });

  it("routes production deploy to the explicit approval gate", () => {
    expect(classifyAiCoreWorkload("deploy ke production sekarang")).toMatchObject({
      workload: "CRITICAL_ACTION",
      costClass: "ZERO",
      requiresAgent: true,
      requiresApproval: true,
    });
  });

  it.each([
    "kalau sudah selesai tidak perlu lagi review manual dari human, lakukan tindakan selanjutnya: commit, merge PR lalu deploy ke staging",
    "setelah selesai merge PR, deploy ke staging, commit langsung ke repository",
    "merge PR setelah CI terverifikasi",
  ])("routes verified delivery workflow through autonomous coding without generic critical approval: %s", (message) => {
    expect(classifyAiCoreWorkload(message)).toMatchObject({
      workload: "CODING",
      requiresAgent: true,
      requiresApproval: false,
    });
  });

  it.each([
    "deploy ke production sekarang",
    "setelah selesai deploy ke production",
    "rotate secret production",
    "hapus database production",
    "ubah IAM role service account",
  ])("keeps genuinely high-risk actions behind explicit approval: %s", (message) => {
    expect(classifyAiCoreWorkload(message)).toMatchObject({
      workload: "CRITICAL_ACTION",
      requiresAgent: true,
      requiresApproval: true,
    });
  });

  it.each([
    "audit workspace lalu selesaikan task READY_REVIEW yang menggantung",
    "lanjutkan task siap ditinjau sampai completed",
    "rekonsiliasi workstream blocked dan perbaiki blockernya",
    "resume workspace task yang masih menganalisis",
  ])("routes workspace task mutations to the Coding Orchestrator: %s", (message) => {
    expect(classifyAiCoreWorkload(message)).toMatchObject({
      workload: "CODING",
      costClass: "HIGH",
      requiresAgent: true,
      requiresApproval: false,
    });
  });

  it("routes repository-changing instructions to the Coding Orchestrator", () => {
    expect(classifyAiCoreWorkload("perbaiki error build di repository ini")).toMatchObject({
      workload: "CODING",
      costClass: "HIGH",
      requiresAgent: true,
    });
  });

  it("routes read-only code inspection to low-cost review", () => {
    expect(classifyAiCoreWorkload("review diff PR ini")).toMatchObject({
      workload: "REVIEW",
      costClass: "LOW",
      requiresAgent: false,
    });
  });

  it("routes root-cause questions to reasoning", () => {
    expect(classifyAiCoreWorkload("kenapa pembayaran ini tidak cocok?")).toMatchObject({
      workload: "REASONING",
      costClass: "MEDIUM",
    });
  });

  it("routes ordinary conversation to low-cost chat", () => {
    expect(classifyAiCoreWorkload("tolong jelaskan apa itu webhook")).toMatchObject({
      workload: "CHAT",
      costClass: "LOW",
    });
  });

  it("prefers the cheaper adequate model for ordinary chat across providers", async () => {
    mocks.keys = new Set(["openai", "anthropic", "gemini"]);
    mocks.models = [
      row({
        provider: "openai",
        model: "strong-expensive",
        capabilities: ["fast", "text", "reasoning"],
        cost: "0.000020",
      }),
      row({
        provider: "anthropic",
        model: "cheap-chat",
        capabilities: ["fast", "text"],
        cost: "0.000002",
      }),
      row({
        provider: "gemini",
        model: "mid-chat",
        capabilities: ["fast", "text"],
        cost: "0.000004",
      }),
    ];

    await expect(selectCloudModelForWorkload("CHAT")).resolves.toMatchObject({
      provider: { slug: "anthropic" },
      model: { modelId: "cheap-chat" },
      costClass: "LOW",
    });
  });

  it("prefers stronger reasoning capability before price for hard reasoning", async () => {
    mocks.keys = new Set(["openai", "anthropic"]);
    mocks.models = [
      row({
        provider: "openai",
        model: "reasoner",
        capabilities: ["reasoning", "analysis", "text"],
        cost: "0.000020",
      }),
      row({
        provider: "anthropic",
        model: "cheap-text",
        capabilities: ["text"],
        cost: "0.000001",
      }),
    ];

    await expect(selectCloudModelForWorkload("REASONING")).resolves.toMatchObject({
      provider: { slug: "openai" },
      model: { modelId: "reasoner" },
      costClass: "MEDIUM",
    });
  });

  it("ignores local, unconfigured, and unhealthy cloud providers", async () => {
    mocks.keys = new Set(["openai", "anthropic"]);
    mocks.models = [
      row({
        provider: "ollama",
        model: "local",
        capabilities: ["fast", "text"],
        cost: "0",
      }),
      row({
        provider: "openai",
        model: "unhealthy",
        capabilities: ["fast", "text"],
        cost: "0.000001",
        failures: 2,
      }),
      row({
        provider: "anthropic",
        model: "healthy",
        capabilities: ["fast", "text"],
        cost: "0.000005",
      }),
      row({
        provider: "gemini",
        model: "missing-key",
        capabilities: ["fast", "text"],
        cost: "0.0000001",
      }),
    ];

    await expect(selectCloudModelForWorkload("CHAT")).resolves.toMatchObject({
      provider: { slug: "anthropic" },
      model: { modelId: "healthy" },
    });
  });
});
