/** OpenAI is OFF for automated gateway calls unless a dedicated authenticated
 * service identity is explicitly allowlisted in server-owned configuration.
 * HTTP headers, model aliases and client job labels are NEVER authorization.
 * This policy does not assert that a job is manual: dedicated credential custody
 * and an independent Owner release gate remain prerequisites for live activation.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface AuthenticatedService {
  id?: unknown;
  scopes?: unknown;
}

export function allowOpenAiForAuthenticatedService(
  service: unknown,
  mode: unknown = process.env["AI_AGENT_RUNTIME_OPENAI_APPROVAL_MODE"],
  ids: unknown = process.env["AI_AGENT_RUNTIME_OPENAI_APPROVED_SERVICE_IDS"],
): boolean {
  if (mode !== "dedicated-service" ||
      typeof ids !== "string" || !ids || ids.length > 512 ||
      !service || typeof service !== "object" || Array.isArray(service)) return false;

  const record = service as AuthenticatedService;
  const serviceId = record.id;
  if (typeof serviceId !== "string" || !UUID.test(serviceId) ||
      !Array.isArray(record.scopes) ||
      !record.scopes.includes("model:chat")) return false;

  const parsed = ids.split(",").map(x => x.trim());
  if (!parsed.length || parsed.length > 8 ||
      parsed.some(id => !UUID.test(id)) ||
      new Set(parsed.map(x => x.toLowerCase())).size !== parsed.length) return false;

  return parsed.some(id => id.toLowerCase() === serviceId.toLowerCase());
}
