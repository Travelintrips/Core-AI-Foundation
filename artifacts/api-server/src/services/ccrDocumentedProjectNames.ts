/**
 * Read-only advisory vocabulary derived from CST Global Development SOP
 * v1.2.2, canonical commit ba367396384838cf99d226d2b68236f690011170.
 * Additional display spelling follows Hub issue #557. Confirmed public
 * repository names are drawn from the Travelintrips GitHub inventory.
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
  entry("AI_TASK", ["AI Task", "AI-Task-Hub"]),
  entry("AI_CORE", ["Core AI", "AI Core", "Core-AI-Foundation"]),
  entry("SPORT_CENTER", ["Sport Center", "Sport-Center-Admin"]),
  entry("BIZPORTAL", ["BizPortal", "CST-BIZPORTAL"]),
  entry("TENANT", ["Tenant POS"]),
]);

/** Other named SOP scopes are not among the five CCR project labels. */
const OUTSIDE_CCR_SCOPE = Object.freeze(["OpenClaw", "Customer Portal", "Fleet", "WA Gateway"]);
const normalizeWords = (value: string): string =>
  value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export function mentionsOutsideCcrScope(message: string): boolean {
  const words = " " + normalizeWords(message) + " ";
  return OUTSIDE_CCR_SCOPE.some(name => words.includes(" " + normalizeWords(name) + " "));
}
