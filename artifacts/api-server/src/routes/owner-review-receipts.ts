import {
  Router,
  type Request,
  type Response,
  type NextFunction,
} from "express";
import { z } from "zod";
import {
  requireAuth,
  requireInternalRole,
  requirePasswordChanged,
} from "../middleware/internalAuth.js";
import { SESSION_COOKIE_NAME } from "../services/internalAuthService.js";
import { loginLimiter } from "../middleware/rateLimiter.js";
import { sendEmail, verifyEmailTransport } from "../services/emailService.js";
import {
  consumeOwnerReviewOtpChallenge,
  createOwnerReviewCsrfToken,
  verifyOwnerReviewCsrfToken,
  invalidateOwnerReviewOtpChallenge,
  issueOwnerReviewOtpChallenge,
  getOwnerReviewTarget,
  getOwnerReviewTargetVersion,
  activateOwnerReviewOtpChallenge,
  getOwnerReviewReceiptByChallenge,
} from "../services/ownerReviewDecisionReceiptService.js";

const router = Router();

const ReviewDecisionRequest = z
  .object({
    reviewId: z.string().min(1).max(160),
    targetVersion: z.string().regex(/^[a-f0-9]{64}$/),
    decision: z.enum(["APPROVED_DESIGN_ONLY", "REVISE", "REJECTED"]),
  })
  .strict();

const ConfirmRequest = z
  .object({
    challengeId: z.string().uuid(),
    otp: z.string().regex(/^\d{8}$/),
  })
  .strict();

function requireOwnerReviewOrigin(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const configured = process.env["OWNER_REVIEW_ALLOWED_ORIGIN"] ?? "";
  let expected: URL;
  try {
    expected = new URL(configured);
  } catch {
    res.status(503).json({ error: "Owner review origin is not configured." });
    return;
  }
  // Accept an origin only, not an arbitrary URL whose origin happens to match.
  // URL.origin discards credentials, path, query and fragment, so compare the
  // original configuration byte-for-byte with the canonical HTTPS origin.
  if (
    expected.protocol !== "https:" ||
    expected.username !== "" ||
    expected.password !== "" ||
    expected.pathname !== "/" ||
    expected.search !== "" ||
    expected.hash !== "" ||
    configured !== expected.origin
  ) {
    res.status(503).json({ error: "Owner review origin must be an exact HTTPS origin." });
    return;
  }
  const origin = req.get("origin") ?? "";
  const host = req.get("host") ?? "";
  const sameOriginReadWithoutOrigin =
    req.method === "GET" &&
    !origin &&
    req.get("sec-fetch-site") === "same-origin";
  if (
    expected.protocol !== "https:" ||
    host !== expected.host ||
    (origin !== expected.origin && !sameOriginReadWithoutOrigin)
  ) {
    res.status(403).json({
      error: "Owner review requires the exact configured HTTPS origin.",
    });
    return;
  }
  next();
}

function requireOwnerReviewDev(_req: Request, res: Response, next: NextFunction): void {
  if (process.env["APP_ENV"] !== "development") {
    res.status(503).json({ error: "Owner review is available only in DEV." });
    return;
  }
  next();
}

function sessionCookie(req: Request): string {
  return (req.cookies as Record<string, string> | undefined)?.[SESSION_COOKIE_NAME] ?? "";
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]!);
}

const ownerReadOnly = [
  requireOwnerReviewDev,
  requireAuth,
  requireInternalRole("owner"),
  requirePasswordChanged,
  requireOwnerReviewOrigin,
] as const;
const ownerMutation = [
  ...ownerReadOnly,
  (req: Request, res: Response, next: NextFunction): void => {
    const cookie =
      (req.cookies as Record<string, string> | undefined)?.[
        SESSION_COOKIE_NAME
      ] ?? "";
    const csrf = req.get("x-cst-owner-csrf") ?? "";
    if (!verifyOwnerReviewCsrfToken(cookie, csrf)) {
      res
        .status(403)
        .json({ error: "Owner review CSRF proof is missing or invalid." });
      return;
    }
    next();
  },
] as const;

router.get(
  "/internal/owner-review/pending",
  ...ownerReadOnly,
  async (_req, res): Promise<void> => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const target = await getOwnerReviewTarget();
      res.json({
        target,
        targetVersion: getOwnerReviewTargetVersion(target),
        purpose: "DESIGN_ONLY",
        releaseDecision: "NO_GO",
      });
    } catch {
      res
        .status(503)
        .json({ error: "No server-bound Owner review target is configured." });
    }
  },
);

router.get(
  "/internal/owner-review/csrf",
  ...ownerReadOnly,
  (req, res): void => {
    const cookie =
      (req.cookies as Record<string, string> | undefined)?.[
        SESSION_COOKIE_NAME
      ] ?? "";
    try {
      res.setHeader("Cache-Control", "no-store");
      res.json({ csrfToken: createOwnerReviewCsrfToken(cookie) });
    } catch {
      res.status(503).json({ error: "Owner review CSRF is not configured." });
    }
  },
);

router.post(
  "/internal/owner-review/challenges",
  loginLimiter,
  ...ownerMutation,
  async (req, res): Promise<void> => {
    const parsed = ReviewDecisionRequest.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid review evidence or decision." });
      return;
    }
    const owner = req.internalUser!;
    if (
      process.env["APP_ENV"] !== "development" ||
      !process.env["OWNER_REVIEW_OTP_PEPPER"]
    ) {
      res
        .status(503)
        .json({ error: "Owner review step-up is not configured for DEV." });
      return;
    }
    let target: Awaited<ReturnType<typeof getOwnerReviewTarget>>;
    try {
      target = await getOwnerReviewTarget(parsed.data.reviewId, parsed.data.targetVersion);
    } catch {
      res.status(409).json({
        error: "Review ID does not match the server-bound evidence target.",
      });
      return;
    }
    if (
      parsed.data.decision === "APPROVED_DESIGN_ONLY" &&
      target.reviewerVerdict !== "PASS_SOURCE_ONLY"
    ) {
      res.status(409).json({
        error: "Design approval requires a PASS_SOURCE_ONLY advisory report.",
      });
      return;
    }

    let smtp: Awaited<ReturnType<typeof verifyEmailTransport>>;
    try {
      smtp = await verifyEmailTransport();
    } catch {
      res.status(503).json({ error: "Owner email transport is unavailable." });
      return;
    }
    if (!smtp.ok) {
      res.status(503).json({ error: "Owner email transport is unavailable." });
      return;
    }

    const cookie = sessionCookie(req);
    let challenge: Awaited<ReturnType<typeof issueOwnerReviewOtpChallenge>>;
    try {
      challenge = await issueOwnerReviewOtpChallenge(
        owner,
        cookie,
        parsed.data,
      );
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      if (code === "OWNER_REVIEW_OWNER_REQUIRED") {
        res.status(403).json({ error: "An active Owner is required." });
      } else if (code === "OWNER_REVIEW_RATE_LIMITED") {
        res.status(429).json({ error: "Owner review challenge limit reached. Try again later." });
      } else if ([
        "OWNER_REVIEW_TARGET_SUPERSEDED",
        "OWNER_REVIEW_TARGET_NOT_CONFIGURED_OR_MISMATCHED",
        "OWNER_REVIEW_REQUIRES_PASS_ADVISORY",
        "OWNER_REVIEW_DECISION_ALREADY_RECORDED",
      ].includes(code)) {
        res.status(409).json({ error: "Review evidence or decision is no longer eligible." });
      } else {
        res.status(503).json({ error: "Owner review challenge could not be issued." });
      }
      return;
    }

    const bound = challenge.target;
    const lines = [
      "A design-only Owner decision was requested for CST-DEV.",
      `Review: ${bound.reviewId}`,
      `Target revision: ${bound.targetRevision}`,
      `Source SHA: ${bound.sourceSha}`,
      `Manifest SHA-256: ${bound.manifestSha256}`,
      `Reviewer report SHA-256: ${bound.reviewerReportSha256}`,
      `Reviewer run: ${bound.reviewerRunRef}`,
      `Reviewer verdict: ${bound.reviewerVerdict}`,
      `Decision: ${parsed.data.decision}`,
      `One-time code: ${challenge.code}`,
      "This code expires in 5 minutes and can be used once.",
      "This approval cannot authorize implementation, merge, deployment, worker dispatch, database mutation or PROD changes.",
    ];
    let accepted = false;
    try {
      const sent = await sendEmail({
        to: challenge.recipientEmail,
        subject: "CST-DEV Owner review confirmation code",
        text: lines.join("\n"),
        html: lines.map((line) => `<p>${escapeHtml(line)}</p>`).join(""),
        module: "owner_review_receipt",
        action: "owner_review_otp_email",
        resourceId: challenge.id,
      });
      accepted = sent.ok;
    } catch {
      // No acceptance was reported; the challenge remains ineligible.
    }
    if (!accepted) {
      try {
        await invalidateOwnerReviewOtpChallenge(challenge.id, owner.id, cookie);
      } catch {
        // Pending challenges cannot be consumed even if cleanup fails.
      }
      res.status(503).json({ error: "Owner email transport did not report acceptance; challenge is not eligible." });
      return;
    }
    try {
      if (!(await activateOwnerReviewOtpChallenge({
        id: challenge.id,
        owner,
        sessionCookie: cookie,
        targetVersion: parsed.data.targetVersion,
      }))) {
        res.status(409).json({ error: "Owner review challenge is no longer eligible." });
        return;
      }
    } catch {
      res.status(503).json({ error: "Owner review transport acceptance could not be confirmed." });
      return;
    }

    res.setHeader("Cache-Control", "no-store");
    res.status(202).json({
      ok: true,
      challengeId: challenge.id,
      expiresAt: challenge.expiresAt.toISOString(),
      transportAccepted: true,
      deliveryProven: false,
      purpose: "DESIGN_ONLY",
    });
  },
);

router.post(
  "/internal/owner-review/challenges/confirm",
  loginLimiter,
  ...ownerMutation,
  async (req, res): Promise<void> => {
    const parsed = ConfirmRequest.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid challenge confirmation." });
      return;
    }
    try {
      const result = await consumeOwnerReviewOtpChallenge({
        id: parsed.data.challengeId,
        code: parsed.data.otp,
        owner: req.internalUser!,
        sessionCookie:
          (req.cookies as Record<string, string> | undefined)?.[
            SESSION_COOKIE_NAME
          ] ?? "",
      });
      res.setHeader("Cache-Control", "no-store");
      if (!result.ok) {
        const status =
          result.reason === "not_found"
            ? 404
            : result.reason === "wrong_code"
              ? 401
              : result.reason === "binding_mismatch"
                ? 403
                : 409;
        res.status(status).json({
          error: "Owner review challenge was not accepted.",
          reason: result.reason,
        });
        return;
      }
      res.status(201).json({
        ok: true,
        receiptId: result.receiptId,
        payloadSha256: result.payloadSha256,
        payloadCanonical: result.payloadCanonical,
        receipt: JSON.parse(result.payloadCanonical),
        authority: "OWNER_DESIGN_ONLY",
        releaseDecision: "NO_GO",
      });
    } catch {
      res.status(503).json({
        error: "Owner receipt could not be committed. No approval is implied.",
      });
    }
  },
);

router.get(
  "/internal/owner-review/receipts/:challengeId",
  ...ownerReadOnly,
  async (req, res): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    const id = z.string().uuid().safeParse(req.params.challengeId);
    if (!id.success) {
      res.status(400).json({ error: "Invalid challenge ID." });
      return;
    }
    try {
      const result = await getOwnerReviewReceiptByChallenge({
        id: id.data,
        owner: req.internalUser!,
        sessionCookie: sessionCookie(req),
      });
      if (!result) {
        res.status(404).json({ error: "Owner review receipt not found." });
        return;
      }
      res.json({
        ok: true,
        receiptId: result.receiptId,
        payloadSha256: result.payloadSha256,
        payloadCanonical: result.payloadCanonical,
        receipt: JSON.parse(result.payloadCanonical),
        authority: "OWNER_DESIGN_ONLY",
        releaseDecision: "NO_GO",
      });
    } catch {
      res.status(503).json({ error: "Owner review receipt could not be read." });
    }
  },
);

export default router;
