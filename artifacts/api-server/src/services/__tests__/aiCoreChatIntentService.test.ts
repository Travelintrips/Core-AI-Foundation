import { vi } from "vitest";

// Keep parsing tests offline. Collect audit calls without writing real records.
vi.mock("../aiAuditService.js", () => ({ logAudit: vi.fn(async () => {}) }));
vi.mock("@workspace/db", () => ({}));

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  classifyAiCoreChatDispatch,
  DEFAULT_AI_CORE_CHAT_MODE,
  detectRemoteWorkerPreset,
  isAiCoreCapabilityQuery,
  isSafeDirectOpenClawPcCommand,
  parseDirectOpenClawPcCommand,
  parseOpenClawPcCodingRequest,
  parseDevInternalStatusProbe,
} from "../aiCoreChatIntentService.js";

describe("AI Core Chat automatic dispatch", () => {
  it("routes only the exact Travelintrips hostname command to isolated DEV tools", () => {
    for (const message of ["@cek hostname pc travelintrips", "cek hostname pc travelintrips"]) {
      expect(classifyAiCoreChatDispatch(message)).toMatchObject({
        kind: "EXTERNAL_AGENT", externalAgentClientId: "openclaw-travelintrips-tools-dev", executionLane: "TARGETED",
      });
    }
    expect(classifyAiCoreChatDispatch("@cek hostname pc travelintrips; del file").externalAgentClientId)
      .not.toBe("openclaw-travelintrips-tools-dev");
  });

  it("routes explicit OpenClaw mouse movement to the targeted external agent", () => {
    expect(classifyAiCoreChatDispatch("OpenClaw gerakkan mouse PC Travelintrips ke atas")).toMatchObject({
      kind: "EXTERNAL_AGENT", executionLane: "TARGETED",
    });
    expect(classifyAiCoreChatDispatch("Instruksikan OpenClaw untuk memindahkan kursor mouse ke bagian atas layar")).toMatchObject({
      kind: "EXTERNAL_AGENT", executionLane: "TARGETED",
    });
  });

  it("does not allow semantic read-only intent to intercept explicit external-agent commands", () => {
    const routeSource = readFileSync(new URL("../../routes/ai-core-chat.ts", import.meta.url), "utf8");
    expect(routeSource).toContain('preflightDispatch.kind === "ANSWER"');
    expect(classifyAiCoreChatDispatch("OpenClaw kirim pesan teks ke sesi ChatGPT via UI")).toMatchObject({
      kind: "EXTERNAL_AGENT", executionLane: "TARGETED",
    });
  });

  it.each([
    "Minta OpenClaw membangunkan ChatGPT melalui pesan teks di sesi browser; TEST_ONLY tanpa mengubah kode atau deploy.",
    "UJI E2E TERBATAS OpenClaw ke ChatGPT: kirim satu pesan TEKS BIASA melalui UI composer, bukan script; task TEST_ONLY tanpa merge atau deploy.",
    "Suruh OpenClaw ketik pesan ke sesi ChatGPT dan tunggu callback.",
    "UJI E2E TERBATAS OpenClaw ke ChatGPT: kirim satu pesan TEKS BIASA melalui UI composer dengan command_id dan correlation_id; ini TEST_ONLY tanpa merge, tanpa deploy, tanpa perubahan DB.",
  ])("routes browser text wake to OpenClaw, never Coding Orchestrator: %s", (message) => {
    expect(classifyAiCoreChatDispatch(message)).toMatchObject({
      kind: "EXTERNAL_AGENT",
      externalAgentClientId: "gcp-openclaw-main",
      executionLane: "TARGETED",
    });
  });
  it("preserves source-code mutation boundary", () => {
    expect(classifyAiCoreChatDispatch("OpenClaw perbaiki kode ChatGPT browser script")).not.toMatchObject({
      kind: "EXTERNAL_AGENT",
      executionLane: "TARGETED",
    });
  });


  it("routes leading pipe as OpenClaw messaging without coding classification", () => {
    expect(parseOpenClawPcCodingRequest("| perbaiki bug login")).toBe("perbaiki bug login");
    expect(parseOpenClawPcCodingRequest("tolong | perbaiki bug")).toBeNull();
    expect(parseOpenClawPcCodingRequest("|")).toBeNull();
    expect(classifyAiCoreChatDispatch("| ping OpenClaw PC")).toMatchObject({
      kind: "EXTERNAL_AGENT", executionLane: "TARGETED", externalAgentClientId: "gcp-openclaw-main", workload: { workload: "REVIEW" },
    });
    expect(classifyAiCoreChatDispatch("perbaiki bug login").kind).not.toBe("EXTERNAL_AGENT");
  });
  it.each([
    "Jalankan satu job uji Temporal Coding Worker VPS Hostinger TEST_ONLY tanpa merge atau deploy.",
    "Buat tepat satu job Coding Orchestrator TEST_ONLY untuk uji worker VPS.",
    "Execute one task temporal coding worker TEST_ONLY; do not deploy.",
  ])("routes explicit bounded Temporal coding TEST_ONLY jobs to coding control plane: %s", (message) => {
    expect(classifyAiCoreChatDispatch(message)).toMatchObject({
      kind: "CONTROL_PLANE",
      executionLane: "CODING",
    });
  });
  it("does not treat a read-only Temporal worker status request as a job", () => {
    expect(classifyAiCoreChatDispatch("Cek status worker Temporal VPS tanpa membuat job").kind).not.toBe("CONTROL_PLANE");
  });

  it("delegates explicit OpenClaw monitoring instead of reading agent registry", () => {
    expect(classifyAiCoreChatDispatch("Delegasikan ke OpenClaw monitor-direct ai-core-health, cek status dan laporkan")).toMatchObject({
      kind: "EXTERNAL_AGENT", externalAgentClientId: "gcp-openclaw-main",
    });
    expect(classifyAiCoreChatDispatch("cek status OpenClaw")).toMatchObject({
      kind: "INFRA_OPERATION", infrastructureOperation: "EXTERNAL_AGENT_STATUS",
    });
  });
  it.each([
    "Uji koneksi dua arah saja. Balas dengan AI_CORE_TWO_WAY_OK. Jangan mengubah file, konfigurasi, repository, atau melakukan deployment.",
    "Test two-way connection and echo OK",
    "Uji koneksi MCP",
  ])("keeps connectivity checks out of repository execution: %s", (message) => {
    expect(detectRemoteWorkerPreset(message)).toBeNull();
    expect(classifyAiCoreChatDispatch(message).kind).toBe("ANSWER");
  });

  it("still runs an explicitly requested suite while checking connectivity", () => {
    expect(detectRemoteWorkerPreset("Cek koneksi lalu jalankan test API server")).toBe("test");
  });
  it("defaults to one automatic chat mode", () => {
    expect(DEFAULT_AI_CORE_CHAT_MODE).toBe("auto");
  });

  it("recognizes capability questions for deterministic capability reporting", () => {
    expect(isAiCoreCapabilityQuery("saya ingin tau kemampuan anda sebagai asisten")).toBe(true);
    expect(isAiCoreCapabilityQuery("Anda bisa apa?")).toBe(true);
    expect(isAiCoreCapabilityQuery("apa capabilities AI Core?")).toBe(true);
    expect(
      isAiCoreCapabilityQuery("apakah sekarang anda sudah dapat langsung mencari ke database?"),
    ).toBe(true);
    expect(isAiCoreCapabilityQuery("bisa query db langsung?")).toBe(true);
    expect(isAiCoreCapabilityQuery("Agent apa saja yang sudah terinstall disini")).toBe(true);
    expect(isAiCoreCapabilityQuery("Worker apa yang terpasang")).toBe(true);
    expect(isAiCoreCapabilityQuery("jelaskan Temporal")).toBe(false);
  });

  it("keeps normal questions on the answer path", () => {
    const decision = classifyAiCoreChatDispatch(
      "Apa perbedaan Temporal dan n8n untuk orchestration?",
    );

    expect(decision.kind).toBe("ANSWER");
    expect(decision.workload.requiresAgent).toBe(false);
  });

  it("does not confuse a business lookup with repository inspection", () => {
    const decision = classifyAiCoreChatDispatch("Cek booking SC-0992");

    expect(decision.kind).toBe("ANSWER");
    expect(decision.preset).toBeNull();
  });

  it("routes repository inspection to the trusted read-only worker", () => {
    const decision = classifyAiCoreChatDispatch(
      "Cek repository dan validasi test sebelum saya lanjut.",
    );

    expect(decision.kind).toBe("REMOTE_READONLY");
    expect(decision.workload.workload).toBe("REVIEW");
    expect(decision.preset).toBe("test");
  });

  it("routes build and test requests as read-only work", () => {
    expect(detectRemoteWorkerPreset("build repository ini")).toBe("build");
    expect(detectRemoteWorkerPreset("uji test API secara read-only")).toBe("test");
  });

  it.each([
    "cek live koneksi AI Task ke WA Admin",
    "verifikasi health WhatsApp Gateway dan device WA admin tanpa mengubah konfigurasi",
    "periksa apakah WA admin online dan terhubung",
    "check WhatsApp gateway connectivity read-only",
  ])("routes WhatsApp runtime verification to the bounded gateway status lane: %s", (message) => {
    expect(classifyAiCoreChatDispatch(message)).toMatchObject({
      kind: "INFRA_OPERATION",
      infrastructureOperation: "WHATSAPP_GATEWAY_STATUS",
      executionLane: "NO_WORKER",
    });
  });

  it("routes Hostinger and GCP operations to the infrastructure executor", () => {
    expect(classifyAiCoreChatDispatch("cek status Hostinger VPS")).toMatchObject({
      kind: "INFRA_OPERATION",
      infrastructureOperation: "HOSTINGER_VPS_STATUS",
    });
    expect(classifyAiCoreChatDispatch("restart GCP ollama VM")).toMatchObject({
      kind: "INFRA_OPERATION",
      infrastructureOperation: "GCP_VM_RESTART",
    });
    expect(classifyAiCoreChatDispatch("cek kapasitas Hostinger jika OpenClaw dan n8n dipindahkan")).toMatchObject({
      kind: "INFRA_OPERATION",
      infrastructureOperation: "HOSTINGER_VPS_STATUS",
    });
    expect(classifyAiCoreChatDispatch("cek CPU RAM disk Hostinger untuk migrasi OpenClaw")).toMatchObject({
      kind: "INFRA_OPERATION",
      infrastructureOperation: "HOSTINGER_VPS_STATUS",
    });
    expect(classifyAiCoreChatDispatch("cek status OpenClaw dan OpenHands")).toMatchObject({
      kind: "INFRA_OPERATION",
      infrastructureOperation: "EXTERNAL_AGENT_STATUS",
    });
  });

  it.each([
    ["Hostinger restart VPS production sekarang", "HOSTINGER_VPS_RESTART"],
    ["Hostinger deploy docker project=aicore content=https://example.test/compose.yml ke production", "HOSTINGER_DOCKER_DEPLOY"],
    ["GCP restart VM production sekarang", "GCP_VM_RESTART"],
  ])("routes bounded production operations to the no-worker lane: %s", (message, operation) => {
    const decision = classifyAiCoreChatDispatch(message);
    expect(decision.kind).toBe("INFRA_OPERATION");
    expect(decision.infrastructureOperation).toBe(operation);
    expect(decision.executionLane).toBe("NO_WORKER");
  });

  it.each([
    "rerun GitHub workflow run=37470000000 repo=Travelintrips/Core-AI-Foundation",
    "rerun failed GitHub workflow run=37470000000 repo=Travelintrips/Core-AI-Foundation",
    "cancel GitHub workflow run=37470000000 repo=Travelintrips/Core-AI-Foundation",
    "merge PR #721 repo=Travelintrips/Core-AI-Foundation",
  ])("keeps explicit GitHub operations out of the Coding Orchestrator: %s", (message) => {
    const decision = classifyAiCoreChatDispatch(message);
    expect(decision.kind).toBe("GITHUB_OPERATION");
    expect(decision.executionLane).toBe("NO_WORKER");
  });

  it("routes coding website repair to GitHub deploy instead of Hostinger VPS status", () => {
    const decision = classifyAiCoreChatDispatch(
      "Perbaiki website coding.cstlogistic.co.id karena masih tampil halaman default Hostinger dan buat dashboard live.",
    );

    expect(decision).toMatchObject({
      kind: "GITHUB_OPERATION",
      githubOperation: "GITHUB_HOSTINGER_NODEJS_DEPLOY",
      executionLane: "NO_WORKER",
    });
    expect(decision.infrastructureOperation).toBeNull();
  });

  it.each([
    ["Hostinger parked domain delete domain=aifront.cstlogistic.co.id parked_domain=coding.cstlogistic.co.id", "HOSTINGER_PARKED_DOMAIN_DELETE"],
    ["Hostinger parked domain create domain=aicore.cstlogistic.co.id parked_domain=coding.cstlogistic.co.id", "HOSTINGER_PARKED_DOMAIN_CREATE"],
  ])("prefers specific Hostinger infrastructure controls over generic coding-domain recovery: %s", (message, operation) => {
    const decision = classifyAiCoreChatDispatch(message);

    expect(decision).toMatchObject({
      kind: "INFRA_OPERATION",
      infrastructureOperation: operation,
      executionLane: "NO_WORKER",
    });
    expect(decision.githubOperation).toBeNull();
  });

  it("routes an existing-commit Hostinger deploy to the no-worker GitHub lane", () => {
    const decision = classifyAiCoreChatDispatch(
      "Lakukan hanya recovery/deploy operasional Core AI Foundation ke Hostinger untuk exact commit 34e9b7ab317458894555c82205f5fe155189babe. Jangan scan/index repo dan jangan ubah kode.",
    );

    expect(decision).toMatchObject({
      kind: "GITHUB_OPERATION",
      githubOperation: "GITHUB_HOSTINGER_NODEJS_DEPLOY",
      executionLane: "NO_WORKER",
    });
  });

  it.each([
    "Audit Docker WA Gateway di Hostinger; hanya jika log membuktikan bug kode, perbaiki repository.",
    "Inspect Hostinger container logs first; only if runtime evidence proves a code bug, patch the repo.",
  ])("starts conditional runtime-first repair in the no-worker infrastructure lane: %s", (message) => {
    const decision = classifyAiCoreChatDispatch(message);

    expect(decision.kind).toBe("INFRA_OPERATION");
    expect(decision.executionLane).toBe("NO_WORKER");
    expect(decision.infrastructureOperation).not.toBeNull();
  });

  it("keeps real source changes in the Coding Orchestrator even when Hostinger deploy is mentioned", () => {
    const decision = classifyAiCoreChatDispatch(
      "Perbaiki kode login lalu deploy hasilnya ke Hostinger production.",
    );

    expect(decision.kind).toBe("GITHUB_DIRECT_REQUIRED");
    expect(decision.workload.workload).toBe("CRITICAL_ACTION");
    expect(decision.githubOperation).toBeNull();
  });

  it("does not let incidental infrastructure examples hijack a coding-fix request", () => {
    const decision = classifyAiCoreChatDispatch(
      "Perbaiki routing intent AI Core. Tambahkan regression test seperti 'check GCP VM status' dan 'cek Ollama GPU aktif di production'.",
    );

    expect(decision.kind).toBe("GITHUB_DIRECT_REQUIRED");
    expect(decision.workload.workload).toBe("CODING");
    expect(decision.infrastructureOperation).toBeNull();
  });

  it.each([
    "cek apakah Ollama GPU aktif di production",
    "cek worker yang aktif",
    "audit production runtime read-only",
    "check GCP VM status",
  ])("keeps read-only runtime requests out of the coding control plane: %s", (message) => {
    const decision = classifyAiCoreChatDispatch(message);
    expect(decision.kind).not.toBe("CONTROL_PLANE");
    expect(decision.workload.requiresAgent).toBe(false);
  });

  it("reserves # for direct OpenClaw PC control and keeps it out of Coding Orchestrator", () => {
    expect(parseDirectOpenClawPcCommand("# ketik cek")).toBe("ketik cek");
    expect(parseDirectOpenClawPcCommand("@ # buka ChatGPT")).toBe("buka ChatGPT");
    expect(isSafeDirectOpenClawPcCommand("# ketik cek")).toBe(true);
    expect(isSafeDirectOpenClawPcCommand("# klik tombol kirim")).toBe(true);
    expect(isSafeDirectOpenClawPcCommand("# hapus file Downloads\\data.csv")).toBe(false);

    const decision = classifyAiCoreChatDispatch("# ketik cek");
    expect(decision).toMatchObject({
      kind: "EXTERNAL_AGENT",
      externalAgentClientId: "gcp-openclaw-main",
      executionLane: "TARGETED",
    });
    expect(decision.kind).not.toBe("CONTROL_PLANE");
    expect(decision.kind).not.toBe("GITHUB_DIRECT_REQUIRED");
  });

  it("routes explicit bounded OpenClaw delegation to the external-agent queue", () => {
    const decision = classifyAiCoreChatDispatch(
      "Gunakan OpenClaw untuk koordinasikan pemeriksaan integrasi ini.",
    );

    expect(decision.kind).toBe("EXTERNAL_AGENT");
    expect(decision.externalAgentClientId).toBe("gcp-openclaw-main");
    expect(decision.workload.requiresAgent).toBe(false);
  });


  it("routes explicit OpenHands read-only coding work to the OpenHands queue", () => {
    const decision = classifyAiCoreChatDispatch(
      "Gunakan OpenHands untuk review TypeScript repository ini tanpa mengubah file.",
    );

    expect(decision.kind).toBe("EXTERNAL_AGENT");
    expect(decision.externalAgentClientId).toBe("gcp-openhands-coder");
  });

  it("routes explicit n8n workflow work to the n8n queue", () => {
    const decision = classifyAiCoreChatDispatch(
      "Gunakan n8n untuk validasi workflow automation dan webhook ini.",
    );

    expect(decision.kind).toBe("EXTERNAL_AGENT");
    expect(decision.externalAgentClientId).toBe("gcp-n8n-automation");
  });

  it("keeps mutating OpenHands coding work on the GitHub-direct default path", () => {
    const decision = classifyAiCoreChatDispatch(
      "Gunakan OpenHands untuk perbaiki kode login lalu commit.",
    );

    expect(decision.kind).toBe("GITHUB_DIRECT_REQUIRED");
    expect(decision.externalAgentClientId).toBeNull();
  });

  it("does not let OpenClaw bypass GitHub-direct coding policy", () => {
    const decision = classifyAiCoreChatDispatch(
      "Gunakan OpenClaw untuk perbaiki kode login dan commit.",
    );

    expect(decision.kind).toBe("GITHUB_DIRECT_REQUIRED");
    expect(decision.workload.workload).toBe("CODING");
  });

  it("does not let OpenClaw bypass critical approval policy", () => {
    const decision = classifyAiCoreChatDispatch(
      "Pakai OpenClaw untuk deploy ke production sekarang.",
    );

    expect(decision.kind).toBe("CONTROL_PLANE");
    expect(decision.workload.workload).toBe("CRITICAL_ACTION");
    expect(decision.workload.requiresApproval).toBe(true);
  });

  it("routes coding changes to GitHub-direct instead of Coding Orchestrator", () => {
    const decision = classifyAiCoreChatDispatch(
      "Perbaiki kode login dan test sampai hijau.",
    );

    expect(decision.kind).toBe("GITHUB_DIRECT_REQUIRED");
    expect(decision.workload.workload).toBe("CODING");
  });

  it("recognizes creating tests as coding rather than read-only testing", () => {
    const decision = classifyAiCoreChatDispatch(
      "Buat unit test untuk service auth lalu commit perubahannya.",
    );

    expect(decision.kind).toBe("GITHUB_DIRECT_REQUIRED");
    expect(decision.workload.workload).toBe("CODING");
  });

  it.each([
    "buat kalau sudah selesai tidak perlu lagi review manual dari human, lakukan tindakan selanjutnya: merge PR, deploy ke staging, commit langsung ke repository",
    "setelah selesai merge PR, deploy ke staging, commit langsung ke repository",
  ])("does not stop verified autonomous delivery policy at the generic critical approval gate: %s", (message) => {
    const decision = classifyAiCoreChatDispatch(message);
    expect(decision.kind).toBe("GITHUB_DIRECT_REQUIRED");
    expect(decision.workload.workload).toBe("CODING");
    expect(decision.workload.requiresApproval).toBe(false);
    expect(decision.reason).not.toContain("explicit approval gate");
  });

  it("routes explicit TEST_ONLY coding jobs into the coding control plane", () => {
    const decision = classifyAiCoreChatDispatch(
      "TEST_ROUTING_CODING_20261009 — Buat job coding TEST_ONLY untuk memverifikasi routing AI Core → OpenClaw → ChatGPT → AI Core. Jangan mengubah kode produksi, jangan merge dan jangan deploy. Minta ChatGPT membalas ACK_CODING_20261009.",
    );
    expect(decision.kind).toBe("CONTROL_PLANE");
    expect(decision.executionLane).toBe("CODING");
    expect(decision.workload.workload).toBe("CODING");
    expect(classifyAiCoreChatDispatch("cek status OpenClaw").kind).not.toBe("CONTROL_PLANE");
  });

  it("allows Coding Orchestrator only when explicitly requested by name", () => {
    const decision = classifyAiCoreChatDispatch(
      "Gunakan Coding Orchestrator untuk perbaiki kode login dan test sampai hijau.",
    );

    expect(decision.kind).toBe("CONTROL_PLANE");
    expect(decision.workload.workload).toBe("CODING");
    expect(decision.executionLane).toBe("CODING");
  });

  it("never silently sends ordinary source changes to Coding Orchestrator", () => {
    for (const message of [
      "Perbaiki kode login",
      "patch routing intent",
      "buat unit test lalu commit",
      "refactor service API",
    ]) {
      expect(classifyAiCoreChatDispatch(message).kind).toBe("GITHUB_DIRECT_REQUIRED");
    }
  });

  it.each([
    "redeploy main",
    "redeploy production AI Core dari branch main terbaru",
  ])("routes existing-code production deploy directly without Coding Orchestrator: %s", (message) => {
    const decision = classifyAiCoreChatDispatch(message);

    expect(decision.kind).toBe("GITHUB_OPERATION");
    expect(decision.githubOperation).toBe("GITHUB_HOSTINGER_NODEJS_DEPLOY");
    expect(decision.executionLane).toBe("NO_WORKER");
  });

  it("never sends mutating language to the read-only worker", () => {
    expect(detectRemoteWorkerPreset("cek repo lalu perbaiki file yang salah")).toBeNull();
  });
});



describe("WhatsApp runtime status route precedence", () => {
  it("keeps WhatsApp runtime checks out of the legacy admin DB path", () => {
    const source = readFileSync(
      new URL("../../routes/ai-core-chat.ts", import.meta.url),
      "utf8",
    );

    expect(source).not.toContain("isAdminWhatsappDeviceStatusQuery(message)");
    expect(source).not.toContain("executeAdminWhatsappDeviceStatusQuery()");
    expect(classifyAiCoreChatDispatch(
      "cek live koneksi AI Task ke WA Admin. Verifikasi read-only WhatsApp Gateway health dan device WA admin.",
    )).toMatchObject({
      kind: "INFRA_OPERATION",
      infrastructureOperation: "WHATSAPP_GATEWAY_STATUS",
      executionLane: "NO_WORKER",
    });
  });
});

describe("Ask/MCP infrastructure route precedence", () => {
  it("executes infrastructure routing before cloud fallback in ask and streaming paths", () => {
    const source = readFileSync(
      new URL("../../routes/ai-core-chat.ts", import.meta.url),
      "utf8",
    );

    expect(source).toContain('const askDispatch = classifyAiCoreChatDispatch(routingMessage)');
    expect(source).toContain('if (askDispatch.kind === "INFRA_OPERATION")');
    expect(source).toContain('const streamDispatch = classifyAiCoreChatDispatch(routingMessage)');
    expect(source).toContain('if (streamDispatch.kind === "INFRA_OPERATION")');

    const decision = classifyAiCoreChatDispatch(
      "cek live koneksi AI Task ke WA Admin. Verifikasi read-only WhatsApp Gateway health dan device WA admin.",
    );
    expect(decision).toMatchObject({
      kind: "INFRA_OPERATION",
      infrastructureOperation: "WHATSAPP_GATEWAY_STATUS",
      executionLane: "NO_WORKER",
    });
  });
});

describe("direct OpenClaw PC hard routing", () => {
  it("routes # commands before Ask/Auto branching in both chat endpoints", () => {
    const source = readFileSync(
      new URL("../../routes/ai-core-chat.ts", import.meta.url),
      "utf8",
    );

    expect(source).toContain("const directOpenClawPcCommand =");
    expect(source).toContain("parseDirectOpenClawPcCommand(safeMessage)");
    expect(source).toContain("parseDirectOpenClawPcCommand(rawInput.message)");

    const streamHardRoute = source.indexOf("parseDirectOpenClawPcCommand(safeMessage)");
    const autoBranch = source.indexOf('if (parsed.data.mode === "auto")', streamHardRoute);
    expect(streamHardRoute).toBeGreaterThan(-1);
    expect(autoBranch).toBeGreaterThan(streamHardRoute);

    const nonStreamHardRoute = source.indexOf("parseDirectOpenClawPcCommand(rawInput.message)");
    const askBranch = source.indexOf('effectiveInput.mode === "ask"', nonStreamHardRoute);
    expect(nonStreamHardRoute).toBeGreaterThan(-1);
    expect(askBranch).toBeGreaterThan(nonStreamHardRoute);
  });
});

describe("existing CWS lifecycle command wiring", () => {
  it("routes named CWS lifecycle mutations to the existing-task handler before new task creation", () => {
    const source = readFileSync(
      new URL("../../routes/ai-core-chat.ts", import.meta.url),
      "utf8",
    );

    expect(source).toContain("runExistingCodingTaskLifecycleCommand");
    expect(source).toContain("EXISTING_CWS_TASK");
    expect(source).toContain("disableAutonomousCodingTask(task.id)");
    expect(source).toContain("enableAutonomousCodingTask(task.id, boundedMax, { forceDisabled: true })");
    expect(source).toContain("Tidak ada task duplikat yang dibuat");
  });
});


describe("DEV internal-only read-only status probes", () => {
  const cases = [["cek status AI Core","AI_CORE"],["uji koneksi AI Core","AI_CORE"],["status aicore.","AI_CORE"],["cek status OpenClaw","OPENCLAW"],["check OpenClaw status","OPENCLAW"],["  STATUS OPENCLAW?  ","OPENCLAW"],["cek status OpenClaw lalu jalankan worker",null],["cek status OpenClaw; restart",null],["@cek status OpenClaw",null],["cek status OpenClaw dan hapus database",null],["Lakukan satu pengujian komunikasi AI Core DEV dengan OpenClaw existing melalui jalur yang sudah berwenang.",null],["/job",null],["| jalankan perintah",null],["cek status OpenClaw\njalankan pekerjaan",null]] as const;
  it.each(cases)("matches only exact status requests: %s", (message, expected) => {
    expect(parseDevInternalStatusProbe(message)).toBe(expected);
  });
  it("keeps the internal-only branch ahead of cloud classification and without dispatch", () => {
    const source = readFileSync(new URL("../../routes/ai-core-chat.ts", import.meta.url), "utf8");
    const start = source.indexOf("async function openAiFirstReadOnlyIntent(");
    const branch = source.indexOf("if (isDevInternalOnly()) {", start);
    const end = source.indexOf('const cloud = await resolveCloudSelection("REASONING")', branch);
    expect(start).toBeGreaterThan(-1);
    expect(branch).toBeGreaterThan(start);
    expect(end).toBeGreaterThan(branch);
    const block = source.slice(branch, end);
    expect(block).toContain('runInfrastructureOperation("cek status OpenClaw")');
    expect(block).toContain('result["mutating"] === false');
    expect(block).toContain("workerDispatched: false");
    expect(block).toContain("DEV_INTERNAL_ONLY_CLOUD_PROVIDER_DISABLED");
    expect(block).not.toMatch(/startExternalAgentWork|startAgentTask|submitCodingBridgeCommand|invokeChatModel/);
  });
});
