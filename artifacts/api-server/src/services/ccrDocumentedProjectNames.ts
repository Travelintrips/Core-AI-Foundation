/**
 * Read-only advisory vocabulary derived from CST Global Development SOP
 * v1.2.2, canonical commit ba367396384838cf99d226d2b68236f690011170.
 * Additional display spelling follows Hub issue #557. Advisory aliases
 * also mirror the five relevant entries in the existing continuation
 * project's source allowlist, base 19eba0f8fcfa042a14c1106becb1fcc557b1151a.
 * The source contract test verifies that reference without importing the
 * operational route. Public repository display names remain labels only.
 *
 * This is NOT the operational project registry, a company binding, a
 * repository selector, or an authorization source. Tenant POS's repository
 * mapping was not verified and is deliberately absent. No runtime
 * activation; explicit caller opt-in only.
 */
import type { CcrRegistryEntry } from "./ccrConversationClassification.js";

const entry = (project: CcrRegistryEntry["project"], aliases: readonly string[]): CcrRegistryEntry =>
  Object.freeze({ project, aliases: Object.freeze([...aliases]) });

export const CCR_DOCUMENTED_PROJECT_NAMES: readonly CcrRegistryEntry[] = Object.freeze([
  entry("AI_TASK", ["AI Task", "AITask", "AI-Task-Hub", "Travelintrips/AI-Task-Hub"]),
  entry("AI_CORE", ["Core AI", "AI Core", "AICore", "Core-AI-Foundation", "Travelintrips/Core-AI-Foundation"]),
  entry("SPORT_CENTER", ["Sport Center", "Sport-Center-Admin", "Travelintrips/Sport-Center-Admin"]),
  entry("BIZPORTAL", ["BizPortal", "CST-BIZPORTAL", "bizportal/bizportal-app"]),
  entry("TENANT", ["Tenant POS", "CST Tenant POS", "proyek Tenant", "Tenant project"]),
]);

/** Other named SOP scopes are not among the five CCR project labels. */
const OUTSIDE_CCR_SCOPE = Object.freeze(["OpenClaw", "Customer Portal", "Fleet", "WA Gateway"]);
const normalizeWords = (value: string): string =>
  value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export function mentionsOutsideCcrScope(message: string): boolean {
  const words = " " + normalizeWords(message) + " ";
  return OUTSIDE_CCR_SCOPE.some(name => words.includes(" " + normalizeWords(name) + " "));
}
