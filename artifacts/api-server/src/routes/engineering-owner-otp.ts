/**
 * CST-DEV issue #1947 legacy DEV app adapter, default OFF.
 * Shared application identity/email ports are NOT imported by standalone OTP.
 */
import type { Router } from "express";
import { getInternalUserById, getInternalUserByEmail } from "../services/internalAuthService.js";
import { verifyEngineeringOwnerCookie } from "../services/engineeringOwnerOtpStrictCookie.js";
import { sendEmail } from "../services/emailService.js";
import { createEngineeringOwnerOtpHttpRouter } from "./engineering-owner-otp-http.js";

export function createEngineeringOwnerOtpRouter():Router {
  return createEngineeringOwnerOtpHttpRouter({
    verifyInternalCookie:verifyEngineeringOwnerCookie,
    lookupOwnerById:async(_pool,id)=>getInternalUserById(id),
    lookupOwnerByEmail:async(_pool,email)=>getInternalUserByEmail(email),
    deliverOtp:async(message)=>{
      const result=await sendEmail({
        ...message,
        module:"engineering_owner_review",
        action:"otp_email_send",
        resourceId:"issue1947-stage2-owner-review",
      });
      return {ok:result.ok===true};
    },
  });
}
