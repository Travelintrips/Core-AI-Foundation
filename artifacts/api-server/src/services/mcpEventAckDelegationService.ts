import { pool } from "@workspace/db";

const DEV_HOSTS = new Set(["dev.cstlogistic.co.id", "dev-aicore.cstlogistic.co.id"]);
const CHANNEL = /^ai-engine-oauth:[a-f0-9]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HISTORICAL_WORKER = "openclaw-dell-chatgpt-wake-dev";

export type McpAckDelegationInput = {
  responseIds: string[];
  delegateChannel: string;
  approvedByUserId: number;
  requestHost: string;
  reason?: string;
};

export function validateMcpAckDelegationRequest(input: McpAckDelegationInput): boolean {
  const host = input.requestHost.trim().toLowerCase().replace(/:\d+$/, "");
  return DEV_HOSTS.has(host) &&
    Number.isSafeInteger(input.approvedByUserId) && input.approvedByUserId > 0 &&
    CHANNEL.test(input.delegateChannel) &&
    Array.isArray(input.responseIds) &&
    input.responseIds.length >= 1 && input.responseIds.length <= 3 &&
    input.responseIds.every((id) => typeof id === "string" && UUID.test(id)) &&
    new Set(input.responseIds).size === input.responseIds.length &&
    typeof (input.reason ?? "") === "string" && (input.reason ?? "").length <= 200;
}

/**
 * Creates a short-lived, Owner-approved grant for at most three exact
 * historical GPT02 responses. The source channel is derived from verified
 * command records; it is never accepted from the caller.
 */
export async function authorizeHistoricalMcpAckDelegation(input: McpAckDelegationInput) {
  if (!validateMcpAckDelegationRequest(input)) {
    throw new Error("MCP_ACK_DELEGATION_INVALID_OR_NOT_DEV");
  }
  const reason = (input.reason?.trim() || "Owner-approved historical GPT02 ACK").slice(0, 200);
  const result = await pool.query<{
    response_id: string;
    source_channel: string;
    expires_at: string;
  }>(
    `
    WITH requested AS (
      SELECT unnest($1::uuid[]) AS response_id
    ),
    eligible AS (
      SELECT DISTINCT response.id AS response_id,
             command.metadata_json ->> 'conversationId' AS source_channel
      FROM requested
      JOIN ai_platform.ai_coding_bridge_responses AS response
        ON response.id = requested.response_id
      JOIN ai_platform.ai_coding_bridge_commands AS command
        ON command.id = response.command_id
      JOIN ai_platform.chatgpt_attestation_final_callbacks_dev AS callback
        ON callback.command_id = command.id
      WHERE response.kind = 'COMPLETED'
        AND response.acknowledged_at IS NULL
        AND command.status = 'COMPLETED'
        AND command.metadata_json ->> 'e2eCode' = 'E2E_VERIFIED'
        AND command.metadata_json ->> 'deliveryCode' = 'DELIVERY_CONFIRMED'
        AND response.metadata_json ->> 'e2eCode' = 'E2E_VERIFIED'
        AND response.metadata_json ->> 'deliveryCode' = 'DELIVERY_CONFIRMED'
        AND response.metadata_json ->> 'verifiedAssistantReply' = 'true'
        AND response.metadata_json ->> 'browserPairingVerified' = 'true'
        AND command.metadata_json ->> 'eventId' = response.metadata_json ->> 'eventId'
        AND command.metadata_json ->> 'conversationId' ~ '^ai-engine-oauth:[a-f0-9]{64}
    ),
    same_source AS (
      SELECT source_channel
      FROM eligible
      GROUP BY source_channel
      HAVING count(*) = cardinality($1::uuid[])
    ),
    inserted AS (
      INSERT INTO ai_platform.ai_core_mcp_ack_delegations
        (response_id, source_channel, delegate_channel, approved_by_user_id, expires_at, reason)
      SELECT eligible.response_id, eligible.source_channel, $2, $3,
             now() + interval '15 minutes', $5
      FROM eligible
      JOIN same_source USING (source_channel)
      RETURNING response_id, source_channel, expires_at
    )
    SELECT response_id::text, source_channel, expires_at::text FROM inserted
    `,
    [input.responseIds, input.delegateChannel, input.approvedByUserId, HISTORICAL_WORKER, reason],
  );
  if (result.rows.length !== input.responseIds.length) {
    throw new Error("MCP_ACK_DELEGATION_EVIDENCE_MISMATCH");
  }
  const sourceChannels = new Set(result.rows.map((row) => row.source_channel));
  if (sourceChannels.size !== 1) throw new Error("MCP_ACK_DELEGATION_SOURCE_CHANNEL_MISMATCH");
  return {
    authorized: true as const,
    responseIds: result.rows.map((row) => row.response_id),
    sourceChannel: result.rows[0]!.source_channel,
    delegateChannel: input.delegateChannel,
    approvedByUserId: input.approvedByUserId,
    expiresAt: result.rows[0]!.expires_at,
    maxAcknowledgements: result.rows.length,
  };
}

/**
 * Consumes one exact Owner grant and writes the normal durable MCP ACK in one
 * database transaction. The original command channel remains unchanged.
 */
export async function acknowledgeDelegatedHistoricalMcpEvent(input: {
  responseId: string;
  sourceChannel: string;
  delegateChannel: string;
  ownerUserId: number;
  requestHost: string;
}): Promise<boolean> {
  const host = input.requestHost.trim().toLowerCase().replace(/:\\d+$/, "");
  if (!DEV_HOSTS.has(host) || !UUID.test(input.responseId) ||
      !CHANNEL.test(input.sourceChannel) || !CHANNEL.test(input.delegateChannel) ||
      input.sourceChannel === input.delegateChannel ||
      !Number.isSafeInteger(input.ownerUserId) || input.ownerUserId <= 0) {
    return false;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.ai_core_mcp_channel', $1, true)", [input.sourceChannel]);
    const result = await client.query(
      `
      WITH grant_row AS MATERIALIZED (
        SELECT delegation.id, delegation.response_id, delegation.source_channel
        FROM ai_platform.ai_core_mcp_ack_delegations AS delegation
        WHERE delegation.response_id = $1::uuid
          AND delegation.source_channel = $2
          AND delegation.delegate_channel = $3
          AND delegation.approved_by_user_id = $4
          AND delegation.expires_at > now()
          AND delegation.consumed_at IS NULL
          AND delegation.revoked_at IS NULL
        FOR UPDATE
      ),
      acknowledged AS (
        UPDATE ai_platform.ai_coding_bridge_responses AS response
        SET acknowledged_at = COALESCE(response.acknowledged_at, now())
        FROM grant_row, ai_platform.ai_coding_bridge_commands AS command
        WHERE response.id = grant_row.response_id
          AND response.command_id = command.id
          AND response.kind = 'COMPLETED'
          AND response.acknowledged_at IS NULL
          AND command.metadata_json ->> 'conversationId' = grant_row.source_channel
          AND command.metadata_json ->> 'e2eCode' = 'E2E_VERIFIED'
          AND command.metadata_json ->> 'deliveryCode' = 'DELIVERY_CONFIRMED'
          AND response.metadata_json ->> 'e2eCode' = 'E2E_VERIFIED'
          AND response.metadata_json ->> 'deliveryCode' = 'DELIVERY_CONFIRMED'
          AND response.metadata_json ->> 'verifiedAssistantReply' = 'true'
          AND response.metadata_json ->> 'browserPairingVerified' = 'true'
          AND command.metadata_json ->> 'eventId' = response.metadata_json ->> 'eventId'
          AND EXISTS (
            SELECT 1
            FROM ai_platform.chatgpt_attestation_final_callbacks_dev AS callback
            WHERE callback.command_id = command.id
              AND callback.event_id = command.metadata_json ->> 'eventId'
              AND callback.worker_id = 'openclaw-dell-chatgpt-wake-dev'
              AND callback.conversation_id = NULLIF(command.metadata_json ->> 'targetConversationId', '')::uuid
              AND callback.verified_at IS NOT NULL
              AND callback.assistant_message_id IS NOT NULL
              AND callback.response_hash ~ '^[a-f0-9]{64}
      ),
      marked AS (
        UPDATE ai_platform.ai_coding_bridge_commands AS command
        SET metadata_json = COALESCE(command.metadata_json, '{}'::jsonb) ||
          jsonb_build_object(
            'deliveryCode', 'DELIVERY_CONFIRMED',
            'e2eCode', 'MCP_ACK_VERIFIED',
            'mcpAckResponseId', acknowledged.id::text,
            'mcpAckConversationId', $2::text,
            'mcpAckDelegatedByOwner', $4::integer,
            'mcpAcknowledgedAt', acknowledged.acknowledged_at::text
          ),
          updated_at = now()
        FROM acknowledged
        WHERE command.id = acknowledged.command_id
        RETURNING command.id
      ),
      finalized AS (
        UPDATE public.ai_execution_jobs AS execution
        SET final_ack_verified = TRUE,
            status = 'completed',
            progress = 100,
            completed_at = COALESCE(execution.completed_at, now()),
            metadata = COALESCE(execution.metadata, '{}'::jsonb) ||
              jsonb_build_object(
                'finalAckResponseId', acknowledged.id::text,
                'finalAckConversationId', $2::text,
                'finalAckDelegatedByOwner', $4::integer,
                'finalAckAt', acknowledged.acknowledged_at::text
              ),
            updated_at = now()
        FROM acknowledged
        WHERE execution.command_id = acknowledged.command_id
          AND acknowledged.kind = 'COMPLETED'
          AND execution.callback_verified IS TRUE
          AND execution.attestation_verified IS TRUE
        RETURNING execution.id
      ),
      consumed AS (
        UPDATE ai_platform.ai_core_mcp_ack_delegations AS delegation
        SET consumed_at = now()
        FROM acknowledged
        WHERE delegation.response_id = acknowledged.id
          AND delegation.delegate_channel = $3
          AND delegation.consumed_at IS NULL
        RETURNING delegation.response_id
      )
      SELECT acknowledged.id::text
      FROM acknowledged
      JOIN marked ON true
      JOIN consumed ON consumed.response_id = acknowledged.id
      `,
      [input.responseId, input.sourceChannel, input.delegateChannel, input.ownerUserId],
    );
    await client.query("COMMIT");
    return result.rowCount === 1;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

        AND command.metadata_json ->> 'conversationId' <> $2
        AND command.metadata_json ->> 'targetConversationId' = callback.conversation_id::text
        AND callback.event_id = command.metadata_json ->> 'eventId'
        AND callback.worker_id = $4
        AND callback.verified_at IS NOT NULL
        AND callback.assistant_message_id IS NOT NULL
        AND callback.response_hash ~ '^[a-f0-9]{64}
    ),
    same_source AS (
      SELECT source_channel
      FROM eligible
      GROUP BY source_channel
      HAVING count(*) = cardinality($1::uuid[])
    ),
    inserted AS (
      INSERT INTO ai_platform.ai_core_mcp_ack_delegations
        (response_id, source_channel, delegate_channel, approved_by_user_id, expires_at, reason)
      SELECT eligible.response_id, eligible.source_channel, $2, $3,
             now() + interval '15 minutes', $5
      FROM eligible
      JOIN same_source USING (source_channel)
      RETURNING response_id, source_channel, expires_at
    )
    SELECT response_id::text, source_channel, expires_at::text FROM inserted
    `,
    [input.responseIds, input.delegateChannel, input.approvedByUserId, HISTORICAL_WORKER, reason],
  );
  if (result.rows.length !== input.responseIds.length) {
    throw new Error("MCP_ACK_DELEGATION_EVIDENCE_MISMATCH");
  }
  const sourceChannels = new Set(result.rows.map((row) => row.source_channel));
  if (sourceChannels.size !== 1) throw new Error("MCP_ACK_DELEGATION_SOURCE_CHANNEL_MISMATCH");
  return {
    authorized: true as const,
    responseIds: result.rows.map((row) => row.response_id),
    sourceChannel: result.rows[0]!.source_channel,
    delegateChannel: input.delegateChannel,
    approvedByUserId: input.approvedByUserId,
    expiresAt: result.rows[0]!.expires_at,
    maxAcknowledgements: result.rows.length,
  };
}

/**
 * Consumes one exact Owner grant and writes the normal durable MCP ACK in one
 * database transaction. The original command channel remains unchanged.
 */
export async function acknowledgeDelegatedHistoricalMcpEvent(input: {
  responseId: string;
  sourceChannel: string;
  delegateChannel: string;
  ownerUserId: number;
  requestHost: string;
}): Promise<boolean> {
  const host = input.requestHost.trim().toLowerCase().replace(/:\\d+$/, "");
  if (!DEV_HOSTS.has(host) || !UUID.test(input.responseId) ||
      !CHANNEL.test(input.sourceChannel) || !CHANNEL.test(input.delegateChannel) ||
      input.sourceChannel === input.delegateChannel ||
      !Number.isSafeInteger(input.ownerUserId) || input.ownerUserId <= 0) {
    return false;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.ai_core_mcp_channel', $1, true)", [input.sourceChannel]);
    const result = await client.query(
      `
      WITH grant_row AS MATERIALIZED (
        SELECT delegation.id, delegation.response_id, delegation.source_channel
        FROM ai_platform.ai_core_mcp_ack_delegations AS delegation
        WHERE delegation.response_id = $1::uuid
          AND delegation.source_channel = $2
          AND delegation.delegate_channel = $3
          AND delegation.approved_by_user_id = $4
          AND delegation.expires_at > now()
          AND delegation.consumed_at IS NULL
          AND delegation.revoked_at IS NULL
        FOR UPDATE
      ),
      acknowledged AS (
        UPDATE ai_platform.ai_coding_bridge_responses AS response
        SET acknowledged_at = COALESCE(response.acknowledged_at, now())
        FROM grant_row, ai_platform.ai_coding_bridge_commands AS command
        WHERE response.id = grant_row.response_id
          AND response.command_id = command.id
          AND response.kind = 'COMPLETED'
          AND response.acknowledged_at IS NULL
          AND command.metadata_json ->> 'conversationId' = grant_row.source_channel
          AND command.metadata_json ->> 'e2eCode' = 'E2E_VERIFIED'
          AND command.metadata_json ->> 'deliveryCode' = 'DELIVERY_CONFIRMED'
        RETURNING response.id, response.command_id, response.kind, response.acknowledged_at
      ),
      marked AS (
        UPDATE ai_platform.ai_coding_bridge_commands AS command
        SET metadata_json = COALESCE(command.metadata_json, '{}'::jsonb) ||
          jsonb_build_object(
            'deliveryCode', 'DELIVERY_CONFIRMED',
            'e2eCode', 'MCP_ACK_VERIFIED',
            'mcpAckResponseId', acknowledged.id::text,
            'mcpAckConversationId', $2::text,
            'mcpAckDelegatedByOwner', $4::integer,
            'mcpAcknowledgedAt', acknowledged.acknowledged_at::text
          ),
          updated_at = now()
        FROM acknowledged
        WHERE command.id = acknowledged.command_id
        RETURNING command.id
      ),
      finalized AS (
        UPDATE public.ai_execution_jobs AS execution
        SET final_ack_verified = TRUE,
            status = 'completed',
            progress = 100,
            completed_at = COALESCE(execution.completed_at, now()),
            metadata = COALESCE(execution.metadata, '{}'::jsonb) ||
              jsonb_build_object(
                'finalAckResponseId', acknowledged.id::text,
                'finalAckConversationId', $2::text,
                'finalAckDelegatedByOwner', $4::integer,
                'finalAckAt', acknowledged.acknowledged_at::text
              ),
            updated_at = now()
        FROM acknowledged
        WHERE execution.command_id = acknowledged.command_id
          AND acknowledged.kind = 'COMPLETED'
          AND execution.callback_verified IS TRUE
          AND execution.attestation_verified IS TRUE
        RETURNING execution.id
      ),
      consumed AS (
        UPDATE ai_platform.ai_core_mcp_ack_delegations AS delegation
        SET consumed_at = now()
        FROM acknowledged
        WHERE delegation.response_id = acknowledged.id
          AND delegation.delegate_channel = $3
          AND delegation.consumed_at IS NULL
        RETURNING delegation.response_id
      )
      SELECT acknowledged.id::text
      FROM acknowledged
      JOIN marked ON true
      JOIN consumed ON consumed.response_id = acknowledged.id
      `,
      [input.responseId, input.sourceChannel, input.delegateChannel, input.ownerUserId],
    );
    await client.query("COMMIT");
    return result.rowCount === 1;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

        AND length(callback.signature_b64) > 40
    ),
    same_source AS (
      SELECT source_channel
      FROM eligible
      GROUP BY source_channel
      HAVING count(*) = cardinality($1::uuid[])
    ),
    inserted AS (
      INSERT INTO ai_platform.ai_core_mcp_ack_delegations
        (response_id, source_channel, delegate_channel, approved_by_user_id, expires_at, reason)
      SELECT eligible.response_id, eligible.source_channel, $2, $3,
             now() + interval '15 minutes', $5
      FROM eligible
      JOIN same_source USING (source_channel)
      RETURNING response_id, source_channel, expires_at
    )
    SELECT response_id::text, source_channel, expires_at::text FROM inserted
    `,
    [input.responseIds, input.delegateChannel, input.approvedByUserId, HISTORICAL_WORKER, reason],
  );
  if (result.rows.length !== input.responseIds.length) {
    throw new Error("MCP_ACK_DELEGATION_EVIDENCE_MISMATCH");
  }
  const sourceChannels = new Set(result.rows.map((row) => row.source_channel));
  if (sourceChannels.size !== 1) throw new Error("MCP_ACK_DELEGATION_SOURCE_CHANNEL_MISMATCH");
  return {
    authorized: true as const,
    responseIds: result.rows.map((row) => row.response_id),
    sourceChannel: result.rows[0]!.source_channel,
    delegateChannel: input.delegateChannel,
    approvedByUserId: input.approvedByUserId,
    expiresAt: result.rows[0]!.expires_at,
    maxAcknowledgements: result.rows.length,
  };
}

/**
 * Consumes one exact Owner grant and writes the normal durable MCP ACK in one
 * database transaction. The original command channel remains unchanged.
 */
export async function acknowledgeDelegatedHistoricalMcpEvent(input: {
  responseId: string;
  sourceChannel: string;
  delegateChannel: string;
  ownerUserId: number;
  requestHost: string;
}): Promise<boolean> {
  const host = input.requestHost.trim().toLowerCase().replace(/:\\d+$/, "");
  if (!DEV_HOSTS.has(host) || !UUID.test(input.responseId) ||
      !CHANNEL.test(input.sourceChannel) || !CHANNEL.test(input.delegateChannel) ||
      input.sourceChannel === input.delegateChannel ||
      !Number.isSafeInteger(input.ownerUserId) || input.ownerUserId <= 0) {
    return false;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.ai_core_mcp_channel', $1, true)", [input.sourceChannel]);
    const result = await client.query(
      `
      WITH grant_row AS MATERIALIZED (
        SELECT delegation.id, delegation.response_id, delegation.source_channel
        FROM ai_platform.ai_core_mcp_ack_delegations AS delegation
        WHERE delegation.response_id = $1::uuid
          AND delegation.source_channel = $2
          AND delegation.delegate_channel = $3
          AND delegation.approved_by_user_id = $4
          AND delegation.expires_at > now()
          AND delegation.consumed_at IS NULL
          AND delegation.revoked_at IS NULL
        FOR UPDATE
      ),
      acknowledged AS (
        UPDATE ai_platform.ai_coding_bridge_responses AS response
        SET acknowledged_at = COALESCE(response.acknowledged_at, now())
        FROM grant_row, ai_platform.ai_coding_bridge_commands AS command
        WHERE response.id = grant_row.response_id
          AND response.command_id = command.id
          AND response.kind = 'COMPLETED'
          AND response.acknowledged_at IS NULL
          AND command.metadata_json ->> 'conversationId' = grant_row.source_channel
          AND command.metadata_json ->> 'e2eCode' = 'E2E_VERIFIED'
          AND command.metadata_json ->> 'deliveryCode' = 'DELIVERY_CONFIRMED'
        RETURNING response.id, response.command_id, response.kind, response.acknowledged_at
      ),
      marked AS (
        UPDATE ai_platform.ai_coding_bridge_commands AS command
        SET metadata_json = COALESCE(command.metadata_json, '{}'::jsonb) ||
          jsonb_build_object(
            'deliveryCode', 'DELIVERY_CONFIRMED',
            'e2eCode', 'MCP_ACK_VERIFIED',
            'mcpAckResponseId', acknowledged.id::text,
            'mcpAckConversationId', $2::text,
            'mcpAckDelegatedByOwner', $4::integer,
            'mcpAcknowledgedAt', acknowledged.acknowledged_at::text
          ),
          updated_at = now()
        FROM acknowledged
        WHERE command.id = acknowledged.command_id
        RETURNING command.id
      ),
      finalized AS (
        UPDATE public.ai_execution_jobs AS execution
        SET final_ack_verified = TRUE,
            status = 'completed',
            progress = 100,
            completed_at = COALESCE(execution.completed_at, now()),
            metadata = COALESCE(execution.metadata, '{}'::jsonb) ||
              jsonb_build_object(
                'finalAckResponseId', acknowledged.id::text,
                'finalAckConversationId', $2::text,
                'finalAckDelegatedByOwner', $4::integer,
                'finalAckAt', acknowledged.acknowledged_at::text
              ),
            updated_at = now()
        FROM acknowledged
        WHERE execution.command_id = acknowledged.command_id
          AND acknowledged.kind = 'COMPLETED'
          AND execution.callback_verified IS TRUE
          AND execution.attestation_verified IS TRUE
        RETURNING execution.id
      ),
      consumed AS (
        UPDATE ai_platform.ai_core_mcp_ack_delegations AS delegation
        SET consumed_at = now()
        FROM acknowledged
        WHERE delegation.response_id = acknowledged.id
          AND delegation.delegate_channel = $3
          AND delegation.consumed_at IS NULL
        RETURNING delegation.response_id
      )
      SELECT acknowledged.id::text
      FROM acknowledged
      JOIN marked ON true
      JOIN consumed ON consumed.response_id = acknowledged.id
      `,
      [input.responseId, input.sourceChannel, input.delegateChannel, input.ownerUserId],
    );
    await client.query("COMMIT");
    return result.rowCount === 1;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

              AND length(callback.signature_b64) > 40
          )
        RETURNING response.id, response.command_id, response.kind, response.acknowledged_at
      ),
      marked AS (
        UPDATE ai_platform.ai_coding_bridge_commands AS command
        SET metadata_json = COALESCE(command.metadata_json, '{}'::jsonb) ||
          jsonb_build_object(
            'deliveryCode', 'DELIVERY_CONFIRMED',
            'e2eCode', 'MCP_ACK_VERIFIED',
            'mcpAckResponseId', acknowledged.id::text,
            'mcpAckConversationId', $2::text,
            'mcpAckDelegatedByOwner', $4::integer,
            'mcpAcknowledgedAt', acknowledged.acknowledged_at::text
          ),
          updated_at = now()
        FROM acknowledged
        WHERE command.id = acknowledged.command_id
        RETURNING command.id
      ),
      finalized AS (
        UPDATE public.ai_execution_jobs AS execution
        SET final_ack_verified = TRUE,
            status = 'completed',
            progress = 100,
            completed_at = COALESCE(execution.completed_at, now()),
            metadata = COALESCE(execution.metadata, '{}'::jsonb) ||
              jsonb_build_object(
                'finalAckResponseId', acknowledged.id::text,
                'finalAckConversationId', $2::text,
                'finalAckDelegatedByOwner', $4::integer,
                'finalAckAt', acknowledged.acknowledged_at::text
              ),
            updated_at = now()
        FROM acknowledged
        WHERE execution.command_id = acknowledged.command_id
          AND acknowledged.kind = 'COMPLETED'
          AND execution.callback_verified IS TRUE
          AND execution.attestation_verified IS TRUE
        RETURNING execution.id
      ),
      consumed AS (
        UPDATE ai_platform.ai_core_mcp_ack_delegations AS delegation
        SET consumed_at = now()
        FROM acknowledged
        WHERE delegation.response_id = acknowledged.id
          AND delegation.delegate_channel = $3
          AND delegation.consumed_at IS NULL
        RETURNING delegation.response_id
      )
      SELECT acknowledged.id::text
      FROM acknowledged
      JOIN marked ON true
      JOIN consumed ON consumed.response_id = acknowledged.id
      `,
      [input.responseId, input.sourceChannel, input.delegateChannel, input.ownerUserId],
    );
    await client.query("COMMIT");
    return result.rowCount === 1;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

        AND command.metadata_json ->> 'conversationId' <> $2
        AND command.metadata_json ->> 'targetConversationId' = callback.conversation_id::text
        AND callback.event_id = command.metadata_json ->> 'eventId'
        AND callback.worker_id = $4
        AND callback.verified_at IS NOT NULL
        AND callback.assistant_message_id IS NOT NULL
        AND callback.response_hash ~ '^[a-f0-9]{64}
    ),
    same_source AS (
      SELECT source_channel
      FROM eligible
      GROUP BY source_channel
      HAVING count(*) = cardinality($1::uuid[])
    ),
    inserted AS (
      INSERT INTO ai_platform.ai_core_mcp_ack_delegations
        (response_id, source_channel, delegate_channel, approved_by_user_id, expires_at, reason)
      SELECT eligible.response_id, eligible.source_channel, $2, $3,
             now() + interval '15 minutes', $5
      FROM eligible
      JOIN same_source USING (source_channel)
      RETURNING response_id, source_channel, expires_at
    )
    SELECT response_id::text, source_channel, expires_at::text FROM inserted
    `,
    [input.responseIds, input.delegateChannel, input.approvedByUserId, HISTORICAL_WORKER, reason],
  );
  if (result.rows.length !== input.responseIds.length) {
    throw new Error("MCP_ACK_DELEGATION_EVIDENCE_MISMATCH");
  }
  const sourceChannels = new Set(result.rows.map((row) => row.source_channel));
  if (sourceChannels.size !== 1) throw new Error("MCP_ACK_DELEGATION_SOURCE_CHANNEL_MISMATCH");
  return {
    authorized: true as const,
    responseIds: result.rows.map((row) => row.response_id),
    sourceChannel: result.rows[0]!.source_channel,
    delegateChannel: input.delegateChannel,
    approvedByUserId: input.approvedByUserId,
    expiresAt: result.rows[0]!.expires_at,
    maxAcknowledgements: result.rows.length,
  };
}

/**
 * Consumes one exact Owner grant and writes the normal durable MCP ACK in one
 * database transaction. The original command channel remains unchanged.
 */
export async function acknowledgeDelegatedHistoricalMcpEvent(input: {
  responseId: string;
  sourceChannel: string;
  delegateChannel: string;
  ownerUserId: number;
  requestHost: string;
}): Promise<boolean> {
  const host = input.requestHost.trim().toLowerCase().replace(/:\\d+$/, "");
  if (!DEV_HOSTS.has(host) || !UUID.test(input.responseId) ||
      !CHANNEL.test(input.sourceChannel) || !CHANNEL.test(input.delegateChannel) ||
      input.sourceChannel === input.delegateChannel ||
      !Number.isSafeInteger(input.ownerUserId) || input.ownerUserId <= 0) {
    return false;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.ai_core_mcp_channel', $1, true)", [input.sourceChannel]);
    const result = await client.query(
      `
      WITH grant_row AS MATERIALIZED (
        SELECT delegation.id, delegation.response_id, delegation.source_channel
        FROM ai_platform.ai_core_mcp_ack_delegations AS delegation
        WHERE delegation.response_id = $1::uuid
          AND delegation.source_channel = $2
          AND delegation.delegate_channel = $3
          AND delegation.approved_by_user_id = $4
          AND delegation.expires_at > now()
          AND delegation.consumed_at IS NULL
          AND delegation.revoked_at IS NULL
        FOR UPDATE
      ),
      acknowledged AS (
        UPDATE ai_platform.ai_coding_bridge_responses AS response
        SET acknowledged_at = COALESCE(response.acknowledged_at, now())
        FROM grant_row, ai_platform.ai_coding_bridge_commands AS command
        WHERE response.id = grant_row.response_id
          AND response.command_id = command.id
          AND response.kind = 'COMPLETED'
          AND response.acknowledged_at IS NULL
          AND command.metadata_json ->> 'conversationId' = grant_row.source_channel
          AND command.metadata_json ->> 'e2eCode' = 'E2E_VERIFIED'
          AND command.metadata_json ->> 'deliveryCode' = 'DELIVERY_CONFIRMED'
        RETURNING response.id, response.command_id, response.kind, response.acknowledged_at
      ),
      marked AS (
        UPDATE ai_platform.ai_coding_bridge_commands AS command
        SET metadata_json = COALESCE(command.metadata_json, '{}'::jsonb) ||
          jsonb_build_object(
            'deliveryCode', 'DELIVERY_CONFIRMED',
            'e2eCode', 'MCP_ACK_VERIFIED',
            'mcpAckResponseId', acknowledged.id::text,
            'mcpAckConversationId', $2::text,
            'mcpAckDelegatedByOwner', $4::integer,
            'mcpAcknowledgedAt', acknowledged.acknowledged_at::text
          ),
          updated_at = now()
        FROM acknowledged
        WHERE command.id = acknowledged.command_id
        RETURNING command.id
      ),
      finalized AS (
        UPDATE public.ai_execution_jobs AS execution
        SET final_ack_verified = TRUE,
            status = 'completed',
            progress = 100,
            completed_at = COALESCE(execution.completed_at, now()),
            metadata = COALESCE(execution.metadata, '{}'::jsonb) ||
              jsonb_build_object(
                'finalAckResponseId', acknowledged.id::text,
                'finalAckConversationId', $2::text,
                'finalAckDelegatedByOwner', $4::integer,
                'finalAckAt', acknowledged.acknowledged_at::text
              ),
            updated_at = now()
        FROM acknowledged
        WHERE execution.command_id = acknowledged.command_id
          AND acknowledged.kind = 'COMPLETED'
          AND execution.callback_verified IS TRUE
          AND execution.attestation_verified IS TRUE
        RETURNING execution.id
      ),
      consumed AS (
        UPDATE ai_platform.ai_core_mcp_ack_delegations AS delegation
        SET consumed_at = now()
        FROM acknowledged
        WHERE delegation.response_id = acknowledged.id
          AND delegation.delegate_channel = $3
          AND delegation.consumed_at IS NULL
        RETURNING delegation.response_id
      )
      SELECT acknowledged.id::text
      FROM acknowledged
      JOIN marked ON true
      JOIN consumed ON consumed.response_id = acknowledged.id
      `,
      [input.responseId, input.sourceChannel, input.delegateChannel, input.ownerUserId],
    );
    await client.query("COMMIT");
    return result.rowCount === 1;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

        AND length(callback.signature_b64) > 40
    ),
    same_source AS (
      SELECT source_channel
      FROM eligible
      GROUP BY source_channel
      HAVING count(*) = cardinality($1::uuid[])
    ),
    inserted AS (
      INSERT INTO ai_platform.ai_core_mcp_ack_delegations
        (response_id, source_channel, delegate_channel, approved_by_user_id, expires_at, reason)
      SELECT eligible.response_id, eligible.source_channel, $2, $3,
             now() + interval '15 minutes', $5
      FROM eligible
      JOIN same_source USING (source_channel)
      RETURNING response_id, source_channel, expires_at
    )
    SELECT response_id::text, source_channel, expires_at::text FROM inserted
    `,
    [input.responseIds, input.delegateChannel, input.approvedByUserId, HISTORICAL_WORKER, reason],
  );
  if (result.rows.length !== input.responseIds.length) {
    throw new Error("MCP_ACK_DELEGATION_EVIDENCE_MISMATCH");
  }
  const sourceChannels = new Set(result.rows.map((row) => row.source_channel));
  if (sourceChannels.size !== 1) throw new Error("MCP_ACK_DELEGATION_SOURCE_CHANNEL_MISMATCH");
  return {
    authorized: true as const,
    responseIds: result.rows.map((row) => row.response_id),
    sourceChannel: result.rows[0]!.source_channel,
    delegateChannel: input.delegateChannel,
    approvedByUserId: input.approvedByUserId,
    expiresAt: result.rows[0]!.expires_at,
    maxAcknowledgements: result.rows.length,
  };
}

/**
 * Consumes one exact Owner grant and writes the normal durable MCP ACK in one
 * database transaction. The original command channel remains unchanged.
 */
export async function acknowledgeDelegatedHistoricalMcpEvent(input: {
  responseId: string;
  sourceChannel: string;
  delegateChannel: string;
  ownerUserId: number;
  requestHost: string;
}): Promise<boolean> {
  const host = input.requestHost.trim().toLowerCase().replace(/:\\d+$/, "");
  if (!DEV_HOSTS.has(host) || !UUID.test(input.responseId) ||
      !CHANNEL.test(input.sourceChannel) || !CHANNEL.test(input.delegateChannel) ||
      input.sourceChannel === input.delegateChannel ||
      !Number.isSafeInteger(input.ownerUserId) || input.ownerUserId <= 0) {
    return false;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.ai_core_mcp_channel', $1, true)", [input.sourceChannel]);
    const result = await client.query(
      `
      WITH grant_row AS MATERIALIZED (
        SELECT delegation.id, delegation.response_id, delegation.source_channel
        FROM ai_platform.ai_core_mcp_ack_delegations AS delegation
        WHERE delegation.response_id = $1::uuid
          AND delegation.source_channel = $2
          AND delegation.delegate_channel = $3
          AND delegation.approved_by_user_id = $4
          AND delegation.expires_at > now()
          AND delegation.consumed_at IS NULL
          AND delegation.revoked_at IS NULL
        FOR UPDATE
      ),
      acknowledged AS (
        UPDATE ai_platform.ai_coding_bridge_responses AS response
        SET acknowledged_at = COALESCE(response.acknowledged_at, now())
        FROM grant_row, ai_platform.ai_coding_bridge_commands AS command
        WHERE response.id = grant_row.response_id
          AND response.command_id = command.id
          AND response.kind = 'COMPLETED'
          AND response.acknowledged_at IS NULL
          AND command.metadata_json ->> 'conversationId' = grant_row.source_channel
          AND command.metadata_json ->> 'e2eCode' = 'E2E_VERIFIED'
          AND command.metadata_json ->> 'deliveryCode' = 'DELIVERY_CONFIRMED'
        RETURNING response.id, response.command_id, response.kind, response.acknowledged_at
      ),
      marked AS (
        UPDATE ai_platform.ai_coding_bridge_commands AS command
        SET metadata_json = COALESCE(command.metadata_json, '{}'::jsonb) ||
          jsonb_build_object(
            'deliveryCode', 'DELIVERY_CONFIRMED',
            'e2eCode', 'MCP_ACK_VERIFIED',
            'mcpAckResponseId', acknowledged.id::text,
            'mcpAckConversationId', $2::text,
            'mcpAckDelegatedByOwner', $4::integer,
            'mcpAcknowledgedAt', acknowledged.acknowledged_at::text
          ),
          updated_at = now()
        FROM acknowledged
        WHERE command.id = acknowledged.command_id
        RETURNING command.id
      ),
      finalized AS (
        UPDATE public.ai_execution_jobs AS execution
        SET final_ack_verified = TRUE,
            status = 'completed',
            progress = 100,
            completed_at = COALESCE(execution.completed_at, now()),
            metadata = COALESCE(execution.metadata, '{}'::jsonb) ||
              jsonb_build_object(
                'finalAckResponseId', acknowledged.id::text,
                'finalAckConversationId', $2::text,
                'finalAckDelegatedByOwner', $4::integer,
                'finalAckAt', acknowledged.acknowledged_at::text
              ),
            updated_at = now()
        FROM acknowledged
        WHERE execution.command_id = acknowledged.command_id
          AND acknowledged.kind = 'COMPLETED'
          AND execution.callback_verified IS TRUE
          AND execution.attestation_verified IS TRUE
        RETURNING execution.id
      ),
      consumed AS (
        UPDATE ai_platform.ai_core_mcp_ack_delegations AS delegation
        SET consumed_at = now()
        FROM acknowledged
        WHERE delegation.response_id = acknowledged.id
          AND delegation.delegate_channel = $3
          AND delegation.consumed_at IS NULL
        RETURNING delegation.response_id
      )
      SELECT acknowledged.id::text
      FROM acknowledged
      JOIN marked ON true
      JOIN consumed ON consumed.response_id = acknowledged.id
      `,
      [input.responseId, input.sourceChannel, input.delegateChannel, input.ownerUserId],
    );
    await client.query("COMMIT");
    return result.rowCount === 1;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
