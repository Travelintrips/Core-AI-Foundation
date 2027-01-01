// DEV-only observer for the historical ChatGPT Event Wake Canary.
// Never creates a command, emits a completion, acknowledges a response, or wakes GPT.
import { pathToFileURL } from 'node:url';
export const DEV_BASE = 'https://dev.cstlogistic.co.id/api';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function assessReadback(row, expected) {
  if (!UUID.test(expected?.commandId ?? '') || !UUID.test(expected?.responseId ?? ''))
    return 'INVALID_OFFICIAL_IDENTIFIERS';
  if (row?.source !== 'DEV_DB_RESPONSE_BY_ID' || row.id !== expected.responseId ||
      row.commandId !== expected.commandId || row.kind !== 'COMPLETED')
    return 'RESPONSE_IDENTITY_MISMATCH';
  if (row.e2eCode !== 'E2E_VERIFIED' || row.deliveryCode !== 'DELIVERY_CONFIRMED' ||
      row.verifiedAssistantReply !== true || row.browserPairingVerified !== true)
    return 'WAKE_EVIDENCE_INCOMPLETE';
  if (typeof row.acknowledgedAt !== 'string' || !Number.isFinite(Date.parse(row.acknowledgedAt)))
    return 'RESPONSE_ACK_PENDING';
  // The current projection does not expose owner/event correlation or the
  // independently persisted execution Final ACK. Do not promote this result.
  return 'RESPONSE_ACK_READBACK_VERIFIED_FINAL_ACK_UNVERIFIED';
}

export async function observeDevWake({commandId,responseId,readbackKey,base=DEV_BASE,fetchImpl=fetch}) {
  if (base !== DEV_BASE) return 'DEV_HOST_REQUIRED';
  if (!UUID.test(commandId ?? '') || !UUID.test(responseId ?? '')) return 'INVALID_OFFICIAL_IDENTIFIERS';
  if (typeof readbackKey !== 'string' || !readbackKey.trim()) return 'DEV_AUTH_NOT_PROVISIONED';
  const url = DEV_BASE + '/ai/coding/bridge/responses/' + responseId + '/readback';
  try {
    const response = await fetchImpl(url, {
      method:'GET', redirect:'error', cache:'no-store',
      headers:{'x-admin-api-key':readbackKey,accept:'application/json'},
      signal:AbortSignal.timeout(10000),
    });
    if (!response.ok) return response.status === 401 || response.status === 403 ?
      'DEV_AUTH_DENIED' : 'DEV_READBACK_UNAVAILABLE';
    return assessReadback(await response.json(),{commandId,responseId});
  } catch { return 'DEV_READBACK_UNAVAILABLE'; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result=await observeDevWake({
    commandId:process.env.DEV_EVENT_CANARY_COMMAND_ID,
    responseId:process.env.DEV_EVENT_CANARY_RESPONSE_ID,
    readbackKey:process.env.DEV_EVENT_CANARY_READBACK_KEY,
  });
  console.log(result);
  // No result from this partial projection constitutes the requested E2E.
  process.exitCode=1;
}
