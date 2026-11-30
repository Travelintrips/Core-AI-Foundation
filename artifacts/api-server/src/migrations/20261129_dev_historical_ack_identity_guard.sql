-- DEV-only narrow allowance for the durable Owner-delegated MCP ACK receipt.
-- This does not permit changes to the DELL worker identity, wake binding,
-- command instructions, authority, source, command type, or original timestamps.
CREATE OR REPLACE FUNCTION ai_platform.dev_dell_command_identity_guard_20261020()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'pg_catalog'
AS $function$
BEGIN
  IF NOT (
    COALESCE(OLD.metadata_json ->> 'assignedClientId' = 'openclaw-dell-chatgpt-wake-dev', FALSE)
    OR COALESCE(OLD.metadata_json ? 'wakeBinding', FALSE)
    OR COALESCE(NEW.metadata_json ->> 'assignedClientId' = 'openclaw-dell-chatgpt-wake-dev', FALSE)
    OR COALESCE(NEW.metadata_json ? 'wakeBinding', FALSE)
  ) THEN
    RETURN NEW;
  END IF;

  IF ROW(
    OLD.id, OLD.external_command_id, OLD.source, OLD.command_type, OLD.instruction,
    OLD.authority_json, OLD.received_at, OLD.created_at
  ) IS DISTINCT FROM ROW(
    NEW.id, NEW.external_command_id, NEW.source, NEW.command_type, NEW.instruction,
    NEW.authority_json, NEW.received_at, NEW.created_at
  )
  OR (OLD.metadata_json - ARRAY[
    'claimToken',
    'claimLeaseExpiresAt',
    'claimedBy',
    'claimedAt',
    'completedBy',
    'completedAt',
    'statusCode',
    'deliveryCode',
    'e2eCode',
    'mcpAckResponseId',
    'mcpAckConversationId',
    'mcpAckDelegatedByOwner',
    'mcpAcknowledgedAt'
  ]::text[]) IS DISTINCT FROM
     (NEW.metadata_json - ARRAY[
    'claimToken',
    'claimLeaseExpiresAt',
    'claimedBy',
    'claimedAt',
    'completedBy',
    'completedAt',
    'statusCode',
    'deliveryCode',
    'e2eCode',
    'mcpAckResponseId',
    'mcpAckConversationId',
    'mcpAckDelegatedByOwner',
    'mcpAcknowledgedAt'
  ]::text[])
  THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'DEV_DELL_COMMAND_PROOF_IDENTITY_IMMUTABLE';
  END IF;

  RETURN NEW;
END
$function$;
