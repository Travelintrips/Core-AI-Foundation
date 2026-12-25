/** Pure default-off validation for isolated SC915 issuer preparation. */
import { SC915_TARGET_SHA, SC915_PATCH_SHA256 } from "./sportCenter915ReviewerScope.js";

const DEV_HOST = "dev.cstlogistic.co.id";
const DEV_ORIGIN = "https://" + DEV_HOST;

export function canIssueSc915ReviewerInDev(input: {
  appEnv: unknown; enabled: unknown; approvedSha: unknown;
  approvedPatch: unknown; host: unknown; origin: unknown;
  ownerId: unknown; requestBody: unknown;
}): boolean {
  return input.appEnv === "development" && input.enabled === "true" &&
    input.approvedSha === SC915_TARGET_SHA &&
    input.approvedPatch === SC915_PATCH_SHA256 &&
    input.host === DEV_HOST && input.origin === DEV_ORIGIN &&
    Number.isSafeInteger(input.ownerId) && Number(input.ownerId) > 0 &&
    input.requestBody !== null && typeof input.requestBody === "object" &&
    !Array.isArray(input.requestBody) && Object.keys(input.requestBody).length === 0;
}
