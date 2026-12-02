import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { promisify } from "node:util";
import { logAudit } from "./aiAuditService.js";

const execFileAsync = promisify(execFile);

const MAX_COMMANDS = 6;
const DEFAULT_TIMEOUT_MS = 120_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 180_000;
const DEFAULT_APPROVAL_TTL_MS = 10 * 60_000;
const MAX_APPROVAL_TTL_MS = 15 * 60_000;
const MAX_STDOUT_CHARS = 200_000;
const MAX_STDERR_CHARS = 100_000;

const ALLOWED_SCRIPTS = new Set(["test", "typecheck", "lint", "build"]);
const FORBIDDEN_SHELL_META = /[;&|><\x60\r\n\0]/;

export type PowerShellExecutionStatus =
  | "PREPARED"
  | "APPROVED"
  | "EXECUTING"
  | "COMPLETED"
  | "FAILED"
  | "EXPIRED";

export interface PowerShellCommandResult {
  command: string;
  status: "PASSED" | "FAILED" | "TIMEOUT";
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface PreparedPowerShellExecution {
  approvalId: string;
  taskId: string | null;
  requestedBy: string;
  source: "OLLAMA_TASK";
  modelId: string;
  commands: string[];
  digest: string;
  status: PowerShellExecutionStatus;
  preparedAt: string;
  approvedAt: string | null;
  expiresAt: string;
  executedAt: string | null;
  results: PowerShellCommandResult[];
  progressPercent: number;
  currentStep: string;
  currentCommand: string | null;
  completedCommands: number;
  totalCommands: number;
  lastProgressAt: string;
}

interface ParsedPowerShellCommand {
  display: string;
  script: string;
}

export interface PowerShellExecutorOptions {
  cwd: string;
  timeout: number;
  maxBuffer: number;
  env: NodeJS.ProcessEnv;
}

export type PowerShellExecutor = (
  file: string,
  args: string[],
  options: PowerShellExecutorOptions,
) => Promise<{ stdout?: string; stderr?: string }>;

export class LocalCodingPowerShellError extends Error {
  constructor(
    message: string,
    readonly code:
      | "DISABLED"
      | "INVALID_COMMAND"
      | "NOT_FOUND"
      | "NOT_READY"
      | "EXPIRED"
      | "DIGEST_MISMATCH"
      | "WORKSPACE_INVALID",
  ) {
    super(message);
    this.name = "LocalCodingPowerShellError";
  }
}

const approvals = new Map<string, PreparedPowerShellExecution>();

function envTrue(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes((value ?? "").trim().toLowerCase());
}

function readEnvCaseInsensitive(
  env: NodeJS.ProcessEnv,
  name: string,
): string {
  const direct = env[name];
  if (typeof direct === "string") return direct;

  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === target && typeof value === "string") {
      return value;
    }
  }
  return "";
}

function assertTrustedModeEnabled(env: NodeJS.ProcessEnv = process.env): void {
  assertRuntimeEnabled(env);
  if (!envTrue(env["OLLAMA_WORKER_POWERSHELL_TRUSTED_MODE"])) {
    throw new LocalCodingPowerShellError(
      "Trusted local PowerShell mode is disabled. Set OLLAMA_WORKER_POWERSHELL_TRUSTED_MODE=true explicitly.",
      "DISABLED",
    );
  }
}

function assertRuntimeEnabled(env: NodeJS.ProcessEnv = process.env): void {
  if (!envTrue(env["OLLAMA_WORKER_POWERSHELL_ENABLED"])) {
    throw new LocalCodingPowerShellError(
      "Ollama PowerShell execution is disabled. Set OLLAMA_WORKER_POWERSHELL_ENABLED=true explicitly.",
      "DISABLED",
    );
  }
  if (
    env["NODE_ENV"] === "production" &&
    !envTrue(env["OLLAMA_WORKER_POWERSHELL_ALLOW_PRODUCTION"])
  ) {
    throw new LocalCodingPowerShellError(
      "PowerShell execution is fail-closed in production unless OLLAMA_WORKER_POWERSHELL_ALLOW_PRODUCTION=true.",
      "DISABLED",
    );
  }
}

function safeFilterName(value: string): boolean {
  return (
    /^[@A-Za-z0-9._/*-]+$/.test(value) &&
    !value.includes("..") &&
    value.length <= 160
  );
}

export function parseAllowlistedPowerShellCommand(
  command: unknown,
): ParsedPowerShellCommand | null {
  if (typeof command !== "string") return null;
  const normalized = command.trim().replace(/\s+/g, " ");
  if (!normalized || normalized.length > 300 || FORBIDDEN_SHELL_META.test(normalized)) {
    return null;
  }

  if (normalized === "Get-Location") {
    return { display: normalized, script: "Get-Location" };
  }
  if (normalized === "Get-ChildItem") {
    return { display: normalized, script: "Get-ChildItem" };
  }
  if (normalized === "Get-ChildItem -Name") {
    return { display: normalized, script: "Get-ChildItem -Name" };
  }
  if (
    normalized === "git status --short" ||
    normalized === "git diff --check" ||
    normalized === "git diff --name-only" ||
    normalized === "git rev-parse HEAD" ||
    normalized === "node --version" ||
    normalized === "pnpm --version"
  ) {
    return { display: normalized, script: "& " + normalized };
  }

  const parts = normalized.split(" ");
  if (parts[0] === "pnpm") {
    let script: string | undefined;
    if (parts.length === 2) {
      script = parts[1];
    } else if (parts.length === 3 && parts[1] === "run") {
      script = parts[2];
    } else if (
      parts.length === 4 &&
      parts[1] === "--filter" &&
      safeFilterName(parts[2] ?? "")
    ) {
      script = parts[3];
    } else if (
      parts.length === 5 &&
      parts[1] === "--filter" &&
      safeFilterName(parts[2] ?? "") &&
      parts[3] === "run"
    ) {
      script = parts[4];
    }
    if (script && ALLOWED_SCRIPTS.has(script)) {
      return { display: normalized, script: "& " + normalized };
    }
  }

  if (
    parts[0] === "npm" &&
    parts.length === 3 &&
    parts[1] === "run" &&
    ALLOWED_SCRIPTS.has(parts[2] ?? "")
  ) {
    return { display: normalized, script: "& " + normalized };
  }

  return null;
}

function boundedTimeout(value: number | undefined): number {
  if (!Number.isFinite(value)) return DEFAULT_TIMEOUT_MS;
  return Math.max(
    MIN_TIMEOUT_MS,
    Math.min(MAX_TIMEOUT_MS, Math.floor(value ?? DEFAULT_TIMEOUT_MS)),
  );
}

function boundedTtl(value: number | undefined): number {
  if (!Number.isFinite(value)) return DEFAULT_APPROVAL_TTL_MS;
  return Math.max(
    60_000,
    Math.min(MAX_APPROVAL_TTL_MS, Math.floor(value ?? DEFAULT_APPROVAL_TTL_MS)),
  );
}

async function resolveWorkspaceRoot(env: NodeJS.ProcessEnv): Promise<string> {
  const configured = env["LOCAL_CODING_POWERSHELL_ROOT"]?.trim();
  const candidate = resolve(configured || process.cwd());
  const info = await stat(candidate).catch(() => null);
  if (!info?.isDirectory()) {
    throw new LocalCodingPowerShellError(
      "Configured PowerShell workspace root does not exist or is not a directory.",
      "WORKSPACE_INVALID",
    );
  }
  return realpath(candidate);
}

function executionDigest(input: {
  taskId: string | null;
  requestedBy: string;
  source: "OLLAMA_TASK";
  modelId: string;
  commands: string[];
  workspaceRoot: string;
}): string {
  return createHash("sha256")
    .update(JSON.stringify(input), "utf8")
    .digest("hex");
}

function expireIfNeeded(item: PreparedPowerShellExecution): void {
  if (
    ["PREPARED", "APPROVED"].includes(item.status) &&
    Date.parse(item.expiresAt) <= Date.now()
  ) {
    item.status = "EXPIRED";
  }
}

function publicSnapshot(item: PreparedPowerShellExecution): PreparedPowerShellExecution {
  expireIfNeeded(item);
  return {
    ...item,
    commands: [...item.commands],
    results: item.results.map((result) => ({ ...result })),
  };
}

export function getPowerShellExecutorStatus(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  const enabled =
    envTrue(env["OLLAMA_WORKER_POWERSHELL_ENABLED"]) &&
    (env["NODE_ENV"] !== "production" ||
      envTrue(env["OLLAMA_WORKER_POWERSHELL_ALLOW_PRODUCTION"]));
  const active = [...approvals.values()].filter((item) => {
    expireIfNeeded(item);
    return ["PREPARED", "APPROVED", "EXECUTING"].includes(item.status);
  }).length;
  return {
    enabled,
    trustedMode:
      enabled && envTrue(env["OLLAMA_WORKER_POWERSHELL_TRUSTED_MODE"]),
    production: env["NODE_ENV"] === "production",
    workspace: basename(resolve(env["LOCAL_CODING_POWERSHELL_ROOT"] || process.cwd())),
    approvalTtlMs: DEFAULT_APPROVAL_TTL_MS,
    maxCommands: MAX_COMMANDS,
    timeoutRangeMs: [MIN_TIMEOUT_MS, MAX_TIMEOUT_MS],
    activeApprovals: active,
    allowlist: [
      "Get-Location",
      "Get-ChildItem",
      "Get-ChildItem -Name",
      "git status --short",
      "git diff --check",
      "git diff --name-only",
      "git rev-parse HEAD",
      "node --version",
      "pnpm --version",
      "pnpm [--filter <package>] [run] <test|typecheck|lint|build>",
      "npm run <test|typecheck|lint|build>",
    ],
  };
}

export async function prepareOllamaPowerShellExecution(input: {
  taskId?: string | null;
  requestedBy: string;
  modelId: string;
  commands: string[];
  approvalTtlMs?: number;
  env?: NodeJS.ProcessEnv;
}): Promise<PreparedPowerShellExecution> {
  const env = input.env ?? process.env;
  assertRuntimeEnabled(env);

  if (
    !input.requestedBy.trim() ||
    input.requestedBy.length > 200 ||
    /[\r\n\0]/.test(input.requestedBy)
  ) {
    throw new LocalCodingPowerShellError("requestedBy is invalid.", "INVALID_COMMAND");
  }
  if (
    !input.modelId.trim() ||
    input.modelId.length > 300 ||
    /[\r\n\0]/.test(input.modelId)
  ) {
    throw new LocalCodingPowerShellError("modelId is invalid.", "INVALID_COMMAND");
  }
  if (
    !Array.isArray(input.commands) ||
    input.commands.length < 1 ||
    input.commands.length > MAX_COMMANDS
  ) {
    throw new LocalCodingPowerShellError(
      "PowerShell execution requires between 1 and " + MAX_COMMANDS + " commands.",
      "INVALID_COMMAND",
    );
  }

  const parsed = input.commands.map((command) => {
    const value = parseAllowlistedPowerShellCommand(command);
    if (!value) {
      throw new LocalCodingPowerShellError(
        "PowerShell command is not allowlisted: " + String(command).slice(0, 180),
        "INVALID_COMMAND",
      );
    }
    return value;
  });

  const commands = parsed.map((item) => item.display);
  const workspaceRoot = await resolveWorkspaceRoot(env);
  const taskId = input.taskId?.trim() || null;
  const requestedBy = input.requestedBy.trim();
  const modelId = input.modelId.trim();
  const digest = executionDigest({
    taskId,
    requestedBy,
    source: "OLLAMA_TASK",
    modelId,
    commands,
    workspaceRoot,
  });
  const now = Date.now();
  const item: PreparedPowerShellExecution = {
    approvalId: randomUUID(),
    taskId,
    requestedBy,
    source: "OLLAMA_TASK",
    modelId,
    commands,
    digest,
    status: "PREPARED",
    preparedAt: new Date(now).toISOString(),
    approvedAt: null,
    expiresAt: new Date(now + boundedTtl(input.approvalTtlMs)).toISOString(),
    executedAt: null,
    results: [],
    progressPercent: 0,
    currentStep: "PREPARED",
    currentCommand: null,
    completedCommands: 0,
    totalCommands: commands.length,
    lastProgressAt: new Date(now).toISOString(),
  };
  approvals.set(item.approvalId, item);

  await logAudit(
    "ollama-worker",
    "powershell_execution_prepared",
    item.approvalId,
    "coding_powershell_execution",
    "success",
    {
      taskId,
      requestedBy,
      modelId,
      commands,
      digest,
      expiresAt: item.expiresAt,
    },
  ).catch(() => undefined);

  return publicSnapshot(item);
}

export async function approveOllamaPowerShellExecution(
  approvalId: string,
  expectedDigest: string,
): Promise<PreparedPowerShellExecution> {
  const item = approvals.get(approvalId);
  if (!item) {
    throw new LocalCodingPowerShellError("PowerShell approval was not found.", "NOT_FOUND");
  }
  expireIfNeeded(item);
  if (item.status === "EXPIRED") {
    throw new LocalCodingPowerShellError("PowerShell approval has expired.", "EXPIRED");
  }
  if (item.status !== "PREPARED") {
    throw new LocalCodingPowerShellError(
      "PowerShell execution is not awaiting approval.",
      "NOT_READY",
    );
  }
  if (expectedDigest !== item.digest) {
    throw new LocalCodingPowerShellError(
      "PowerShell approval digest does not match the prepared command set.",
      "DIGEST_MISMATCH",
    );
  }

  item.status = "APPROVED";
  item.approvedAt = new Date().toISOString();
  item.progressPercent = 5;
  item.currentStep = "APPROVED";
  item.lastProgressAt = item.approvedAt;

  await logAudit(
    "ollama-worker",
    "powershell_execution_approved",
    item.approvalId,
    "coding_powershell_execution",
    "success",
    {
      taskId: item.taskId,
      digest: item.digest,
      commands: item.commands,
    },
  ).catch(() => undefined);

  return publicSnapshot(item);
}

export function getOllamaPowerShellExecution(
  approvalId: string,
): PreparedPowerShellExecution {
  const item = approvals.get(approvalId);
  if (!item) {
    throw new LocalCodingPowerShellError("PowerShell approval was not found.", "NOT_FOUND");
  }
  return publicSnapshot(item);
}

export async function executeApprovedOllamaPowerShellExecution(input: {
  approvalId: string;
  expectedDigest: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  executor?: PowerShellExecutor;
}): Promise<PreparedPowerShellExecution> {
  const env = input.env ?? process.env;
  assertRuntimeEnabled(env);

  const item = approvals.get(input.approvalId);
  if (!item) {
    throw new LocalCodingPowerShellError("PowerShell approval was not found.", "NOT_FOUND");
  }
  expireIfNeeded(item);
  if (item.status === "EXPIRED") {
    throw new LocalCodingPowerShellError("PowerShell approval has expired.", "EXPIRED");
  }
  if (item.status !== "APPROVED") {
    throw new LocalCodingPowerShellError(
      "PowerShell execution must be explicitly approved before execution.",
      "NOT_READY",
    );
  }
  if (input.expectedDigest !== item.digest) {
    throw new LocalCodingPowerShellError(
      "PowerShell execution digest does not match the approved command set.",
      "DIGEST_MISMATCH",
    );
  }

  const workspaceRoot = await resolveWorkspaceRoot(env);
  const expected = executionDigest({
    taskId: item.taskId,
    requestedBy: item.requestedBy,
    source: item.source,
    modelId: item.modelId,
    commands: item.commands,
    workspaceRoot,
  });
  if (expected !== item.digest) {
    throw new LocalCodingPowerShellError(
      "PowerShell workspace or approved command context changed after approval.",
      "DIGEST_MISMATCH",
    );
  }

  const parsed = item.commands.map((command) => {
    const value = parseAllowlistedPowerShellCommand(command);
    if (!value) {
      throw new LocalCodingPowerShellError(
        "Previously approved command no longer passes the allowlist.",
        "INVALID_COMMAND",
      );
    }
    return value;
  });

  item.status = "EXECUTING";
  item.progressPercent = 10;
  item.currentStep = "EXECUTING";
  item.lastProgressAt = new Date().toISOString();
  const timeout = boundedTimeout(input.timeoutMs);
  const shell =
    env["LOCAL_CODING_POWERSHELL_BIN"]?.trim() ||
    (process.platform === "win32" ? "powershell.exe" : "pwsh");
  const executor = input.executor ?? (async (file, args, options) => {
    const output = await execFileAsync(file, args, options);
    return { stdout: output.stdout, stderr: output.stderr };
  });

  const results: PowerShellCommandResult[] = [];
  try {
    for (let commandIndex = 0; commandIndex < parsed.length; commandIndex += 1) {
      const command = parsed[commandIndex]!;
      item.currentCommand = command.display;
      item.currentStep = "RUNNING_COMMAND";
      item.progressPercent = Math.min(95, 10 + Math.floor((commandIndex / parsed.length) * 85));
      item.lastProgressAt = new Date().toISOString();
      const started = Date.now();
      try {
        const output = await executor(
          shell,
          ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command.script],
          {
            cwd: workspaceRoot,
            timeout,
            maxBuffer: 2 * 1024 * 1024,
            env: {
              PATH: readEnvCaseInsensitive(env, "PATH"),
              HOME: readEnvCaseInsensitive(env, "HOME"),
              USERPROFILE: readEnvCaseInsensitive(env, "USERPROFILE"),
              TEMP: readEnvCaseInsensitive(env, "TEMP"),
              TMP: readEnvCaseInsensitive(env, "TMP"),
              SystemRoot: readEnvCaseInsensitive(env, "SystemRoot"),
              ComSpec: readEnvCaseInsensitive(env, "ComSpec"),
              PATHEXT: readEnvCaseInsensitive(env, "PATHEXT"),
              CI: "1",
              NO_COLOR: "1",
            },
          },
        );
        results.push({
          command: command.display,
          status: "PASSED",
          exitCode: 0,
          stdout: (output.stdout ?? "").slice(0, MAX_STDOUT_CHARS),
          stderr: (output.stderr ?? "").slice(0, MAX_STDERR_CHARS),
          durationMs: Date.now() - started,
        });
        item.results = results.map((result) => ({ ...result }));
        item.completedCommands = results.length;
        item.progressPercent = Math.min(95, 10 + Math.floor((results.length / parsed.length) * 85));
        item.lastProgressAt = new Date().toISOString();
      } catch (error) {
        const typed = error as Error & {
          code?: number | string;
          killed?: boolean;
          signal?: string;
          stdout?: string;
          stderr?: string;
        };
        const timedOut =
          typed.killed === true ||
          typed.signal === "SIGTERM" ||
          typed.code === "ETIMEDOUT";
        results.push({
          command: command.display,
          status: timedOut ? "TIMEOUT" : "FAILED",
          exitCode: typeof typed.code === "number" ? typed.code : null,
          stdout: (typed.stdout ?? "").slice(0, MAX_STDOUT_CHARS),
          stderr: (typed.stderr ?? typed.message ?? "").slice(0, MAX_STDERR_CHARS),
          durationMs: Date.now() - started,
        });
        item.results = results.map((result) => ({ ...result }));
        item.completedCommands = results.length;
        item.lastProgressAt = new Date().toISOString();
        break;
      }
    }

    item.results = results;
    item.executedAt = new Date().toISOString();
    item.status =
      results.length === parsed.length &&
      results.every((result) => result.status === "PASSED")
        ? "COMPLETED"
        : "FAILED";
    item.currentCommand = null;
    item.currentStep = item.status;
    item.progressPercent = item.status === "COMPLETED" ? 100 : Math.max(item.progressPercent, 95);
    item.completedCommands = results.length;
    item.lastProgressAt = item.executedAt;

    await logAudit(
      "ollama-worker",
      "powershell_execution_completed",
      item.approvalId,
      "coding_powershell_execution",
      item.status === "COMPLETED" ? "success" : "failure",
      {
        taskId: item.taskId,
        modelId: item.modelId,
        digest: item.digest,
        commandCount: item.commands.length,
        results: results.map((result) => ({
          command: result.command,
          status: result.status,
          exitCode: result.exitCode,
          durationMs: result.durationMs,
        })),
      },
    ).catch(() => undefined);

    return publicSnapshot(item);
  } catch (error) {
    item.results = results;
    item.executedAt = new Date().toISOString();
    item.status = "FAILED";
    item.currentCommand = null;
    item.currentStep = "FAILED";
    item.progressPercent = Math.max(item.progressPercent, 95);
    item.completedCommands = results.length;
    item.lastProgressAt = item.executedAt;
    throw error;
  }
}


export async function executeTrustedOllamaPowerShellCommands(input: {
  taskId?: string | null;
  requestedBy: string;
  modelId: string;
  commands: string[];
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  executor?: PowerShellExecutor;
}): Promise<PreparedPowerShellExecution> {
  const env = input.env ?? process.env;
  assertTrustedModeEnabled(env);

  const prepared = await prepareOllamaPowerShellExecution({
    taskId: input.taskId,
    requestedBy: input.requestedBy,
    modelId: input.modelId,
    commands: input.commands,
    env,
  });

  await logAudit(
    "ollama-worker",
    "powershell_execution_trusted_policy_approved",
    prepared.approvalId,
    "coding_powershell_execution",
    "success",
    {
      taskId: prepared.taskId,
      modelId: prepared.modelId,
      digest: prepared.digest,
      policy: "OLLAMA_WORKER_POWERSHELL_TRUSTED_MODE",
    },
  ).catch(() => undefined);

  await approveOllamaPowerShellExecution(
    prepared.approvalId,
    prepared.digest,
  );

  return executeApprovedOllamaPowerShellExecution({
    approvalId: prepared.approvalId,
    expectedDigest: prepared.digest,
    timeoutMs: input.timeoutMs,
    env,
    executor: input.executor,
  });
}


export function listOllamaPowerShellExecutions(): PreparedPowerShellExecution[] {
  return [...approvals.values()]
    .map(publicSnapshot)
    .sort((a, b) => Date.parse(b.lastProgressAt) - Date.parse(a.lastProgressAt));
}

export function getLatestOllamaPowerShellExecution(): PreparedPowerShellExecution | null {
  return listOllamaPowerShellExecutions()[0] ?? null;
}
