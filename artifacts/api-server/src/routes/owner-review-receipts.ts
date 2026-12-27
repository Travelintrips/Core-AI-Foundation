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
} from "../services/ownerReviewDecisionReceiptService.js";

const router = Router();

const ReviewDecisionRequest = z
  .object({
    reviewId: z.string().min(1).max(160),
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

const ownerReadOnly = [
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
  (_req, res): void => {
    try {
      res.setHeader("Cache-Control", "no-store");
      res.json({
        target: getOwnerReviewTarget(),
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
    let target: ReturnType<typeof getOwnerReviewTarget>;
    try {
      target = getOwnerReviewTarget(parsed.data.reviewId);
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

    let challenge: Awaited<ReturnType<typeof issueOwnerReviewOtpChallenge>>;
    try {
      challenge = await issueOwnerReviewOtpChallenge(
        owner,
        (req.cookies as Record<string, string> | undefined)?.[
          SESSION_COOKIE_NAME
        ] ?? "",
        parsed.data,
      );
    } catch (error) {
      const code =
        error instanceof Error ? error.message : "OWNER_REVIEW_ISSUE_FAILED";
      res
        .status(code === "OWNER_REVIEW_OWNER_REQUIRED" ? 403 : 503)
        .json({ error: code });
      return;
    }

    let sent: Awaited<ReturnType<typeof sendEmail>>;
    try {
      sent = await sendEmail({
        to: owner.email,
        subject: "CST-DEV Owner review confirmation code",
        text: [
          "A design-only Owner decision was requested for CST-DEV.",
          `Review: ${parsed.data.reviewId}`,
          `Source SHA: ${target.sourceSha}`,
          `Decision: ${parsed.data.decision}`,
          `One-time code: ${challenge.code}`,
          "This code expires in 5 minutes and can be used once.",
          "This approval cannot authorize implementation, merge, deployment, worker dispatch, database mutation or PROD changes.",
        ].join("\n"),
        html: `<p>A design-only Owner decision was requested for CST-DEV.</p><p>Review: ${parsed.data.reviewId}<br>Source SHA: ${target.sourceSha}<br>Decision: ${parsed.data.decision}</p><p><strong>One-time code: ${challenge.code}</strong></p><p>This code expires in 5 minutes and can be used once.</p><p>This approval cannot authorize implementation, merge, deployment, worker dispatch, database mutation or PROD changes.</p>`,
        module: "owner_review_receipt",
        action: "owner_review_otp_email",
        resourceId: challenge.id,
      });
    } catch {
      await invalidateOwnerReviewOtpChallenge(challenge.id, owner.id);
      res.status(503).json({
        error: "Owner email transport failed; challenge invalidated.",
      });
      return;
    }
    if (!sent.ok) {
      await invalidateOwnerReviewOtpChallenge(challenge.id, owner.id);
      res.status(503).json({
        error:
          "Owner email transport did not accept the message; challenge invalidated.",
      });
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

export default router;

[executed on device: srv1792369 (0891e23a-6a6b-4f8c-a16a-962e888e2014)]