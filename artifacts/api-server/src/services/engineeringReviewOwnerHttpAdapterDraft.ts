/**
 * CST-DEV Issue #1947 — UNMOUNTED TEST-ONLY HTTP input boundary.
 * NOT a router: no application mount, DB role grant, real Owner approval,
 * credentials, dispatch, merge or deployment. Only invokes a trusted
 * test-only Owner intent boundary after parsing a tightly limited request.
 *
 * The eventual authorized Express adapter must independently secure proxy
 * Host, HTTP parser limits, Origin, session cookie, and CSRF verifier.
 */
import {
  OWNER_ATOMIC_DRAFT_INTENT,
  type AtomicDraftResult,
} from "./engineeringReviewOwnerAtomicIntentDraft.js";
import type {
  TrustedOwnerDraftBrowserContext,
  TrustedOwnerDraftConsume,
} from "./engineeringReviewTrustedOwnerBoundaryDraft.js";

export const DRAFT_HTTP_ISSUE_PATH =
  "/api/ai/engineering-reviews/issue1947/draft-intent/issue";
export const DRAFT_HTTP_CONSUME_PATH =
  "/api/ai/engineering-reviews/issue1947/draft-intent/consume";

const CSRF_HEADER = "x-cst-owner-csrf";
const SESSION_COOKIE = "internal_session";
const MAX_BODY_BYTES = 2048;
const MAX_COOKIE_HEADER_BYTES = 8192;
const NONCE_PATTERN = /^[a-f0-9]{48}$/;
const JWT_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const CSRF_PATTERN = /^[A-Za-z0-9_-]{16,512}$/;

const BLOCKED_HEADERS = new Set([
  "authorization", "proxy-authorization", "x-admin-key", "x-api-key",
  "x-forwarded-host", "x-original-url", "x-rewrite-url",
  "x-http-method-override", "transfer-encoding",
]);

export type DraftHttpRequest = Readonly<{
  method: string;
  path: string;
  /** Raw name/value pairs obtained from a trusted HTTP server. */
  rawHeaders: readonly string[];
  /** Length measured on raw bytes BEFORE decoding by a limited JSON parser. */
  rawBodyBytes: number;
  /** JSON body from that trusted, size-bounded parser. */
  body: unknown;
}>;

export type DraftHttpBoundary = Readonly<{
  issue(context: TrustedOwnerDraftBrowserContext): Promise<AtomicDraftResult>;
  consume(context: TrustedOwnerDraftConsume): Promise<AtomicDraftResult>;
}>;

export type DraftHttpResult = Readonly<{
  statusCode: number;
  headers: {
    "Cache-Control": "no-store";
    Pragma: "no-cache";
    "Content-Type": "application/json";
    "X-Content-Type-Options": "nosniff";
  };
  body: Readonly<{
    code: string;
    state: "BLOCKED" | "TEST_ONLY";
    nonce?: string;
    expiresAtMs?: number;
    ownerIntentCaptured: boolean;
    ownerApprovalRecorded: false;
    implementationAuthorized: false;
    mergePermitted: false;
    dispatchPermitted: false;
    releaseDecision: "NO_GO";
  }>;
}>;

function response(
  statusCode: number,
  code: string,
  accepted?: AtomicDraftResult,
): DraftHttpResult {
  const eligible = accepted?.state === "TEST_ONLY" &&
    (accepted.code === "DRAFT_NONCE_ISSUED" ||
      accepted.code === "DRAFT_INTENT_CAPTURED");
  const validIssue = accepted?.code === "DRAFT_NONCE_ISSUED" &&
    typeof accepted.nonce === "string" &&
    NONCE_PATTERN.test(accepted.nonce) &&
    Number.isSafeInteger(accepted.expiresAtMs) &&
    Number(accepted.expiresAtMs) > Date.now();
  const success = Boolean(eligible &&
    (accepted?.code === "DRAFT_INTENT_CAPTURED" || validIssue));

  return {
    statusCode: success ? 202 : statusCode,
    headers: {
      "Cache-Control": "no-store",
      Pragma: "no-cache",
      "Content-Type": "application/json",
      "X-Content-Type-Options": "nosniff",
    },
    body: {
      code: success ? accepted!.code : code,
      state: success ? "TEST_ONLY" : "BLOCKED",
      ...(success && validIssue
        ? { nonce: accepted!.nonce, expiresAtMs: accepted!.expiresAtMs }
        : {}),
      ownerIntentCaptured: Boolean(success &&
        accepted?.code === "DRAFT_INTENT_CAPTURED"),
      ownerApprovalRecorded: false,
      implementationAuthorized: false,
      mergePermitted: false,
      dispatchPermitted: false,
      releaseDecision: "NO_GO",
    },
  };
}

function inspectHeaders(raw: readonly string[]): Map<string, string> | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length % 2 !== 0 ||
      raw.length > 120) return null;
  const found = new Map<string, string>();
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i], value = raw[i + 1];
    if (typeof name !== "string" || typeof value !== "string" ||
        !/^[a-zA-Z0-9-]+$/.test(name) ||
        /[\u0000-\u001F\u007F]/.test(value)) return null;
    const normalized = name.toLowerCase();
    if (BLOCKED_HEADERS.has(normalized) || found.has(normalized)) return null;
    found.set(normalized, value);
  }
  return found;
}

function extractSessionCookie(raw: string): string | null {
  if (Buffer.byteLength(raw, "utf8") > MAX_COOKIE_HEADER_BYTES) return null;
  let token: string | null = null;
  for (const part of raw.split(";")) {
    const item = part.trim();
    const equal = item.indexOf("=");
    if (equal <= 0) return null;
    const name = item.slice(0, equal).trim();
    const value = item.slice(equal + 1);
    if (!/^[A-Za-z0-9_-]+$/.test(name)) return null;
    if (name !== SESSION_COOKIE) continue;
    if (token !== null || !JWT_PATTERN.test(value) ||
        value.length < 48 || value.length > 4096) return null;
    token = value;
  }
  return token;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
function expectedOrigin(origin: string): { origin: string; host: string } | null {
  try {
    const u = new URL(origin);
    if (u.protocol !== "https:" || u.origin !== origin || u.username ||
        u.password || u.pathname !== "/" || u.search || u.hash || u.port) {
      return null;
    }
    return { origin, host: u.host };
  } catch {
    return null;
  }
}

/**
 * Only composes an inert HTTP response description, NOT a running server.
 * allowedOrigin and boundary MUST be supplied by trusted server code.
 */
export function createEngineeringReviewOwnerHttpAdapterDraft(
  allowedOrigin: string,
  boundary: DraftHttpBoundary,
) {
  const expected = expectedOrigin(allowedOrigin);

  async function handle(request: DraftHttpRequest): Promise<DraftHttpResult> {
    if (!expected || !request || typeof request !== "object" ||
        request.method !== "POST" ||
        ![DRAFT_HTTP_ISSUE_PATH, DRAFT_HTTP_CONSUME_PATH].includes(request.path)) {
      return response(404, "DRAFT_ROUTE_NOT_AVAILABLE");
    }
    const h = inspectHeaders(request.rawHeaders);
    if (!h) return response(400, "DRAFT_HEADERS_INVALID");
    if (h.get("host") !== expected.host ||
        h.get("origin") !== expected.origin) {
      return response(403, "DRAFT_ORIGIN_INVALID");
    }
    if (h.get("content-type") !== "application/json" ||
        !/^(?:0|[1-9][0-9]{0,3})$/.test(h.get("content-length") ?? "")) {
      return response(400, "DRAFT_JSON_REQUIRED");
    }
    const length = Number(h.get("content-length"));
    if (!Number.isSafeInteger(request.rawBodyBytes) ||
        request.rawBodyBytes !== length ||
        length <= 0 || length > MAX_BODY_BYTES) {
      return response(400, "DRAFT_BODY_SIZE_INVALID");
    }
    const cookieHeader = h.get("cookie");
    const token = cookieHeader ? extractSessionCookie(cookieHeader) : null;
    if (!token) return response(401, "DRAFT_OWNER_SESSION_REQUIRED");
    const csrfToken = h.get(CSRF_HEADER);
    if (!csrfToken || !CSRF_PATTERN.test(csrfToken)) {
      return response(403, "DRAFT_CSRF_REQUIRED");
    }
    if (!isPlainRecord(request.body)) {
      return response(400, "DRAFT_BODY_INVALID");
    }
    const actualKeys = Object.keys(request.body).sort().join(",");
    const issuing = request.path === DRAFT_HTTP_ISSUE_PATH;
    if (issuing ? actualKeys !== "" : actualKeys !== "intent,nonce") {
      return response(400, "DRAFT_BODY_FIELDS_INVALID");
    }

    const context: TrustedOwnerDraftBrowserContext = {
      method: request.method,
      origin: expected.origin,
      sessionCookie: token,
      csrfToken,
    };
    try {
      const res = issuing
        ? await boundary.issue(context)
        : typeof request.body["nonce"] === "string" &&
          NONCE_PATTERN.test(request.body["nonce"]) &&
          request.body["intent"] === OWNER_ATOMIC_DRAFT_INTENT
        ? await boundary.consume({
            ...context,
            nonce: request.body["nonce"],
            intent: OWNER_ATOMIC_DRAFT_INTENT,
          })
        : null;
      if (!res) return response(400, "DRAFT_INTENT_FIELDS_INVALID");
      if (res.ownerApprovalRecorded !== false ||
          res.implementationAuthorized !== false ||
          res.mergePermitted !== false ||
          res.dispatchPermitted !== false ||
          res.releaseDecision !== "NO_GO") {
        return response(503, "DRAFT_AUTHORITY_BOUNDARY_INVALID");
      }
      if (res.state === "BLOCKED") {
        return response(403, "DRAFT_NOT_ELIGIBLE");
      }
      return response(503, "DRAFT_UNEXPECTED_RESPONSE", res);
    } catch {
      return response(503, "DRAFT_BACKEND_UNAVAILABLE");
    }
  }
  return { handle };
}
