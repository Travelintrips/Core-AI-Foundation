import { describe, expect, it, vi } from "vitest";

const claimMocks = vi.hoisted(() => ({
  execute: vi.fn(async (_query: unknown) => ({ rows: [] })),
}));

vi.mock("../codingControlBridgeSchemaService.js", () => ({
  ensureCodingControlBridgeTables: vi.fn(async () => undefined),
}));
vi.mock("@workspace/db", () => ({
  db: { execute: claimMocks.execute },
  aiCodingBridgeCommandsTable: {},
  aiCodingBridgePresenceTable: {},
  aiCodingBridgeResponsesTable: {},
}));
vi.mock("../aiEventBusService.js", () => ({ publishSafe: vi.fn() }));

describe("coding control bridge lifecycle idempotency", () => {
  it.each(["CHECKPOINT", "BLOCKER", "COMPLETED", "FAILED"] as const)(
    "deduplicates %s lifecycle responses before fan-out",
    async (kind) => {
      const bridge = await import("../localCodingControlBridgeService.js");
      expect(bridge.isIdempotentCodingBridgeLifecycleKind(kind)).toBe(true);
    },
  );

  it.each(["ACK", "PROGRESS"] as const)(
    "does not collapse ordinary %s progress responses",
    async (kind) => {
      const bridge = await import("../localCodingControlBridgeService.js");
      expect(bridge.isIdempotentCodingBridgeLifecycleKind(kind)).toBe(false);
    },
  );

  it("serializes lifecycle persistence with an advisory transaction lock", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(
      new URL("../localCodingControlBridgeService.ts", import.meta.url),
      "utf8",
    );
    expect(source).toContain("pg_advisory_xact_lock");
    expect(source).toContain("if (!created) return response;");
    expect(source).toContain("checkpointJson} =");
  });
});

describe("coding control bridge contract", () => {
  it("exports durable command and response primitives", async () => {
    const bridge = await import("../localCodingControlBridgeService.js");
    expect(bridge).toHaveProperty("submitCodingBridgeCommand");
    expect(bridge).toHaveProperty("appendCodingBridgeResponse");
    expect(bridge).toHaveProperty("listPendingCodingBridgeResponses");
    expect(bridge).toHaveProperty("acknowledgeCodingBridgeResponse");
  });

  it("exports external-agent work claim primitives", async () => {
    const bridge = await import("../localCodingControlBridgeService.js");
    expect(bridge).toHaveProperty("claimCodingBridgeCommand");
    expect(bridge).toHaveProperty("renewCodingBridgeCommandClaim");
    expect(bridge).toHaveProperty("completeCodingBridgeCommand");
    expect(bridge).toHaveProperty("getCodingBridgeCommandExecutionState");
  });

  it("exports bounded presence lease primitives", async () => {
    const bridge = await import("../localCodingControlBridgeService.js");
    expect(bridge).toHaveProperty("renewCodingBridgePresence");
    expect(bridge).toHaveProperty("getCodingBridgeAvailability");
  });
});

describe("external-agent browser E2E terminal validation", () => {
  it("rejects a false completed browser test with missing callback delivery", async () => {
    const { hasUnverifiedExternalBrowserCompletion } = await import("../localCodingControlBridgeService.js");
    expect(hasUnverifiedExternalBrowserCompletion({
      message: JSON.stringify({
        sourceReplyDeliveryState: "missing",
        terminalReply: { text: "Unable to perform the browser ChatGPT test" },
      }),
    })).toBe(true);
  });

  it("does not change unrelated or successfully delivered work", async () => {
    const { hasUnverifiedExternalBrowserCompletion } = await import("../localCodingControlBridgeService.js");
    expect(hasUnverifiedExternalBrowserCompletion({
      message: "Completed ordinary maintenance",
      details: { sourceReplyDeliveryState: "missing" },
    })).toBe(false);
    expect(hasUnverifiedExternalBrowserCompletion({
      message: "Unable to perform the browser ChatGPT test",
      details: { sourceReplyDeliveryState: "delivered" },
    })).toBe(false);
  });
});

describe("evidence-qualified runtime status", () => {
  it("keeps a successful browser subprocess separate from verified delivery", async () => {
    const { classifyBridgeCompletion } = await import("../localCodingControlBridgeService.js");
    expect(classifyBridgeCompletion({
      status: "COMPLETED",
      details: { browserConfirmed: true, sourceReplyDeliveryState: "missing", replayInvalid: true },
    })).toEqual({
      statusCode: "JOB_COMPLETED",
      deliveryCode: "UNKNOWN_UNVERIFIED",
      e2eCode: "UNKNOWN_UNVERIFIED",
    });
  });

  it("allows independently checked SSH output without inferring callback success", async () => {
    const { classifyBridgeCompletion } = await import("../localCodingControlBridgeService.js");
    expect(classifyBridgeCompletion({
      status: "COMPLETED",
      details: { mode: "ssh-readonly-hostinger", sshVerified: true, exitCode: 0 },
    })).toEqual({
      statusCode: "RESULT_VERIFIED",
      deliveryCode: "UNKNOWN_UNVERIFIED",
      e2eCode: "UNKNOWN_UNVERIFIED",
    });
  });

  it("verifies deterministic PC hostname without treating it as callback ACK", async () => {
    const { classifyBridgeCompletion } = await import("../localCodingControlBridgeService.js");
    const proof = {
      runtime: "openclaw-pc", mode: "model-free-hostname",
      workerId: "openclaw-pc-worker", hostname: "Travelintrips",
      verified: true, modelInvoked: false, exitCode: 0,
    };
    expect(classifyBridgeCompletion({ status: "COMPLETED", details: proof })).toEqual({
      statusCode: "RESULT_VERIFIED",
      deliveryCode: "UNKNOWN_UNVERIFIED",
      e2eCode: "UNKNOWN_UNVERIFIED",
    });
    expect(classifyBridgeCompletion({ status: "COMPLETED", details: { ...proof, hostname: "DELL" } }).statusCode)
      .toBe("JOB_COMPLETED");
    expect(classifyBridgeCompletion({ status: "COMPLETED", details: { ...proof, modelInvoked: true } }).statusCode)
      .toBe("JOB_COMPLETED");
  });

  it("does not classify a failed worker as completed", async () => {
    const { classifyBridgeCompletion } = await import("../localCodingControlBridgeService.js");
    expect(classifyBridgeCompletion({ status: "FAILED" }).statusCode).toBe("FAILED");
  });
});

describe("browser status code normalization", () => {
  const valid = {
    chatgptSubmitted: true,
    verifiedAssistantReply: true,
    exitCode: 0,
    eventId: "githubci-38053595144-1",
    conversationId: "6ac8d2eb-db50-83ec-b53e-3c4a0f87ba2b",
    evidenceFingerprint: "a".repeat(64),
    verifiedAt: "2026-10-10T12:56:19.738Z",
  };
  it("confirms delivery and E2E only with bounded browser receipt", async () => {
    const { classifyBridgeCompletion } = await import("../localCodingControlBridgeService.js");
    expect(classifyBridgeCompletion({ status: "COMPLETED", details: valid })).toEqual({
      statusCode: "JOB_COMPLETED", deliveryCode: "DELIVERY_CONFIRMED", e2eCode: "E2E_VERIFIED",
    });
  });
  it("classifies a direct OpenClaw ChatGPT receipt as verified without MCP fields", async () => {
    const { classifyBridgeCompletion } = await import("../localCodingControlBridgeService.js");
    const directReceipt = {
      runtime: "openclaw-pc2-browser",
      eventId: "174da253-63d1-4d18-ad20-c71398126a22",
      conversationId: "6ad866a0-47ec-83ec-9604-c81b2618a5f4",
      chatgptSubmitted: true,
      verifiedAssistantReply: true,
      evidenceFingerprint: "8f5b1e84fc715f6c5decb3e23fda6784aefe0be36e44d70034f1c5e378a109d9",
      verifiedAt: "2026-10-21T07:22:36.242Z",
      exitCode: 0,
    };
    expect(classifyBridgeCompletion({ status: "COMPLETED", details: directReceipt })).toEqual({
      statusCode: "JOB_COMPLETED",
      deliveryCode: "DELIVERY_CONFIRMED",
      e2eCode: "E2E_VERIFIED",
    });
  });

  it("does not infer delivery from a worker exit or partial claimed receipt", async () => {
    const { classifyBridgeCompletion } = await import("../localCodingControlBridgeService.js");
    for (const details of [
      { exitCode: 0 },
      { ...valid, verifiedAssistantReply: false },
      { ...valid, evidenceFingerprint: "" },
      { ...valid, conversationId: "" },
      { ...valid, exitCode: 1 },
    ]) {
      expect(classifyBridgeCompletion({ status: "COMPLETED", details }).deliveryCode).toBe("UNKNOWN_UNVERIFIED");
      expect(classifyBridgeCompletion({ status: "COMPLETED", details }).e2eCode).toBe("UNKNOWN_UNVERIFIED");
    }
    expect(classifyBridgeCompletion({ status: "FAILED", details: valid }).e2eCode).toBe("UNKNOWN_UNVERIFIED");
  });
});

describe("callback PROCESSING visibility", () => {
  it("keeps nonterminal dispatched callbacks visible until they complete", async () => {
    const { classifyCallbackProcessingState } = await import("../localCodingControlBridgeService.js");
    expect(classifyCallbackProcessingState({ status: "PENDING" })).toBe("QUEUED");
    expect(classifyCallbackProcessingState({ status: "QUEUED" })).toBe("QUEUED");
    expect(classifyCallbackProcessingState({ status: "PROCESSING" })).toBe("PROCESSING");
    expect(classifyCallbackProcessingState({ status: "RUNNING" })).toBe("PROCESSING");
    expect(classifyCallbackProcessingState({ status: "COMPLETED" })).toBe("COMPLETED");
    expect(classifyCallbackProcessingState({ status: "FAILED" })).toBe("FAILED");
    expect(classifyCallbackProcessingState({ status: "CANCELLED" })).toBe("FAILED");
  });
});


describe("verified MCP handshake evidence", () => {
  it("requires owner-bound MCP ACK and a valid Ed25519 assistant receipt", async () => {
    const { generateKeyPairSync, sign } = await import("node:crypto");
    const bridge = await import("../localCodingControlBridgeService.js");
    const attestationModule = await import("../devAssistantAttestation.js");
    const ownerChannel = "ai-engine-oauth:" + "a".repeat(64);
    const targetConversationId = "6ad4e0a7-9964-83ec-81a6-9db5eb8457ae";
    const eventId = "b".repeat(64);
    const workerId = "openclaw-dell-chatgpt-wake-dev" as const;
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    vi.stubEnv("AI_CORE_DEV_DELL_ASSISTANT_ATTESTATION_PUBLIC_KEY_DER_B64",
      publicKey.export({ format: "der", type: "spki" }).toString("base64"));
    const commandReceivedAt = "2026-10-20T00:00:00.000Z";
    const responseCreatedAt = "2026-10-20T00:00:30.000Z";
    const responseId = "22222222-2222-4222-8222-222222222222";
    const expected = { ownerChannel, targetConversationId, eventId, workerId };
    const unsigned = {
      version: attestationModule.DEV_ASSISTANT_ATTESTATION_VERSION,
      algorithm: attestationModule.DEV_ASSISTANT_ATTESTATION_ALGORITHM,
      keyId: attestationModule.DEV_DELL_ASSISTANT_ATTESTATION_KEY_ID,
      workerId,
      conversationId: targetConversationId,
      eventId,
      challenge: attestationModule.deriveDevAssistantChallenge(expected),
      assistantMessageId: "33333333-3333-4333-8333-333333333333",
      assistantResponseHash: "c".repeat(64),
      observedAt: "2026-10-20T00:00:20.000Z",
    } as const;
    const attestation = {
      ...unsigned,
      signature: sign(null, Buffer.from(attestationModule.devAssistantAttestationPayload(unsigned), "utf8"), privateKey).toString("base64"),
    };
    const base = {
      commandId: "11111111-1111-4111-8111-111111111111",
      commandReceivedAt,
      commandMetadata: {
        assignedClientId: workerId, completedBy: workerId,
        conversationId: ownerChannel, mcpAckConversationId: ownerChannel,
        targetConversationId, eventId, capability: "chatgpt:wake",
        assistantAttestationChallenge: attestationModule.deriveDevAssistantChallenge(expected),
        explicitWorkerTarget: true, deliveryCode: "DELIVERY_CONFIRMED",
        e2eCode: "MCP_ACK_VERIFIED", mcpAckResponseId: responseId,
      },
      responseId,
      responseMetadata: {
        deliveryCode: "DELIVERY_CONFIRMED", e2eCode: "E2E_VERIFIED",
        browserConfirmed: true, browserPairingVerified: true,
        chatgptSubmitted: true, verifiedAssistantReply: true, exitCode: 0,
        conversationId: targetConversationId, eventId, attestation,
      },
      responseCreatedAt,
      acknowledgedAt: "2026-10-20T00:00:31.000Z",
    };
    expect(bridge.verifyMcpHandshakeEvidenceRow(ownerChannel, base)).toMatchObject({
      browserWakeVerified: true, conversationAckVerified: true,
      targetConversationId, workerId, eventId,
    });
    expect(bridge.verifyMcpHandshakeEvidenceRow(ownerChannel, {
      ...base, responseMetadata: { ...base.responseMetadata, eventId: "d".repeat(64) },
    })).toBeNull();
    expect(bridge.verifyMcpHandshakeEvidenceRow(ownerChannel, {
      ...base, commandMetadata: { ...base.commandMetadata, mcpAckConversationId: "ai-engine-oauth:" + "f".repeat(64) },
    })).toBeNull();
    expect(bridge.verifyMcpHandshakeEvidenceRow(ownerChannel, {
      ...base, responseMetadata: { ...base.responseMetadata, attestation: { ...attestation, signature: "A".repeat(88) } },
    })).toBeNull();
    vi.unstubAllEnvs();
  });
});

describe("conversation-bound ACK promotion guard", () => {
  it("does not promote ACK or PROGRESS response kinds to delivery confirmation", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(
      new URL("../localCodingControlBridgeService.ts", import.meta.url),
      "utf8",
    );
    const start = source.indexOf("marked AS (", source.indexOf("export async function acknowledgeCodingBridgeResponseForConversation"));
    const end = source.indexOf("finalized AS (", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const promotion = source.slice(start, end);
    expect(promotion).toContain("acknowledged.kind = 'COMPLETED'");
    expect(promotion).not.toContain("acknowledged.kind = 'PROGRESS'");
    expect(promotion).not.toContain("acknowledged.kind = 'ACK'");
  });
});

describe("coding bridge transaction owner context", () => {
  it("sets the owner MCP channel transaction-locally before the RLS-guarded command insert", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(
      new URL("../localCodingControlBridgeService.ts", import.meta.url),
      "utf8",
    );
    const submitStart = source.indexOf("export async function submitCodingBridgeCommand");
    const transactionStart = source.indexOf("const command = await db.transaction(async (tx) => {", submitStart);
    const channelBind = source.indexOf("set_config('app.ai_core_mcp_channel'", transactionStart);
    const commandInsert = source.indexOf(".insert(aiCodingBridgeCommandsTable)", transactionStart);
    expect(submitStart).toBeGreaterThanOrEqual(0);
    expect(transactionStart).toBeGreaterThan(submitStart);
    expect(channelBind).toBeGreaterThan(transactionStart);
    expect(commandInsert).toBeGreaterThan(channelBind);
    expect(source.slice(channelBind, commandInsert)).toContain("${mcpChannel}::text, true");
  });

  it("keeps typed read-only DELL DeepSeek reviews local without starting a GCP coding VM", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(
      new URL("../localCodingControlBridgeService.ts", import.meta.url),
      "utf8",
    );
    expect(source).toContain("function isDedicatedDeepSeekChatReview");
    expect(source).toContain('input.metadata?.["capability"] === "deepseek:review"');
    expect(source).toContain('input.metadata?.["devOnly"] === true');
    expect(source).toContain("metadata: metadataJson");
    expect(source).toContain("if (!isDedicatedDeepSeekChatReview({ ...input, metadata: metadataJson }))");
    expect(source).toContain("void ensureGcpCodingWorkerStarted().catch(() => undefined)");
    expect(source).toContain("function isDeepSeekReviewResponse");
    expect(source).toContain("if (!isDeepSeekReviewResponse(input.metadata))");
    expect(source).toContain("DeepSeek review results remain inside the DEV Progress Bridge");
  });

  it("advertises DeepSeek review only on the bounded existing DELL DEV worker", async () => {
    const { readFileSync } = await import("node:fs");
    const registry = readFileSync(
      new URL("../externalAgentRegistryService.ts", import.meta.url),
      "utf8",
    );
    const marker = registry.indexOf('"openclaw-pc-worker-dev": {');
    const block = registry.slice(marker, marker + 600);
    expect(marker).toBeGreaterThanOrEqual(0);
    expect(block).toContain('"deepseek:review"');
    expect(block).toContain('codingWorkspaceWrite: false');
    expect(block).toContain('gitCommit: false');
    expect(block).toContain('gitPush: false');
    expect(block).toContain('productionDeploy: false');
  });
});


describe("bridge lease expiry enforcement", () => {
  it("rejects renewal and terminal callbacks after the claim lease expires", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(
      new URL("../localCodingControlBridgeService.ts", import.meta.url),
      "utf8",
    );
    const renewStart = source.indexOf("export async function renewCodingBridgeCommandClaim");
    const renewEnd = source.indexOf("export function hasUnverifiedExternalBrowserCompletion", renewStart);
    const renew = source.slice(renewStart, renewEnd);
    expect(renew).toContain("(metadata_json ->> 'claimLeaseExpiresAt')::timestamptz > ${vpsRevision ? sql`clock_timestamp()` : sql`NOW()`}");
    const completeStart = source.indexOf("export async function completeCodingBridgeCommand");
    const completeEnd = source.indexOf("export async function getExternalAgentDiagnostic", completeStart);
    const complete = source.slice(completeStart, completeEnd);
    expect(complete).toContain("(metadata_json ->> 'claimLeaseExpiresAt')::timestamptz > ${vpsLocked ? sql`clock_timestamp()` : sql`NOW()`}");
  });
});

describe("bridge terminal callback atomicity contract", () => {
  it("guards the response insert behind a live claim update inside the same transaction", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(
      new URL("../localCodingControlBridgeService.ts", import.meta.url),
      "utf8",
    );
    const start = source.indexOf("export async function completeCodingBridgeCommand");
    const end = source.indexOf("export async function getExternalAgentDiagnostic", start);
    const complete = source.slice(start, end);
    const transaction = complete.indexOf("await db.transaction(async (tx) => {");
    const claimUpdate = complete.indexOf("UPDATE ai_platform.ai_coding_bridge_commands", transaction);
    const noClaimReturn = complete.indexOf("if (!row) return null;", claimUpdate);
    const responseInsert = complete.indexOf("tx.insert(aiCodingBridgeResponsesTable)", claimUpdate);
    const terminalInsert = complete.indexOf("kind:verifiedStatus", responseInsert);
    const returnPersisted = complete.indexOf("if(!persisted)return null;", transaction);
    expect(transaction).toBeGreaterThanOrEqual(0);
    expect(claimUpdate).toBeGreaterThan(transaction);
    expect(noClaimReturn).toBeGreaterThan(claimUpdate);
    expect(responseInsert).toBeGreaterThan(noClaimReturn);
    expect(terminalInsert).toBeGreaterThan(responseInsert);
    expect(returnPersisted).toBeGreaterThan(terminalInsert);
    expect(complete.slice(claimUpdate, noClaimReturn)).toContain("claimToken");
    expect(complete.slice(claimUpdate, noClaimReturn)).toContain("claimLeaseExpiresAt");
    expect(complete.slice(responseInsert, terminalInsert + 100)).toContain("tx.insert(aiCodingBridgeResponsesTable)");
    expect(complete).toContain('throw new Error("Failed to persist terminal bridge response")');
  });
});

describe("DeepSeek VPS profile routing gate", () => {
  it("keeps the DELL worker identity while accepting only the two isolated browser profiles", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(
      new URL("../localCodingControlBridgeService.ts", import.meta.url),
      "utf8",
    );
    expect(source).toContain('isDeepSeekReviewBinding(input.assignedClientId, input.metadata?.["browserProfile"])');
    expect(source).toContain('const DEEPSEEK_BROWSER_PROFILES = ["deepseek-dev", "deepseek-vps-dev"] as const');
    expect(source).toContain('input.metadata?.["assignedClientId"] === input.assignedClientId');
    expect(source).not.toContain('input.assignedClientId === "openclaw-vps-main"');
  });

  it("binds one-shot claim to the exact two profile values and preserves read-only controls", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(
      new URL("../localCodingControlBridgeService.ts", import.meta.url),
      "utf8",
    );
    const start = source.indexOf("export async function claimCodingBridgeCommand");
    const end = source.indexOf("// Only a worker holding the active command claim", start);
    const claim = source.slice(start, end);
    expect(claim).toContain("browserProfile' IN ('deepseek-dev', 'deepseek-vps-dev')");
    expect(claim).toContain("noTools' = 'true'");
    expect(claim).toContain("noApi' = 'true'");
    expect(claim).toContain("task_id IS NOT NULL");
  });
});

describe("DeepSeek callback attestation gate", () => {
  it("verifies the Ed25519 receipt inside the terminal transaction before persisting COMPLETED", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(
      new URL("../localCodingControlBridgeService.ts", import.meta.url),
      "utf8",
    );
    expect(source).toContain("verifyDeepSeekReviewAttestation({");
    expect(source).toContain('if (!valid) throw new Error("DEEPSEEK_REVIEW_ATTESTATION_INVALID")');
    expect(source).toContain("reviewAttestationVerified: true");
    expect(source).toContain("external_command_id");
  });
});

describe("DeepSeek one-shot claim isolation", () => {
  it("compiles only the scoped RPC into the actual exact DEV claim SQL", async () => {
    const { PgDialect } = await import("drizzle-orm/pg-core");
    const { claimCodingBridgeCommand } = await import("../localCodingControlBridgeService.js");
    const commandId = "2ac2b8ff-9247-464a-8855-8526f990f390";
    vi.stubEnv("APP_ENV", "development");
    vi.stubEnv("AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID", commandId);
    vi.stubEnv("AI_DEV_DEEPSEEK_ONE_SHOT_WORKER_ID", "openclaw-pc-worker-dev");
    claimMocks.execute.mockClear();
    try {
      expect(await claimCodingBridgeCommand({
        clientId: "openclaw-pc-worker-dev", targetCommandId: commandId, deepSeekReviewOneShot: true,
      })).toBeNull();
      expect(claimMocks.execute).toHaveBeenCalledTimes(1);
      const query = new PgDialect().sqlToQuery(claimMocks.execute.mock.calls[0]![0] as import("drizzle-orm").SQL);
      expect(query.sql).toContain("NOT ai_platform.is_dev_bridge_command_reconciled(ai_coding_bridge_commands.id)");
      expect(query.sql).not.toContain("ai_coding_bridge_reconciliation_ledger");
      expect(query.sql).toContain("FOR UPDATE SKIP LOCKED");
      expect(query.params).toContain(commandId);
      claimMocks.execute.mockClear();
      await expect(claimCodingBridgeCommand({
        clientId: "openclaw-pc-worker-dev", targetCommandId: "3ac2b8ff-9247-464a-8855-8526f990f390", deepSeekReviewOneShot: true,
      })).rejects.toThrow("DEEPSEEK_ONE_SHOT_AUTHORIZATION_MISMATCH");
      expect(claimMocks.execute).not.toHaveBeenCalled();
      expect(await claimCodingBridgeCommand({ clientId: "ordinary-worker" })).toBeNull();
      const generic = new PgDialect().sqlToQuery(claimMocks.execute.mock.calls[0]![0] as import("drizzle-orm").SQL);
      expect(generic.sql).toContain("ai_coding_bridge_reconciliation_ledger");
      expect(generic.sql).not.toContain("is_dev_bridge_command_reconciled");
      expect(generic.sql).toContain("COALESCE(metadata_json ->> 'capability', '') = 'deepseek:review'");
      expect(generic.params).toContain("openclaw-pchp-dev");
      claimMocks.execute.mockClear();
      vi.stubEnv("AI_DEV_DEEPSEEK_ONE_SHOT_WORKER_ID", "openclaw-pchp-dev");
      await expect(claimCodingBridgeCommand({
        clientId: "openclaw-pc-worker-dev", targetCommandId: commandId, deepSeekReviewOneShot: true,
      })).rejects.toThrow("DEEPSEEK_ONE_SHOT_AUTHORIZATION_MISMATCH");
      expect(claimMocks.execute).not.toHaveBeenCalled();
      expect(await claimCodingBridgeCommand({
        clientId: "openclaw-pchp-dev", targetCommandId: commandId, deepSeekReviewOneShot: true,
      })).toBeNull();
      const pchp = new PgDialect().sqlToQuery(claimMocks.execute.mock.calls[0]![0] as import("drizzle-orm").SQL);
      expect(pchp.params).toContain("openclaw-pchp-dev");
      expect(pchp.sql).toContain("browserProfile' = 'deepseek-vps-dev'");
      expect(pchp.sql).not.toContain("browserProfile' IN ('deepseek-dev', 'deepseek-vps-dev')");
      expect(pchp.sql).not.toContain("ai_coding_bridge_reconciliation_ledger");
      claimMocks.execute.mockClear();
      vi.stubEnv("AI_DEV_DEEPSEEK_ONE_SHOT_WORKER_ID", "openclaw-vps-main");
      await expect(claimCodingBridgeCommand({
        clientId: "openclaw-vps-main", targetCommandId: commandId, deepSeekReviewOneShot: true,
      })).rejects.toThrow("DEEPSEEK_ONE_SHOT_AUTHORIZATION_MISMATCH");
      expect(claimMocks.execute).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      claimMocks.execute.mockClear();
    }
  });



  it("executes batch claim only in the transaction holding server-derived proof", async () => {
    const { PgDialect } = await import("drizzle-orm/pg-core");
    const checkpoint = await import("../gpt02PersistedPartialCheckpoint.js");
    const { claimCodingBridgeCommand } = await import("../localCodingControlBridgeService.js");
    const { db } = await import("@workspace/db");
    const commandId = "2ac2b8ff-9247-464a-8855-8526f990f390";
    const taskId = "55555555-5555-4555-8555-555555555555";
    const manifestSha256 = "a".repeat(64), sourceSha = "b".repeat(40);
    const workerId = "openclaw-pc-worker-dev";
    const execute = vi.fn(async (_query: unknown) => ({rows: []}));
    const transaction = vi.fn(async (fn: (tx: {execute: typeof execute}) => Promise<unknown>) => fn({execute}));
    const original = db.transaction;
    Object.defineProperty(db, "transaction", {value: transaction, configurable: true, writable: true});
    const admission = vi.spyOn(checkpoint, "assertGpt02DeepSeekBatchClaimAdmission").mockResolvedValue({
      targetCommandId: commandId, taskId, manifestSha256, sourceSha, partIndex: 2, partCount: 22,
    });
    for (const [key,value] of Object.entries({APP_ENV:"development",NODE_ENV:"test",
      AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID:commandId,AI_DEV_DEEPSEEK_ONE_SHOT_WORKER_ID:workerId,
      AI_CORE_DEV_GPT02_DEEPSEEK_BATCH_CLAIM_ENABLED:"true",AI_DEV_DEEPSEEK_ONE_SHOT_BATCH_MANIFEST_SHA256:manifestSha256})) vi.stubEnv(key,value);
    claimMocks.execute.mockClear();
    try {
      const input={clientId:workerId, targetCommandId:commandId, deepSeekReviewOneShot:true};
      await expect(claimCodingBridgeCommand(input)).resolves.toBeNull();
      expect(transaction).toHaveBeenCalledOnce();
      expect(admission).toHaveBeenCalledWith({execute},{targetCommandId:commandId,manifestSha256,workerId});
      expect(execute).toHaveBeenCalledOnce();
      expect(claimMocks.execute).not.toHaveBeenCalled();
      const q = new PgDialect().sqlToQuery(execute.mock.calls[0]![0] as import("drizzle-orm").SQL);
      expect(q.sql).toContain("reviewBatchSha256");
      expect(q.sql).toContain("reviewPartIndex");
      expect(q.sql).toContain("CST_DEEPSEEK_BATCH_");
      expect(q.sql).toContain("AND status = 'RECEIVED'");
      expect(q.params).toEqual(expect.arrayContaining([commandId,taskId,manifestSha256,sourceSha,"2","22"]));
      expect(q.sql).not.toContain("CST_DEEPSEEK_REVIEW_");
      admission.mockRejectedValueOnce(new Error("PIN_DENIED"));
      await expect(claimCodingBridgeCommand(input)).rejects.toThrow("PIN_DENIED");
      expect(execute).toHaveBeenCalledOnce();
    } finally {
      admission.mockRestore();
      Object.defineProperty(db, "transaction", {value: original, configurable: true, writable: true});
      vi.unstubAllEnvs();
      claimMocks.execute.mockClear();
    }
  });

  it("requires the explicit DEV one-shot flag and exact configured command id", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(
      new URL("../../routes/agent-runtime.ts", import.meta.url),
      "utf8",
    );
    expect(source).toContain('process.env["AI_DEV_DEEPSEEK_ONE_SHOT_COMMAND_ID"]?.trim()');
    expect(source).toContain('parsed.data.clientId === configuredDeepSeekOneShotWorkerId()');
    expect(source).toContain("deepSeekReviewOneShot: deepSeekOneShotClaim");
    expect(source).toContain('process.env["AI_DEV_SAFE_WORKERS_ENABLED"] !== "true"');
    expect(source).toContain('process.env["AI_DISPATCHER_ENABLED"] !== "true"');
  });

  it("pins the claim query to the typed, task-bound, read-only DeepSeek contract", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(
      new URL("../localCodingControlBridgeService.ts", import.meta.url),
      "utf8",
    );
    const start = source.indexOf("export async function claimCodingBridgeCommand");
    const end = source.indexOf("// Only a worker holding the active command claim", start);
    const claim = source.slice(start, end);
    expect(claim).toContain("deepSeekReviewOneShot?: boolean");
    // An exact DEV one-shot uses the migration-owned narrow read RPC rather
    // than referencing the SELECT-denied ledger directly. The existing generic
    // predicate stays unchanged outside this bounded path.
    expect(claim).toContain("AND ${deepSeekOneShot");
    expect(claim).toContain("? sql`NOT ai_platform.is_dev_bridge_command_reconciled(ai_coding_bridge_commands.id)`");
    expect(claim).toContain(": sql`NOT EXISTS (");
    for (const fragment of [
      "source = 'ai-core-chat'",
      "command_type = 'EXTERNAL_AGENT_WORK'",
      "task_id IS NOT NULL",
      "assignedClientId' = ${configuredOneShotWorkerId}::text",
      "capability' = 'deepseek:review'",
      "devOnly' = 'true'",
      "reviewType' = 'ADVISORY_READ_ONLY'",
      "browserProfile' IN ('deepseek-dev', 'deepseek-vps-dev')",
      "noTools' = 'true'",
      "noApi' = 'true'",
      "metadata_json ->> 'taskId' = task_id::text",
      "metadata_json ->> 'expectedPromptSha256' ~ '^[0-9a-f]{64}$'",
      "metadata_json ->> 'promptMarker' ~ '^CST_DEEPSEEK_REVIEW_[A-F0-9]{16}$'",
      "metadata_json ->> 'headSha' ~ '^[0-9a-f]{40}$'",
      "COALESCE(metadata_json ->> 'sourceSha', metadata_json ->> 'headSha') = metadata_json ->> 'headSha'",
      "instruction LIKE '%' || (metadata_json ->> 'headSha') || '%'",
      "instruction LIKE '%diff --git a/%'",
      "instruction ILIKE '%test evidence%'",
      "external_command_id ~ ('^deepseek-review:' || task_id::text || ':[1-5]$')",
      "input.targetCommandId !== configuredOneShotCommandId",
      "if (deepSeekOneShot && (",
      "AND status = 'RECEIVED'",
    ]) expect(claim).toContain(fragment);
  });
});

describe("reserved GPT02 review staging marker",()=>{
  it.each([null,false,{},true])("rejects generic marker before DB access: %j",async marker=>{
    const bridge=await import("../localCodingControlBridgeService.js");
    await expect(bridge.submitCodingBridgeCommand({externalCommandId:"synthetic",instruction:"synthetic",metadata:{gpt02PartialReview:marker}})).rejects.toThrow("GPT02_REVIEW_RESERVED_PREPARE_REQUIRED");
  });
});
