/** Restriction-only policy for AI Core Chat text model selection in DEV.
 *
 * This does not authorize a provider call, job, worker, or deployment.
 * Existing internal-only and provider/admission checks remain authoritative.
 * The optional cost switch cannot relax an existing restriction.
 */
type Env = Readonly<Record<string, string | undefined>>;

export type AiCoreChatTextCostPolicy =
  | { cloudTextBlocked: true; reason: "DEV_INTERNAL_ONLY_CLOUD_PROVIDER_DISABLED" |
      "DEV_TEXT_CLOUD_COST_OFF" | "DEV_TEXT_CLOUD_COST_CONFIG_INVALID" }
  | { cloudTextBlocked: false; reason: "EXISTING_MODEL_CHECKS_REQUIRED" };

export function readAiCoreChatTextCostPolicy(env: Env = process.env): AiCoreChatTextCostPolicy {
  // Preserve the current internal-only boundary exactly, including its
  // behavior when APP_ENV or NODE_ENV is absent.
  if (env["NODE_ENV"] !== "production") {
    if (env["AI_CORE_DEV_EXECUTION_MODE"] === "internal-only") {
      return { cloudTextBlocked: true, reason: "DEV_INTERNAL_ONLY_CLOUD_PROVIDER_DISABLED" };
    }
    // The added switch is DEV text-only. Inherit is not an enable/approval.
    const costMode = env["AI_CORE_CHAT_TEXT_CLOUD_COST_MODE"];
    if (costMode !== undefined && costMode !== "inherit") {
      return {
        cloudTextBlocked: true,
        reason: costMode === "off"
          ? "DEV_TEXT_CLOUD_COST_OFF"
          : "DEV_TEXT_CLOUD_COST_CONFIG_INVALID",
      };
    }
  }
  return { cloudTextBlocked: false, reason: "EXISTING_MODEL_CHECKS_REQUIRED" };
}

/** Descriptive configuration only: do not infer connectivity or permission. */
export function describeAiCoreChatTextCostPolicy(env: Env = process.env) {
  return {
    scope: "AI_CORE_CHAT_TEXT_MODEL_SELECTION_ONLY" as const,
    ...readAiCoreChatTextCostPolicy(env),
    providerAuthorization: "EXISTING_CHECKS_REQUIRED" as const,
    communicationAuthorization: "EXISTING_CHECKS_REQUIRED" as const,
    workerAuthorization: "EXISTING_CHECKS_REQUIRED" as const,
    deploymentAuthorization: "EXISTING_CHECKS_REQUIRED" as const,
    authorizationGranted: false as const,
  };
}
