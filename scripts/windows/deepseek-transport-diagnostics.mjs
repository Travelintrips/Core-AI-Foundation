const TRANSPORT_CODES = Object.freeze({
  ENOTFOUND:"DNS", EAI_AGAIN:"DNS", EAI_FAIL:"DNS",
  CERT_HAS_EXPIRED:"TLS", CERT_NOT_YET_VALID:"TLS", DEPTH_ZERO_SELF_SIGNED_CERT:"TLS", SELF_SIGNED_CERT_IN_CHAIN:"TLS", UNABLE_TO_VERIFY_LEAF_SIGNATURE:"TLS", UNABLE_TO_GET_ISSUER_CERT_LOCALLY:"TLS", ERR_TLS_CERT_ALTNAME_INVALID:"TLS", ERR_SSL_WRONG_VERSION_NUMBER:"TLS",
  ETIMEDOUT:"TIMEOUT", UND_ERR_CONNECT_TIMEOUT:"TIMEOUT", UND_ERR_HEADERS_TIMEOUT:"TIMEOUT", UND_ERR_BODY_TIMEOUT:"TIMEOUT",
  UND_ERR_PRX_TLS:"PROXY", UND_ERR_PROXY:"PROXY",
  ERR_INVALID_URL:"CONFIGURATION", ERR_INVALID_ARG_TYPE:"CONFIGURATION", ERR_INVALID_PROTOCOL:"CONFIGURATION", UND_ERR_INVALID_ARG:"CONFIGURATION", DEEPSEEK_STREAM_CONTENT_TYPE:"CONFIGURATION",
  ECONNRESET:"TRANSPORT", ECONNREFUSED:"TRANSPORT", EHOSTUNREACH:"TRANSPORT", ENETUNREACH:"TRANSPORT", EPIPE:"TRANSPORT", UND_ERR_SOCKET:"TRANSPORT", UND_ERR_ABORTED:"ABORTED", DEEPSEEK_SSE_FRAME_TOO_LARGE:"TRANSPORT",
});
// Only finite, allowlisted names and codes are logged; never message, stack, URL, headers or body.
export function describeTransportError(error) {
  const names = new Set(["Error","TypeError","RangeError","AggregateError","AbortError","TimeoutError"]);
  const type = names.has(error?.name) ? error.name : "Error";
  const pending = [error]; const seen = new Set(); const codes = [];
  let timedOut = false; let aborted = false;
  while (pending.length && seen.size < 16) {
    const item = pending.shift(); if (!item || typeof item !== "object" || seen.has(item)) continue;
    seen.add(item); timedOut ||= item.name === "TimeoutError"; aborted ||= item.name === "AbortError";
    if (Object.hasOwn(TRANSPORT_CODES, item.code) && !codes.includes(item.code)) codes.push(item.code);
    if (item.cause) pending.push(item.cause);
    if (Array.isArray(item.errors)) pending.push(...item.errors.slice(0, 8));
  }
  const categories = [...new Set(codes.map(c => TRANSPORT_CODES[c]))];
  if (timedOut && !categories.includes("TIMEOUT")) categories.push("TIMEOUT");
  if (aborted && !categories.includes("ABORTED")) categories.push("ABORTED");
  if (!categories.length) categories.push("UNKNOWN");
  return "type=" + type + " category=" + categories.join(",") + " code=" + (codes.join(",") || "NONE");
}
export function httpFailureCategory(status) {
  return status === 407 ? "PROXY" : status === 401 || status === 403 ? "AUTH" : status >= 300 && status < 400 ? "REDIRECT" : status === 404 ? "CONFIGURATION" : "HTTP";
}

export function describeRequestFailure(error) {
  if (Number.isInteger(error?.httpStatus) && error.httpStatus>=100 && error.httpStatus<=599) return 'HTTP status='+error.httpStatus+' category='+httpFailureCategory(error.httpStatus);
  return describeTransportError(error);
}
export function shouldRetryResultDelivery(error) {
  if(Number.isInteger(error?.httpStatus))return error.httpStatus>=500 && error.httpStatus<=599;
  const diagnostic=describeTransportError(error);
  return !/category=(?:[^ ]*,)?(?:CONFIGURATION|TLS|PROXY|ABORTED)(?:,| )/.test(diagnostic);
}
export function resultDeliveryOutcome(delivered,commandId) {
  if(!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(commandId)) throw Error('DELIVERY_COMMAND_ID_INVALID');
  return delivered===true?{exitCode:0,marker:'reported command '+commandId}:{exitCode:1,marker:'UNDELIVERED '+commandId+' -- requires claim recovery'};
}
