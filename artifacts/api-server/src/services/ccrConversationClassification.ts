/**
 * CCR-01–03 advisory classification. No I/O, registration, or authorization.
 * Registry entries are supplied by a future trusted server adapter, never by
 * chat payloads. A classification is not an execution or approval decision.
 */
import type { AiCoreWorkloadRoute } from "./aiCoreWorkloadRouterService.js";

export type CcrProject = "GENERAL" | "AI_TASK" | "AI_CORE" | "SPORT_CENTER" | "BIZPORTAL" | "TENANT";
export type CcrProjectLabel = CcrProject | "MULTI_PROJECT" | "UNKNOWN";
export type CcrIntent = "Q&A" | "DISKUSI" | "KEPUTUSAN" | "INSTRUKSI_JOB" | "STATUS" | "CONTINUE_JOB" | "UNKNOWN";
export interface CcrRegistryEntry {
  readonly project: CcrProject;
  readonly aliases: readonly string[];
}
export interface CcrAdvisory {
  readonly project: CcrProjectLabel;
  readonly intent: CcrIntent;
  readonly risk: "INFORMATIONAL" | "REVIEW_REQUIRED" | "HOLD";
  readonly next: "ANSWER_ONLY" | "CLARIFY" | "OFFICIAL_REVIEW_REQUIRED";
  readonly authorization: "NOT_EVALUATED";
  readonly automaticDispatch: false;
  readonly registrationPerformed: false;
  readonly continuationVerified: false;
}

const PROJECTS: readonly CcrProject[] = ["GENERAL", "AI_TASK", "AI_CORE", "SPORT_CENTER", "BIZPORTAL", "TENANT"];
const norm = (value: string): string => value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const question = /^(?:apa(?:kah)?|bagaimana|kenapa|mengapa|berapa|siapa|kapan|what|how|why|when|which|who|can|could|is|are|does)\b/i;
const discussion = /^(?:diskusi|diskusikan|mari bahas|mari diskusi|let.s discuss|discuss|brainstorm|bahas)\b/i;
const decision = /^(?:saya setuju|saya tidak setuju|setuju|tidak setuju|keputusan|decision|i agree|i disagree|approved)\b/i;
const status = /^(?:status|progress|progres|cek status|check status|lihat status|show status|cek progress|check progress|cek sampai mana|sampai mana|cek sudah sampai mana)\b/i;
// Shared grammar prevents mixed-intent detection from drifting from intent detection.
const politePrefix = String.raw`(?:tolong\s+|please\s+|silakan\s+|silahkan\s+)?`;
const continuationWords = "(?:lanjut(?:kan)?|continue|resume)";
const instructionWords = "(?:buat(?:kan)?|perbaiki|implement(?:asikan)?|ubah|tambah(?:kan)?|fix|create|refactor|edit|draft|siapkan|prepare|jalankan|run|execute|eksekusi)";
const continuation = new RegExp("^" + politePrefix + continuationWords + "\\b", "i");
const instruction = new RegExp("^" + politePrefix + instructionWords + "\\b", "i");
const negate = /\b(?:jangan|tanpa|tidak boleh|tidak perlu|bukan|do not|don.t|without|never|must not)\b/i;
const uncertain = /\b(?:mungkin|misalnya|contoh|hypothetical|example|jika|kalau|if|maybe)\b/i;
const mixedDirective = new RegExp(
  String.raw`(?:[,.!?;:\r\n]\s*|\b(?:dan|and|lalu|then)\s+)` +
  politePrefix + "(?:" + continuationWords + "|" + instructionWords + ")\\b", "i",
);
const quoted = /["“”`]/;
const operational = /\b(?:merge|deploy|production|produksi|prod|database|worker|receiver|otp|authorization|approval|permission|secret|credential|dispatch|execute|eksekusi)\b/i;
const arithmeticQuestion = /^(?:berapa(?:\s+hasil)?|what\s+is)\s+\d+(?:[.,]\d+)?(?:\s*[+×*/−-]\s*\d+(?:[.,]\d+)?)+\s*\??$/i;
const general = /^(?:halo|hai|hello|hi|terima kasih|thanks|apa itu|what is|jelaskan konsep|explain the concept)\b/i;

function classifyProject(text: string, registry: readonly CcrRegistryEntry[]): CcrProjectLabel {
  const words = norm(text).split(" ").filter(Boolean);
  const found = new Set<CcrProject>();
  const matches: { start: number; end: number }[] = [];
  for (const entry of registry) {
    if (!PROJECTS.includes(entry.project)) continue;
    for (const alias of entry.aliases) {
      const candidate = norm(alias).split(" ").filter(Boolean);
      if (!candidate.length) continue;
      for (let start = 0; start + candidate.length <= words.length; start++) {
        if (candidate.every((word, index) => words[start + index] === word)) {
          found.add(entry.project);
          matches.push({ start, end: start + candidate.length });
        }
      }
    }
  }
  // An explicit project/proyek reference not covered by a recognized alias
  // (or immediately introducing one) must not fall through to GENERAL.
  // This intentionally clarifies generic or incomplete project references,
  // rather than guessing an operational identity.
  const unresolvedProject = words.some((word, index) =>
    (word === "project" || word === "proyek") &&
    !matches.some(match =>
      (match.start <= index && index < match.end) || match.start === index + 1),
  );
  const unresolvedTenant = words.some((word, index) => word === "tenant" &&
    !matches.some(match => match.start <= index && index < match.end));
  if (found.size > 1 || (found.size === 1 && (unresolvedProject || unresolvedTenant))) return "MULTI_PROJECT";
  if (unresolvedProject || unresolvedTenant) return "UNKNOWN";
  if (found.size === 1) return [...found][0]!;
  return general.test(text) || arithmeticQuestion.test(text) ? "GENERAL" : "UNKNOWN";
}

function classifyIntent(text: string): CcrIntent {
  if (question.test(text) || text.endsWith("?")) return "Q&A";
  if (discussion.test(text)) return "DISKUSI";
  if (decision.test(text)) return "KEPUTUSAN";
  if (status.test(text)) return "STATUS";
  if (continuation.test(text)) return "CONTINUE_JOB";
  if (instruction.test(text)) return "INSTRUKSI_JOB";
  return "UNKNOWN";
}

// Reuse supported intent detection for each clause, in either order.
// Retain the stricter mixedDirective guard for a repeated or unclear directive.
// Lexical boundaries are advisory: they do not establish semantic identity.
function hasConflictingClauseIntents(text: string): boolean {
  const clauses = text.split(/[,;:\r\n]+\s*|(?<=[.!?])\s*|\b(?:dan|and|lalu|then)\s+/i);
  const intents = new Set<CcrIntent>();
  for (const clause of clauses) {
    const intent = classifyIntent(clause.trim());
    if (intent !== "UNKNOWN") intents.add(intent);
    if (intents.size > 1) return true;
  }
  return false;
}

export function classifyCcrAdvisory(
  message: string,
  registry: readonly CcrRegistryEntry[],
  workload: AiCoreWorkloadRoute,
): CcrAdvisory {
  const text = message.trim().normalize("NFKC");
  const project = classifyProject(text, registry);
  const intent = classifyIntent(text);
  const ambiguous = !text || project === "UNKNOWN" || project === "MULTI_PROJECT" ||
    intent === "UNKNOWN" || negate.test(text) || uncertain.test(text) ||
    mixedDirective.test(text) || hasConflictingClauseIntents(text) || quoted.test(text);
  const existingGate = workload.requiresApproval || workload.requiresAgent ||
    workload.workload === "CRITICAL_ACTION";
  // Never turn an existing route into authority. Even a clear continuation
  // requires official correlation, checkpoint and duplicate verification elsewhere.
  const needsReview = existingGate || operational.test(text) ||
    intent === "INSTRUKSI_JOB" || intent === "CONTINUE_JOB";
  return {
    project,
    intent,
    risk: ambiguous ? "HOLD" : needsReview ? "REVIEW_REQUIRED" : "INFORMATIONAL",
    next: ambiguous ? "CLARIFY" : needsReview ? "OFFICIAL_REVIEW_REQUIRED" : "ANSWER_ONLY",
    authorization: "NOT_EVALUATED",
    automaticDispatch: false,
    registrationPerformed: false,
    continuationVerified: false,
  };
}
