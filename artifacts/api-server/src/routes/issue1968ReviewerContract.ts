/** Single source of truth for the Issue #1968 DEV reviewer contract. */
export const ISSUE1968_REVIEWER_NAME = "openclaw-issue1968-reviewer-dev";
export const ISSUE1968_REVIEW_TARGET_REPO = "Travelintrips/AI-Task-Hub";
export const ISSUE1968_REVIEW_TARGET_PR = 360;
export const ISSUE1968_REVIEW_TARGET_SHA = "439574cc0954c3113f593050d908adeae9d6e201";
export const ISSUE1968_REVIEWER_TTL_MS = 10 * 60_000;
export const ISSUE1968_REVIEWER_MAX_LEASE_MINUTES = ISSUE1968_REVIEWER_TTL_MS / 60_000;
export const ISSUE1968_REVIEWER_MAX_MODEL_REQUESTS = 4;
export const ISSUE1968_REVIEWER_COUNTER_KEY = "issue1968_model_requests_used";
