import { afterEach, describe, expect, it, vi } from "vitest";

const execFileMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({
  execFile: (...args: unknown[]) => execFileMock(...args),
}));

vi.mock("../aiAuditService.js", () => ({
  logAudit: vi.fn().mockResolvedValue(undefined),
}));

import {
  detectAiCoreInfrastructureOperation,
  executeAiCoreInfrastructureOperation,
} from "../aiCoreInfrastructureControlService.js";

describe("AI Core mutation routing guard", () => {
  it.each([
    "Implementasikan SSH OpenClaw di Hostinger dan verifikasi status",
    "Perbaiki command router AI Core untuk OpenClaw Hostinger",
    "Buatkan integrasi terminal SSH OpenClaw Hostinger",
    "Fix OpenClaw executor on VPS and check status",
  ])("does not downgrade implementation to a status operation: %s", (message) => {
    expect(detectAiCoreInfrastructureOperation(message)).toBeNull();
  });

  it.each([
    "Cek dan perbaiki router AI Core yang salah arah ke OpenClaw status",
    "Cek dan benahi integrasi OpenClaw di Hostinger sampai berfungsi",
    "Periksa lalu perbaiki MCP routing agent yang salah",
    "Cek dan repair executor OpenClaw VPS, bukan hanya status",
  ])("keeps inspect-and-repair requests on execution routing: %s", (message) => {
    expect(detectAiCoreInfrastructureOperation(message)).toBeNull();
  });

  it.each([
    "Audit read-only: jelaskan status routing command, MCP, OpenClaw dan guard persetujuan. Jangan ubah apapun.",
    "Audit router AI Core: mengapa perintah coding dialihkan ke agent status?",
    "Cek kebijakan izin dan approval OpenClaw executor",
  ])("does not downgrade policy and routing audits to agent registry: %s", (message) => {
    expect(detectAiCoreInfrastructureOperation(message)).toBeNull();
  });

  it("preserves a genuine read-only agent status request", () => {
    expect(detectAiCoreInfrastructureOperation("cek status OpenClaw Hostinger")).toBe("EXTERNAL_AGENT_STATUS");
  });
});

describe("OpenClaw execution request intent regression", () => {
  it.each([
    "Minta bantuan OpenClaw Hostinger untuk memasang markdown global ChatGPT, lalu cek status",
    "Implementasikan SSH OpenClaw Hostinger dan verifikasi status",
    "Perbaiki command router OpenClaw Hostinger",
    "Siapkan instruksi global ChatGPT melalui OpenClaw VPS",
  ])("routes implementation to execution handling, not status: %s", (message) => {
    expect(detectAiCoreInfrastructureOperation(message)).toBeNull();
  });
  it("retains the explicit bounded Hostinger SSH public-key attachment route", () => {
    expect(detectAiCoreInfrastructureOperation(
      "Hostinger pasang SSH public key key=ssh-ed25519-AAAA",
    )).toBe("HOSTINGER_SSH_PUBLIC_KEY_ATTACH");
  });
  it("retains genuine read-only OpenClaw status checks", () => {
    expect(detectAiCoreInfrastructureOperation("cek status OpenClaw Hostinger")).toBe("EXTERNAL_AGENT_STATUS");
  });
});

describe("AI Core deployment verification routing", () => {
  it.each([
    "Cek deployment production AI Core terakhir untuk commit a5241bf dan status route OpenClaw mutation serta bukti E2E",
    "Cek status deployment AI Core ke OpenClaw apakah patch sudah live",
    "Verifikasi patch routing AI Core OpenClaw di produksi",
  ])("does not replace deployment verification with agent registry: %s", (message) => {
    expect(detectAiCoreInfrastructureOperation(message)).toBeNull();
  });
});

describe("AI Core Hostinger infrastructure control", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    execFileMock.mockReset();
  });

  it.each([
    ["Hostinger list docker projects", "HOSTINGER_DOCKER_LIST"],
    ["Hostinger cek SSH public key VPS", "HOSTINGER_SSH_PUBLIC_KEY_LIST"],
    ["Hostinger diagnostik fingerprint SSH private key runtime", "HOSTINGER_SSH_AUTH_DIAGNOSTIC"],
    ["Hostinger cek logs docker project=myapp", "HOSTINGER_DOCKER_LOGS"],
    ["Hostinger logs docker project=ai-core-workers directory=/opt/core-ai-workers/deploy/ai-workers", "HOSTINGER_DOCKER_LOGS"],
    ["Hostinger deploy docker project=myapp content=https://example.test/docker-compose.yml", "HOSTINGER_DOCKER_DEPLOY"],
    ["Hostinger update environment docker project=myapp content=https://example.test/docker-compose.yml env=A=2", "HOSTINGER_DOCKER_DEPLOY"],
    ["Hostinger masukkan secret project=myapp key=OPENAI_API_KEY value=secret-value", "HOSTINGER_DOCKER_ENV_SET"],
    ["Hostinger set env project=myapp env=API_KEY=secret-value", "HOSTINGER_DOCKER_ENV_SET"],
    ["Hostinger buat DNS record domain=example.com name=@ type=TXT content=\"hello world\"", "HOSTINGER_DNS_RECORD_CREATE"],
    ["Hostinger update DNS record domain=example.com name=www type=CNAME content=app.example.com", "HOSTINGER_DNS_RECORD_UPDATE"],
    ["Hostinger hapus DNS record domain=example.com name=old type=A", "HOSTINGER_DNS_RECORD_DELETE"],
    ["Hostinger stop docker project=myapp", "HOSTINGER_DOCKER_STOP"],
    ["Hostinger buat subdomain domain=example.com subdomain=api target=203.0.113.10", "HOSTINGER_DNS_SUBDOMAIN_CREATE"],
    ["Hostinger buat hosting subdomain username=user123 domain=example.com subdomain=api", "HOSTINGER_SUBDOMAIN_CREATE"],
    ["Hostinger hapus hosting subdomain username=user123 domain=example.com subdomain=api", "HOSTINGER_SUBDOMAIN_DELETE"],
    ["Hostinger cek dns subdomain domain=example.com", "HOSTINGER_DNS_LIST"],
    ["Hostinger cek DNS domain=example.com read-only, jangan update DNS record", "HOSTINGER_DNS_LIST"],
    ["Hostinger audit DNS zone domain=example.com, do not delete records", "HOSTINGER_DNS_LIST"],
    ["Hostinger list subdomain domain=example.com", "HOSTINGER_SUBDOMAIN_LIST"],
    ["Hostinger list subdomains domain=example.com", "HOSTINGER_SUBDOMAIN_LIST"],
    ["Hostinger list parked domains domain=example.com", "HOSTINGER_PARKED_DOMAIN_LIST"],
    ["Hostinger hapus parked domain domain=example.com parked_domain=alias.example.com", "HOSTINGER_PARKED_DOMAIN_DELETE"],
    ["Hostinger cek domain tersedia name=mybrand tlds=com|net", "HOSTINGER_DOMAIN_AVAILABILITY"],
    ["Hostinger cari hosting username dan hosting domain", "HOSTINGER_HOSTING_DISCOVERY"],
    ["Hostinger deploy coding.cstlogistic.co.id static dashboard", "HOSTINGER_CODING_STATIC_DEPLOY"],
    ["Hostinger pasang SSH public key key=ssh-ed25519-AAAA", "HOSTINGER_SSH_PUBLIC_KEY_ATTACH"],
    ["Deploy AI Workers VPS commit a1939541ae36e1b1702172a62e85a84361f55473 dan jalankan installer", "HOSTINGER_AI_WORKERS_DEPLOY"],
    ["Hostinger redeploy worker stack OpenClaw ke commit a1939541ae36e1b1702172a62e85a84361f55473", "HOSTINGER_AI_WORKERS_DEPLOY"],
    ["Deploy AI Workers VPS commit a1939541ae36e1b1702172a62e85a84361f55473. Setelah selesai verifikasi OpenClaw auth profile aktif.", "HOSTINGER_AI_WORKERS_DEPLOY"],
    ["Cek error OpenClaw HTTP 400 provider rejected payload schema", "EXTERNAL_AGENT_DIAGNOSTIC"],
    ["Telusuri OpenClaw error.message error.type error.code error.param", "EXTERNAL_AGENT_DIAGNOSTIC"],
    ["Cek status OpenClaw registry aktif", "EXTERNAL_AGENT_STATUS"],
  ])("detects %s", (message, expected) => {
    expect(detectAiCoreInfrastructureOperation(message)).toBe(expected);
  });

  it.each([
    ["GCP cek status konfigurasi GCP Billing Export", null],
    ["GCP check BigQuery billing export status", null],
    ["Google Cloud cek biaya dan usage cost Workspace", null],
    ["GCP cek tagihan bulanan", null],
  ])("does not route billing intent into Compute VM operations for %s", (message, expected) => {
    expect(detectAiCoreInfrastructureOperation(message)).toBe(expected);
  });

  it.each([
    ["GCP start VM because status terakhir TERMINATED", "GCP_VM_START"],
    ["Google Cloud nyalakan ollama vm, status sekarang TERMINATED", "GCP_VM_START"],
    ["GCP restart VM setelah cek status", "GCP_VM_RESTART"],
    ["GCP stop VM setelah check status", "GCP_VM_STOP"],
    ["GCP cek status VM, jangan start", "GCP_VM_STATUS"],
    ["GCP read-only check status VM; jangan restart", "GCP_VM_STATUS"],
    ["GCP start VM karena TERMINATED. Jangan restart/reset.", "GCP_VM_START"],
    ["GCP nyalakan VM, jangan reboot", "GCP_VM_START"],
    ["GCP restart VM, jangan stop", "GCP_VM_RESTART"],
    ["GCP stop VM, jangan restart", "GCP_VM_STOP"],
    ["GCP cek status VM, jangan start VM", "GCP_VM_STATUS"],
  ])("routes GCP action intent correctly for %s", (message, expected) => {
    expect(detectAiCoreInfrastructureOperation(message)).toBe(expected);
  });

  it.each([
    [
      "cek konfigurasi runtime aktual AI Core tanpa melakukan perubahan. service utama berjalan di Hostinger atau GCloud, dan apakah worker GCloud auto-start saat ada job lalu auto-stop setelah idle?",
      "HOSTINGER_VPS_STATUS",
    ],
    [
      "Hostinger read-only audit VPS: cek apakah service auto-start/auto-stop; do not make changes",
      "HOSTINGER_VPS_STATUS",
    ],
    [
      "GCP audit worker read-only, verifikasi auto-start dan auto-stop tanpa melakukan perubahan",
      "GCP_VM_STATUS",
    ],
    [
      "Hostinger cek docker project=myapp read-only; lihat apakah container restart otomatis, jangan ubah apa pun",
      "HOSTINGER_DOCKER_STATUS",
    ],
    [
      "Hostinger cek status docker project=ai-core-services directory=/opt/ai-core-services read-only; jangan deploy/restart/ubah env",
      "HOSTINGER_DOCKER_STATUS",
    ],
  ])("fails closed for explicit read-only infrastructure inspection: %s", (message, expected) => {
    expect(detectAiCoreInfrastructureOperation(message)).toBe(expected);
  });

  it.each([
    ["Hostinger install git di VPS untuk AI Workers", "HOSTINGER_VPS_BOOTSTRAP_GIT"],
    ["Hostinger nyalakan VPS sekarang", "HOSTINGER_VPS_START"],
    ["Hostinger matikan VPS sekarang", "HOSTINGER_VPS_STOP"],
    ["GCP start VM sekarang", "GCP_VM_START"],
    ["GCP stop VM sekarang", "GCP_VM_STOP"],
  ])("still allows explicit mutating infrastructure commands: %s", (message, expected) => {
    expect(detectAiCoreInfrastructureOperation(message)).toBe(expected);
  });

  it("bootstraps git over the existing Hostinger SSH profile without exposing credentials", async () => {
    const stdinEnd = vi.fn();
    execFileMock.mockImplementation((...args: unknown[]) => {
      const callback = args[3] as (error: Error | null, stdout: string, stderr: string) => void;
      callback(
        null,
        "HOSTINGER_GIT_BOOTSTRAP_OK\ngit version 2.43.0\nGNU bash, version 5.2.21\nDocker version 27.0.0",
        "",
      );
      return { stdin: { end: stdinEnd } };
    });

    const result = await executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_VPS_BOOTSTRAP_GIT",
      message: "Hostinger install git di VPS untuk AI Workers",
      env: {
        HOSTINGER_API_TOKEN: "token",
        AI_WORKERS_SSH_HOST: "198.51.100.20",
        AI_WORKERS_SSH_USER: "root",
        AI_WORKERS_SSH_PORT: "22",
        AI_WORKERS_SSH_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nTEST-BOOTSTRAP\n-----END PRIVATE KEY-----",
      },
    });

    expect(result.operation).toBe("HOSTINGER_VPS_BOOTSTRAP_GIT");
    expect(result.mutating).toBe(true);
    expect(result.data).toMatchObject({
      transport: "ssh",
      host: "198.51.100.20",
      user: "root",
      port: 22,
      installed: true,
    });
    const args = execFileMock.mock.calls[0] as unknown[];
    const sshArgs = args[1] as string[];
    const command = sshArgs.at(-1) ?? "";
    expect(command).toContain("apt-get install -y git");
    expect(command).toContain("dnf install -y git");
    expect(command).toContain("yum install -y git");
    expect(command).toContain("apk add --no-cache git");
    expect(command).toContain("docker --version");
    expect(JSON.stringify(result)).not.toContain("TEST-BOOTSTRAP");
    expect(stdinEnd).toHaveBeenCalledWith(undefined);
  });

  it("deploys the AI Workers stack over SSH without trying to start an already-running VPS", async () => {
    const stdinEnd = vi.fn();
    execFileMock.mockImplementation((...args: unknown[]) => {
      const callback = args[3] as (error: Error | null, stdout: string, stderr: string) => void;
      callback(null, "AI_WORKERS_DEPLOY_OK commit=a1939541ae36e1b1702172a62e85a84361f55473", "");
      return { stdin: { end: stdinEnd } };
    });

    const result = await executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_AI_WORKERS_DEPLOY",
      message: "Deploy AI Workers VPS commit a1939541ae36e1b1702172a62e85a84361f55473 dan jalankan installer",
      env: {
        HOSTINGER_API_TOKEN: "token",
        HOSTINGER_SSH_HOST: "203.0.113.10",
        HOSTINGER_SSH_USER: "root",
        HOSTINGER_SSH_PORT: "22",
        HOSTINGER_SSH_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----",
        AI_WORKERS_DEPLOY_PATH: "/opt/core-ai-workers",
        AI_WORKERS_REMOTE_ENV_FILE: "/etc/ai-core/ai-workers.env",
      },
    });

    expect(result.operation).toBe("HOSTINGER_AI_WORKERS_DEPLOY");
    expect(result.mutating).toBe(true);
    expect(result.data).toMatchObject({
      transport: "ssh",
      host: "203.0.113.10",
      target: "a1939541ae36e1b1702172a62e85a84361f55473",
      deployed: true,
    });
    expect(execFileMock).toHaveBeenCalledTimes(1);
    const args = execFileMock.mock.calls[0] as unknown[];
    const sshArgs = args[1] as string[];
    const command = sshArgs.at(-1) ?? "";
    expect(command).toContain("scripts/install-ai-workers.sh");
    expect(command).toContain("scripts/ai-workers-healthcheck.sh");
    expect(command).toContain("git -C");
    expect(command).not.toContain("/start");
    expect(stdinEnd).toHaveBeenCalledWith(undefined);
  });

  it("uses the isolated /opt/core-ai-workers path by default and adds deploy preflight checks", async () => {
    const stdinEnd = vi.fn();
    execFileMock.mockImplementation((...args: unknown[]) => {
      const callback = args[3] as (error: Error | null, stdout: string, stderr: string) => void;
      callback(null, "AI_WORKERS_DEPLOY_OK commit=100a7f0b8957628441589aae004a7be0049fd91a", "");
      return { stdin: { end: stdinEnd } };
    });

    const result = await executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_AI_WORKERS_DEPLOY",
      message: "Deploy AI Workers VPS commit 100a7f0b8957628441589aae004a7be0049fd91a",
      env: {
        HOSTINGER_API_TOKEN: "token",
        AI_WORKERS_SSH_HOST: "198.51.100.20",
        AI_WORKERS_SSH_USER: "root",
        AI_WORKERS_SSH_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----",
        AI_WORKERS_REMOTE_ENV_FILE: "/etc/ai-core/ai-workers.env",
      },
    });

    expect(result.data).toMatchObject({
      directory: "/opt/core-ai-workers",
      envFile: "/etc/ai-core/ai-workers.env",
      deployed: true,
    });
    const args = execFileMock.mock.calls[0] as unknown[];
    const command = (args[1] as string[]).at(-1) ?? "";
    expect(command).toContain("AI_WORKERS_DEPLOY_PRECHECK_FAIL missing=git");
    expect(command).toContain("AI_WORKERS_DEPLOY_PRECHECK_FAIL path_not_git_nonempty=");
    expect(command).toContain("AI_WORKERS_DEPLOY_PRECHECK_FAIL env_file_missing=");
    expect(command).toContain("/opt/core-ai-workers");
    expect(stdinEnd).toHaveBeenCalledWith(undefined);
  });

  it("preserves stdout failure details when Docker warnings are on stderr", async () => {
    const stdinEnd = vi.fn();
    execFileMock.mockImplementation((...args: unknown[]) => {
      const callback = args[3] as (error: Error | null, stdout: string, stderr: string) => void;
      callback(
        new Error("Command failed: ssh"),
        "[ai-workers-health] openclaw=PASS\n[ai-workers-health] ai-core-agent-runtime=FAIL url=https://example.test/health\n",
        "time=warning volume already exists but was not created by Docker Compose\n",
      );
      return { stdin: { end: stdinEnd } };
    });

    const result = await executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_AI_WORKERS_DEPLOY",
      message: "Deploy AI Workers VPS",
      env: {
        HOSTINGER_API_TOKEN: "token",
        AI_WORKERS_SSH_HOST: "198.51.100.20",
        AI_WORKERS_SSH_USER: "root",
        AI_WORKERS_SSH_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----",
      },
    });

    expect(result.data).toMatchObject({
      deployed: false,
      failed: true,
    });
    expect(JSON.stringify(result)).toContain("volume already exists");
    expect(JSON.stringify(result)).toContain("ai-core-agent-runtime=FAIL");
    expect(stdinEnd).toHaveBeenCalledWith(undefined);
  });

  it("returns structured SSH diagnostics when AI Workers deploy fails", async () => {
    const stdinEnd = vi.fn();
    execFileMock.mockImplementation((...args: unknown[]) => {
      const callback = args[3] as (error: Error | null, stdout: string, stderr: string) => void;
      callback(
        new Error("Command failed: ssh"),
        "",
        "AI_WORKERS_DEPLOY_PRECHECK_FAIL env_file_missing=/etc/ai-core/ai-workers.env API_KEY=super-secret",
      );
      return { stdin: { end: stdinEnd } };
    });

    const result = await executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_AI_WORKERS_DEPLOY",
      message: "Deploy AI Workers VPS",
      env: {
        HOSTINGER_API_TOKEN: "token",
        AI_WORKERS_SSH_HOST: "198.51.100.20",
        AI_WORKERS_SSH_USER: "root",
        AI_WORKERS_SSH_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----",
      },
    });

    expect(result.reply).toContain("gagal");
    expect(result.data).toMatchObject({
      deployed: false,
      failed: true,
      stage: "preflight_env_file",
      retryable: false,
      directory: "/opt/core-ai-workers",
      envFile: "/etc/ai-core/ai-workers.env",
    });
    expect(JSON.stringify(result)).toContain("env_file_missing=/etc/ai-core/ai-workers.env");
    expect(JSON.stringify(result)).not.toContain("super-secret");
    expect(JSON.stringify(result)).toContain("[REDACTED]");
    expect(stdinEnd).toHaveBeenCalledWith(undefined);
  });

  it("reuses existing AI Workers deployment SSH configuration when HOSTINGER_SSH_* is absent", async () => {
    const stdinEnd = vi.fn();
    execFileMock.mockImplementation((...args: unknown[]) => {
      const callback = args[3] as (error: Error | null, stdout: string, stderr: string) => void;
      callback(null, "AI_WORKERS_DEPLOY_OK commit=100a7f0b8957628441589aae004a7be0049fd91a", "");
      return { stdin: { end: stdinEnd } };
    });

    const result = await executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_AI_WORKERS_DEPLOY",
      message: "Deploy AI Workers VPS commit 100a7f0b8957628441589aae004a7be0049fd91a",
      env: {
        HOSTINGER_API_TOKEN: "token",
        AI_WORKERS_SSH_HOST: "198.51.100.20",
        AI_WORKERS_SSH_USER: "deployer",
        AI_WORKERS_SSH_PORT: "2222",
        AI_WORKERS_SSH_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nTEST-FALLBACK\n-----END PRIVATE KEY-----",
        AI_WORKERS_DEPLOY_PATH: "/opt/core-ai-workers",
        AI_WORKERS_REMOTE_ENV_FILE: "/etc/ai-core/ai-workers.env",
      },
    });

    expect(result.data).toMatchObject({
      transport: "ssh",
      host: "198.51.100.20",
      user: "deployer",
      port: 2222,
      deployed: true,
    });
    const args = execFileMock.mock.calls[0] as unknown[];
    const sshArgs = args[1] as string[];
    expect(sshArgs).toContain("2222");
    expect(sshArgs).toContain("deployer@198.51.100.20");
    expect(JSON.stringify(result)).not.toContain("TEST-FALLBACK");
    expect(stdinEnd).toHaveBeenCalledWith(undefined);
  });

  it("prefers base64 AI Workers private key over a malformed direct AI Workers key", async () => {
    const stdinEnd = vi.fn();
    execFileMock.mockImplementation((...args: unknown[]) => {
      const callback = args[3] as (error: Error | null, stdout: string, stderr: string) => void;
      callback(null, "AI_WORKERS_DEPLOY_OK commit=100a7f0b8957628441589aae004a7be0049fd91a", "");
      return { stdin: { end: stdinEnd } };
    });

    const validKey = "-----BEGIN OPENSSH PRIVATE KEY-----\nTEST-B64\n-----END OPENSSH PRIVATE KEY-----";
    const result = await executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_AI_WORKERS_DEPLOY",
      message: "Deploy AI Workers VPS commit 100a7f0b8957628441589aae004a7be0049fd91a",
      env: {
        HOSTINGER_API_TOKEN: "token",
        AI_WORKERS_SSH_HOST: "198.51.100.20",
        AI_WORKERS_SSH_USER: "root",
        AI_WORKERS_SSH_PORT: "22",
        AI_WORKERS_SSH_PRIVATE_KEY: "broken-single-line-value",
        AI_WORKERS_SSH_PRIVATE_KEY_B64: Buffer.from(validKey, "utf8").toString("base64"),
      },
    });

    expect(result.data).toMatchObject({
      transport: "ssh",
      host: "198.51.100.20",
      deployed: true,
    });
    expect(JSON.stringify(result)).not.toContain("TEST-B64");
    expect(JSON.stringify(result)).not.toContain("broken-single-line-value");
    expect(stdinEnd).toHaveBeenCalledWith(undefined);
  });

  it("rejects malformed base64 AI Workers private key without exposing the value", async () => {
    await expect(executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_AI_WORKERS_DEPLOY",
      message: "Deploy AI Workers VPS commit 100a7f0b8957628441589aae004a7be0049fd91a",
      env: {
        HOSTINGER_API_TOKEN: "token",
        AI_WORKERS_SSH_HOST: "198.51.100.20",
        AI_WORKERS_SSH_USER: "root",
        AI_WORKERS_SSH_PRIVATE_KEY_B64: Buffer.from("not-a-private-key", "utf8").toString("base64"),
      },
    })).rejects.toThrow("AI_WORKERS_SSH_PRIVATE_KEY_B64 is not a valid base64-encoded private key.");
  });

  it("derives only public key material from configured SSH private key", async () => {
    const stdinEnd = vi.fn();
    execFileMock.mockImplementation((...args: unknown[]) => {
      const callback = args[3] as (error: Error | null, stdout: string, stderr: string) => void;
      callback(null, "ssh-ed25519 AAAATESTPUBLICKEY\n", "");
      return { stdin: { end: stdinEnd } };
    });

    const result = await executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_SSH_AUTH_DIAGNOSTIC",
      message: "Hostinger diagnostik fingerprint SSH private key runtime",
      env: {
        HOSTINGER_API_TOKEN: "token",
        AI_WORKERS_SSH_PRIVATE_KEY_B64: Buffer.from(
          "-----BEGIN OPENSSH PRIVATE KEY-----\nTEST-PRIVATE\n-----END OPENSSH PRIVATE KEY-----",
          "utf8",
        ).toString("base64"),
      },
    });

    expect(result.data).toMatchObject({
      keyType: "ssh-ed25519",
      publicKey: "ssh-ed25519 AAAATESTPUBLICKEY",
      source: "AI_WORKERS_SSH_PRIVATE_KEY_B64",
      privateKeyExposed: false,
    });
    expect(JSON.stringify(result)).not.toContain("TEST-PRIVATE");
    expect(stdinEnd).toHaveBeenCalledWith(undefined);
  });

  it("lists attached Hostinger SSH keys without returning key material", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      data: [{ id: 594837, name: "chatgpt-ai-task-20261006", key: "ssh-ed25519 SECRET" }],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_SSH_PUBLIC_KEY_LIST",
      message: "Hostinger cek SSH public key VPS",
      env: {
        HOSTINGER_API_TOKEN: "token",
        HOSTINGER_VPS_ID: "1792369",
      },
    });

    expect(result.mutating).toBe(false);
    expect((fetchMock.mock.calls[0] as [string, RequestInit])[0]).toBe(
      "https://developers.hostinger.com/api/vps/v1/virtual-machines/1792369/public-keys",
    );
    expect(result.data).toEqual([{ id: 594837, name: "chatgpt-ai-task-20261006" }]);
    expect(JSON.stringify(result)).not.toContain("SECRET");
  });

  it("creates and attaches an SSH public key through the Hostinger API", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        id: 325,
        name: "ai-core-hostinger",
        key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest aicore-hostinger",
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 999, state: "success" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_SSH_PUBLIC_KEY_ATTACH",
      message: 'Hostinger pasang SSH public key name=ai-core-hostinger key="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest aicore-hostinger"',
      env: {
        HOSTINGER_API_TOKEN: "token",
        HOSTINGER_VPS_ID: "1792369",
      },
    });

    expect(result.mutating).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect((fetchMock.mock.calls[0] as [string, RequestInit])[0]).toBe(
      "https://developers.hostinger.com/api/vps/v1/public-keys",
    );
    expect((fetchMock.mock.calls[1] as [string, RequestInit])[0]).toBe(
      "https://developers.hostinger.com/api/vps/v1/public-keys",
    );
    expect(JSON.parse(String((fetchMock.mock.calls[1] as [string, RequestInit])[1].body))).toEqual({
      name: "ai-core-hostinger",
      key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest aicore-hostinger",
    });
    expect((fetchMock.mock.calls[2] as [string, RequestInit])[0]).toBe(
      "https://developers.hostinger.com/api/vps/v1/public-keys/attach/1792369",
    );
    expect(JSON.parse(String((fetchMock.mock.calls[2] as [string, RequestInit])[1].body))).toEqual({
      ids: [325],
    });
    expect(result.data).toMatchObject({
      virtualMachineId: "1792369",
      publicKeyId: 325,
      attached: true,
    });
  });

  it("requires explicit SSH configuration when Docker Manager is unsupported", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({
        message: "[VPS:2044] Currently installed operating system does not support Docker Manager.",
      }), { status: 400 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_DOCKER_STATUS",
      message: "Hostinger cek docker project=aicore status",
      env: {
        HOSTINGER_API_TOKEN: "token",
        HOSTINGER_VPS_ID: "1792369",
      },
    })).rejects.toThrow(
      "SSH fallback requires HOSTINGER_SSH_HOST, HOSTINGER_SSH_USER, and HOSTINGER_SSH_PRIVATE_KEY",
    );
  });

  it("filters Hostinger SSH Docker logs to one service when requested", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({
        message: "[VPS:2044] Currently installed operating system does not support Docker Manager.",
      }), { status: 400 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const stdinEnd = vi.fn();
    execFileMock.mockImplementation((...args: unknown[]) => {
      const callback = args[3] as (error: Error | null, stdout: string, stderr: string) => void;
      callback(null, "openclaw log line", "");
      return { stdin: { end: stdinEnd } };
    });

    const result = await executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_DOCKER_LOGS",
      message: "Hostinger logs docker project=ai-core-workers directory=/opt/core-ai-workers/deploy/ai-workers service=openclaw",
      env: {
        HOSTINGER_API_TOKEN: "token",
        HOSTINGER_VPS_ID: "1792369",
        HOSTINGER_SSH_HOST: "203.0.113.20",
        HOSTINGER_SSH_USER: "root",
        HOSTINGER_SSH_PRIVATE_KEY: "PRIVATE-KEY",
      },
    });

    expect(execFileMock).toHaveBeenCalledTimes(1);
    const sshArgs = execFileMock.mock.calls[0]?.[1] as string[];
    const remoteCommand = sshArgs.at(-1) ?? "";
    expect(remoteCommand).toContain("docker compose -p 'ai-core-workers' logs --tail 200 --no-color 'openclaw'");
    expect(result.data).toMatchObject({
      transport: "ssh",
      project: "ai-core-workers",
      directory: "/opt/core-ai-workers/deploy/ai-workers",
    });
  });

  it("falls back to SSH for Docker deploy on generic Ubuntu VPS without exposing env secrets", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({
        message: "[VPS:2044] Currently installed operating system does not support Docker Manager.",
      }), { status: 400 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const stdinEnd = vi.fn();
    execFileMock.mockImplementation((...args: unknown[]) => {
      const callback = args[3] as (error: Error | null, stdout: string, stderr: string) => void;
      callback(null, "deployed", "");
      return { stdin: { end: stdinEnd } };
    });

    const secret = "ssh-deploy-secret";
    const result = await executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_DOCKER_DEPLOY",
      message: `Hostinger deploy docker project=myapp content="services:
  app:
    image: example/app" env="API_KEY=${secret}"`,
      env: {
        HOSTINGER_API_TOKEN: "token",
        HOSTINGER_VPS_ID: "1792369",
        HOSTINGER_SSH_HOST: "203.0.113.20",
        HOSTINGER_SSH_USER: "root",
        HOSTINGER_SSH_PRIVATE_KEY: "PRIVATE-KEY",
        HOSTINGER_DOCKER_PROJECT_DIR: "/opt/ai-core-services",
      },
    });

    expect(execFileMock).toHaveBeenCalledTimes(1);
    const sshArgs = execFileMock.mock.calls[0]?.[1] as string[];
    const remoteCommand = sshArgs.at(-1) ?? "";
    expect(remoteCommand).toContain("docker compose -p 'myapp' up -d --remove-orphans");
    expect(remoteCommand).not.toContain(secret);
    expect(String(stdinEnd.mock.calls[0]?.[0] ?? "")).not.toContain(secret);
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(result.data).toMatchObject({
      transport: "ssh",
      project: "myapp",
      directory: "/opt/ai-core-services",
      deployed: true,
      environmentApplied: true,
    });
  });

  it("falls back to SSH for Docker env updates and keeps the secret out of command/results", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({
        message: "[VPS:2044] Currently installed operating system does not support Docker Manager.",
      }), { status: 400 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const stdinEnd = vi.fn();
    execFileMock.mockImplementation((...args: unknown[]) => {
      const callback = args[3] as (error: Error | null, stdout: string, stderr: string) => void;
      callback(null, "updated", "");
      return { stdin: { end: stdinEnd } };
    });

    const secret = "ssh-env-secret";
    const result = await executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_DOCKER_ENV_SET",
      message: `Hostinger set env project=myapp key=API_KEY value=${secret}`,
      env: {
        HOSTINGER_API_TOKEN: "token",
        HOSTINGER_VPS_ID: "1792369",
        HOSTINGER_SSH_HOST: "203.0.113.20",
        HOSTINGER_SSH_USER: "root",
        HOSTINGER_SSH_PRIVATE_KEY: "PRIVATE-KEY",
        HOSTINGER_DOCKER_PROJECT_DIR: "/opt/ai-core-services",
      },
    });

    const sshArgs = execFileMock.mock.calls[0]?.[1] as string[];
    const remoteCommand = sshArgs.at(-1) ?? "";
    expect(remoteCommand).toContain("awk -v key='API_KEY'");
    expect(remoteCommand).not.toContain(secret);
    expect(String(stdinEnd.mock.calls[0]?.[0] ?? "")).not.toContain(secret);
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(result.data).toMatchObject({
      transport: "ssh",
      project: "myapp",
      key: "API_KEY",
      value: "[REDACTED]",
      applied: true,
    });
  });

  it("rejects unsafe SSH Docker project names", async () => {
    await expect(executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_DOCKER_DEPLOY",
      message: 'Hostinger deploy docker project="bad/name" content="services: {}"',
      env: {
        HOSTINGER_API_TOKEN: "token",
        HOSTINGER_VPS_ID: "1792369",
      },
    })).rejects.toThrow("Docker project name may contain only letters, numbers, dashes, and underscores.");
  });

  it("rejects invalid env keys before attempting Hostinger or SSH mutation", async () => {
    await expect(executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_DOCKER_ENV_SET",
      message: 'Hostinger set env project=myapp key="BAD-KEY" value=secret',
      env: {
        HOSTINGER_API_TOKEN: "token",
        HOSTINGER_VPS_ID: "1792369",
      },
    })).rejects.toThrow("Hostinger env/secret update requires key=<ENV_NAME>.");
  });

  it("fails closed when SSH Docker project directory is not absolute", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({
        message: "[VPS:2044] Currently installed operating system does not support Docker Manager.",
      }), { status: 400 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_DOCKER_DEPLOY",
      message: 'Hostinger deploy docker project=myapp content="services: {}"',
      env: {
        HOSTINGER_API_TOKEN: "token",
        HOSTINGER_VPS_ID: "1792369",
        HOSTINGER_SSH_HOST: "203.0.113.20",
        HOSTINGER_SSH_USER: "root",
        HOSTINGER_SSH_PRIVATE_KEY: "PRIVATE-KEY",
        HOSTINGER_DOCKER_PROJECT_DIR: "relative/path",
      },
    })).rejects.toThrow(
      "Hostinger SSH Docker fallback requires HOSTINGER_DOCKER_PROJECT_DIR or directory=<absolute-path>.",
    );
  });

  it("auto-discovers the only accessible Docker project when no project is configured", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify([
        { project_name: "aicore" },
      ]), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        project_name: "aicore",
        state: "running",
      }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_DOCKER_STATUS",
      message: "Hostinger cek docker status",
      env: {
        HOSTINGER_API_TOKEN: "token",
        HOSTINGER_VPS_ID: "1792369",
      },
    });

    expect(result.mutating).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((fetchMock.mock.calls[0] as [string, RequestInit])[0]).toBe(
      "https://developers.hostinger.com/api/vps/v1/virtual-machines/1792369/docker",
    );
    expect((fetchMock.mock.calls[1] as [string, RequestInit])[0]).toBe(
      "https://developers.hostinger.com/api/vps/v1/virtual-machines/1792369/docker/aicore",
    );
  });

  it("fails closed when Docker project discovery is ambiguous", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify([
        { project_name: "aicore" },
        { project_name: "n8n" },
      ]), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_DOCKER_STATUS",
      message: "Hostinger cek docker status",
      env: {
        HOSTINGER_API_TOKEN: "token",
        HOSTINGER_VPS_ID: "1792369",
      },
    })).rejects.toThrow(
      "Multiple Hostinger Docker projects are accessible (aicore, n8n). Specify project=<name> or configure HOSTINGER_DOCKER_PROJECT.",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("updates one Docker environment secret without returning its value", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        content: "services:\n  app:\n    image: example/app",
        environment: "EXISTING=1\nAPI_KEY=old",
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ accepted: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_DOCKER_ENV_SET",
      message: "Hostinger masukkan secret project=myapp key=API_KEY value=new-secret",
      env: {
        HOSTINGER_API_TOKEN: "token",
        HOSTINGER_VPS_ID: "1792369",
      },
    });

    expect(result.mutating).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [readUrl, readInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(readUrl).toBe("https://developers.hostinger.com/api/vps/v1/virtual-machines/1792369/docker/myapp");
    expect(readInit.method).toBe("GET");

    const [applyUrl, applyInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(applyUrl).toBe("https://developers.hostinger.com/api/vps/v1/virtual-machines/1792369/docker");
    expect(applyInit.method).toBe("POST");
    expect(JSON.parse(String(applyInit.body))).toEqual({
      project_name: "myapp",
      content: "services:\n  app:\n    image: example/app",
      environment: "EXISTING=1\nAPI_KEY=new-secret",
    });
    expect(JSON.stringify(result)).not.toContain("new-secret");
    expect(result.data).toMatchObject({
      project: "myapp",
      key: "API_KEY",
      value: "[REDACTED]",
      environmentVariableCount: 2,
    });
  });

  it("creates a generic TXT DNS record after validation", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ valid: true }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_DNS_RECORD_CREATE",
      message: 'Hostinger buat DNS record domain=example.com name=@ type=TXT content="hello world" ttl=600',
      env: { HOSTINGER_API_TOKEN: "token" },
    });

    expect(result.mutating).toBe(true);
    expect(JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body))).toEqual({
      overwrite: false,
      zone: [{
        name: "@",
        type: "TXT",
        ttl: 600,
        records: [{ content: "hello world" }],
      }],
    });
  });

  it("falls back from a configured subdomain to the parent Hostinger DNS zone", async () => {
    const fetchMock = vi.fn()
      // Hostinger can validate a subdomain-shaped zone name but reject the PUT
      // because only the parent DNS zone is actually managed.
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: "Request accepted" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: "Not found" }), { status: 404 }))
      // Probe the parent zone, then validate and apply there.
      .mockResolvedValueOnce(new Response(JSON.stringify([{ name: "@", type: "A", ttl: 300, records: [] }]), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: "Request accepted" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: "Request accepted" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_DNS_RECORD_CREATE",
      message: "Hostinger buat DNS record name=_smoke type=TXT content=test ttl=300",
      env: {
        HOSTINGER_API_TOKEN: "token",
        HOSTINGER_HOSTING_DOMAIN: "aicore.cstlogistic.co.id",
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect((fetchMock.mock.calls[0] as [string, RequestInit])[0]).toBe(
      "https://developers.hostinger.com/api/dns/v1/zones/aicore.cstlogistic.co.id/validate",
    );
    expect((fetchMock.mock.calls[2] as [string, RequestInit])[0]).toBe(
      "https://developers.hostinger.com/api/dns/v1/zones/cstlogistic.co.id",
    );
    expect((fetchMock.mock.calls[3] as [string, RequestInit])[0]).toBe(
      "https://developers.hostinger.com/api/dns/v1/zones/cstlogistic.co.id/validate",
    );
    expect(JSON.parse(String((fetchMock.mock.calls[3] as [string, RequestInit])[1].body))).toMatchObject({
      zone: [{ name: "_smoke.aicore", type: "TXT", ttl: 300 }],
    });
    expect((fetchMock.mock.calls[4] as [string, RequestInit])[0]).toBe(
      "https://developers.hostinger.com/api/dns/v1/zones/cstlogistic.co.id",
    );
    expect(result.data).toMatchObject({
      domain: "cstlogistic.co.id",
      requestedDomain: "aicore.cstlogistic.co.id",
      name: "_smoke.aicore",
      type: "TXT",
    });
  });

  it("maps subdomain apex records to the delegated prefix on the parent DNS zone", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: "Not found" }), { status: 404 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([]), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: "Request accepted" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: "Request accepted" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_DNS_RECORD_CREATE",
      message: "Hostinger buat DNS record domain=aicore.cstlogistic.co.id name=@ type=TXT content=test",
      env: { HOSTINGER_API_TOKEN: "token" },
    });

    expect(JSON.parse(String((fetchMock.mock.calls[2] as [string, RequestInit])[1].body))).toMatchObject({
      zone: [{ name: "aicore", type: "TXT" }],
    });
    expect(result.data).toMatchObject({
      domain: "cstlogistic.co.id",
      requestedDomain: "aicore.cstlogistic.co.id",
      name: "aicore",
    });
  });

  it("falls back to the parent DNS zone when Hostinger returns DNS:4005 invalid-domain 422", async () => {
    const invalidZone = JSON.stringify({
      message: "[DNS:4005] Domain name is not valid!",
      correlation_id: "test-correlation",
    });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(invalidZone, { status: 422 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([]), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: "Request accepted" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: "Request accepted" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_DNS_RECORD_CREATE",
      message: "Hostinger buat DNS record name=_smoke type=TXT content=test ttl=300",
      env: {
        HOSTINGER_API_TOKEN: "token",
        HOSTINGER_HOSTING_DOMAIN: "aicore.cstlogistic.co.id",
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect((fetchMock.mock.calls[0] as [string, RequestInit])[0]).toBe(
      "https://developers.hostinger.com/api/dns/v1/zones/aicore.cstlogistic.co.id/validate",
    );
    expect((fetchMock.mock.calls[1] as [string, RequestInit])[0]).toBe(
      "https://developers.hostinger.com/api/dns/v1/zones/cstlogistic.co.id",
    );
    expect((fetchMock.mock.calls[2] as [string, RequestInit])[0]).toBe(
      "https://developers.hostinger.com/api/dns/v1/zones/cstlogistic.co.id/validate",
    );
    expect(JSON.parse(String((fetchMock.mock.calls[2] as [string, RequestInit])[1].body))).toMatchObject({
      zone: [{ name: "_smoke.aicore", type: "TXT", ttl: 300 }],
    });
    expect(result.data).toMatchObject({
      domain: "cstlogistic.co.id",
      requestedDomain: "aicore.cstlogistic.co.id",
      name: "_smoke.aicore",
    });
  });

  it("updates a DNS record with overwrite enabled", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ valid: true }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_DNS_RECORD_UPDATE",
      message: "Hostinger update DNS record domain=example.com name=www type=CNAME content=app.example.com",
      env: { HOSTINGER_API_TOKEN: "token" },
    });

    expect(JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body))).toMatchObject({
      overwrite: true,
      zone: [{ name: "www", type: "CNAME" }],
    });
  });

  it("deletes a generic DNS record by name and type", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: true }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_DNS_RECORD_DELETE",
      message: "Hostinger hapus DNS record domain=example.com name=old type=A",
      env: { HOSTINGER_API_TOKEN: "token" },
    });

    expect(result.mutating).toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://developers.hostinger.com/api/dns/v1/zones/example.com");
    expect(init.method).toBe("DELETE");
    expect(JSON.parse(String(init.body))).toEqual({
      filters: [{ name: "old", type: "A" }],
    });
  });

  it("deploys a Docker Compose project with optional environment", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ accepted: true }), {
        status: 202,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_DOCKER_DEPLOY",
      message: 'Hostinger deploy docker project=myapp content="https://example.test/docker-compose.yml" env="A=1"',
      env: {
        HOSTINGER_API_TOKEN: "token",
        HOSTINGER_VPS_ID: "1792369",
      },
    });

    expect(result.mutating).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://developers.hostinger.com/api/vps/v1/virtual-machines/1792369/docker");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({
      project_name: "myapp",
      content: "https://example.test/docker-compose.yml",
      environment: "A=1",
    });
  });

  it("creates a hosting subdomain through the official endpoint", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: true }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_SUBDOMAIN_CREATE",
      message: "Hostinger buat subdomain username=user123 domain=example.com subdomain=api public=true",
      env: { HOSTINGER_API_TOKEN: "token" },
    });

    expect(result.mutating).toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      "https://developers.hostinger.com/api/hosting/v1/accounts/user123/websites/example.com/subdomains",
    );
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({
      subdomain: "api",
      is_using_public_directory: true,
    });
  });

  it("deletes a hosting subdomain through the official endpoint", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ message: "Request accepted" }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_SUBDOMAIN_DELETE",
      message: "Hostinger hapus hosting subdomain username=user123 domain=example.com subdomain=api",
      env: { HOSTINGER_API_TOKEN: "token" },
    });

    expect(result.mutating).toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      "https://developers.hostinger.com/api/hosting/v1/accounts/user123/websites/example.com/subdomains/api",
    );
    expect(init.method).toBe("DELETE");
    expect(result.data).toMatchObject({
      target: { username: "user123", domain: "example.com" },
      subdomain: "api",
      deleted: true,
    });
  });

  it("deletes a parked-domain alias through the official endpoint", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ message: "Request accepted" }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_PARKED_DOMAIN_DELETE",
      message: "Hostinger hapus parked domain username=user123 domain=example.com parked_domain=alias.example.com",
      env: { HOSTINGER_API_TOKEN: "token" },
    });

    expect(result.mutating).toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      "https://developers.hostinger.com/api/hosting/v1/accounts/user123/websites/example.com/parked-domains/alias.example.com",
    );
    expect(init.method).toBe("DELETE");
    expect(result.data).toMatchObject({
      target: { username: "user123", domain: "example.com" },
      parkedDomain: "alias.example.com",
      deleted: true,
    });
  });

  it("validates then adds a VPS subdomain DNS record without overwriting existing records", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ valid: true }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_DNS_SUBDOMAIN_CREATE",
      message: "Hostinger buat subdomain domain=example.com subdomain=api target=203.0.113.10 ttl=300",
      env: { HOSTINGER_API_TOKEN: "token" },
    });

    expect(result.mutating).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [validateUrl, validateInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(validateUrl).toBe("https://developers.hostinger.com/api/dns/v1/zones/example.com/validate");
    expect(validateInit.method).toBe("POST");
    expect(JSON.parse(String(validateInit.body))).toEqual({
      overwrite: false,
      zone: [{
        name: "api",
        type: "A",
        ttl: 300,
        records: [{ content: "203.0.113.10" }],
      }],
    });
    const [updateUrl, updateInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(updateUrl).toBe("https://developers.hostinger.com/api/dns/v1/zones/example.com");
    expect(updateInit.method).toBe("PUT");
  });

  it("discovers hosting usernames and domains read-only", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({
        data: [
          {
            domain: "example.com",
            username: "u123456789",
            order_id: "order-1",
            website_type: "nodejs",
            is_enabled: true,
            root_directory: "/home/u123456789/domains/example.com/public_html",
          },
        ],
        meta: { total: 1 },
      }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_HOSTING_DISCOVERY",
      message: "Hostinger cari hosting username dan hosting domain",
      env: { HOSTINGER_API_TOKEN: "token" },
    });

    expect(result.mutating).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://developers.hostinger.com/api/hosting/v1/websites");
    expect(init.method).toBe("GET");
    expect(result.data).toMatchObject({
      suggested_configuration: [
        {
          HOSTINGER_HOSTING_USERNAME: "u123456789",
          HOSTINGER_HOSTING_DOMAIN: "example.com",
        },
      ],
    });
  });

  it("resolves a multi-domain hosting target without HOSTINGER_HOSTING_DOMAIN", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify([
        { subdomain: "api", root_directory: "public_html/api" },
      ]), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_SUBDOMAIN_LIST",
      message: "Hostinger cek subdomain domain=sportcenter.travelintrips.co.id",
      env: {
        HOSTINGER_API_TOKEN: "token",
        HOSTINGER_HOSTING_USERNAME: "u684045296",
      },
    });

    expect(result.mutating).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [subdomainUrl, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(subdomainUrl).toBe(
      "https://developers.hostinger.com/api/hosting/v1/accounts/u684045296/websites/sportcenter.travelintrips.co.id/subdomains",
    );
    expect(init.method).toBe("GET");
    expect(result.data).toMatchObject({
      target: {
        username: "u684045296",
        domain: "sportcenter.travelintrips.co.id",
      },
      subdomains: [
        { subdomain: "api", root_directory: "public_html/api" },
      ],
    });
  });

  it("checks domain availability without making a purchase", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ available: true }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await executeAiCoreInfrastructureOperation({
      operation: "HOSTINGER_DOMAIN_AVAILABILITY",
      message: "Hostinger cek domain tersedia name=mybrand tlds=com|net alternatives=true",
      env: { HOSTINGER_API_TOKEN: "token" },
    });

    expect(result.mutating).toBe(false);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://developers.hostinger.com/api/domains/v1/availability");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({
      domain: "mybrand",
      tlds: ["com", "net"],
      with_alternatives: true,
    });
  });
});
