/**
 * CST-DEV Issue1947 — source-only candidate for an independently authorized
 * Phase-0 release. NOT imported by existing OTP standalone, app/index, workers
 * or active service. This is an additive alternative runtime, NOT a change
 * to immutable legacy OTP sources, credentials, or default-OFF behavior.
 */
/**
 * CST-DEV Issue1947 standalone HTTP service loaded ONLY after bootstrap gate.
 * Do not import platform app/index, scheduler, dispatcher or GPT02 worker.
 */
import express from "express";
import cookieParser from "cookie-parser";
import { createEngineeringOwnerOtpHttpRouter } from "./routes/engineering-owner-otp-http.js";
import { loadScopedOtpOwner } from "./services/engineeringOwnerOtpScopedOwnerRead.js";
import { verifyEngineeringOwnerCookie } from "./services/engineeringOwnerOtpStrictCookie.js";
import { createEngineeringOwnerOtpStandaloneDelivery } from "./services/engineeringOwnerOtpStandaloneMail.js";
import { createPhase0OtpPoolHandoff } from "./services/engineeringOwnerOtpPhase0PoolHandoff.js";

export function serveEngineeringOwnerOtpPhase0Candidate(port: number): void {
  // Standalone shares exactly ONE restricted OTP pool (max=1), never the
  // global @workspace/db writer pool or app-wide sendEmail audit writer.
  // The OTP router already owns the one restricted Pool. Its existing
  // trusted identity lookup callback can pass the same object to Phase-0
  // only after a real pinned Owner lookup (never a second database Pool).
  const ownerId=Number(process.env["ENGINEERING_OWNER_OTP_INTERNAL_OWNER_ID"]??"");
  // Construct only ONE existing SMTP sender; both purposes use its same
  // transport callback, but never the same OTP challenge or purpose.
  const delivery=createEngineeringOwnerOtpStandaloneDelivery();
  const phase0=createPhase0OtpPoolHandoff({
    enabled:process.env["CST_PHASE0_ENABLED"]==="true",
    expectedOwnerId:ownerId,
    lookupOwnerById:(pool,id)=>loadScopedOtpOwner(pool,{id}),
    lookupOwnerByEmail:(pool,email)=>loadScopedOtpOwner(pool,{email}),
    prepare:async(pool)=>{
      const {preparePhase0RouterOnExistingOwnerOtpPool}=await import(
        "./services/engineeringOwnerOtpPhase0Optional.js");
      const bootstrap=await preparePhase0RouterOnExistingOwnerOtpPool({
        legacyOwnerPool:pool,expectedOwnerId:ownerId
      });
      if(process.env["CST_PHASE0_CUTOVER_ENABLED"]!=="true")return bootstrap;
      if(!bootstrap)throw Error("CUTOVER_CANNOT_MOUNT_WITHOUT_PHASE0");
      const {preparePhase0CutoverRouterOnExistingOtpPool}=await import(
        "./services/engineeringPhase0CutoverOptional.js");
      const cutover=await preparePhase0CutoverRouterOnExistingOtpPool({
        legacyOwnerPool:pool,expectedOwnerId:ownerId,
        existingDelivery:delivery
      });
      if(!cutover)throw Error("CUTOVER_SOURCE_OR_AUTH_NOT_VERIFIED");
      // Still unmounted in active DEV. The runtime cannot approve its own
      // deployment; authenticated independent release consent stays required.
      const combined=express.Router();
      combined.use("/cutover",cutover);
      combined.use("/",bootstrap);
      return combined;
    },
  });
  const router=createEngineeringOwnerOtpHttpRouter({
    verifyInternalCookie:verifyEngineeringOwnerCookie,
    lookupOwnerById:phase0.lookupOwnerById,
    lookupOwnerByEmail:phase0.lookupOwnerByEmail,
    deliverOtp:delivery,
  });
  const app=express();
  app.disable("x-powered-by");
  app.set("trust proxy","loopback");
  app.use((_req,res,next)=>{res.set("Cache-Control","private, no-store");next();});
  app.use(express.json({limit:"8kb",strict:true}));
  app.use(cookieParser());
  app.use("/api/engineering-owner-review",router);
  // Default OFF => 404. When enabled, refuse until reviewed Phase-0
  // source/role/Owner gates have completed; legacy OTP stays independent.
  app.use("/api/engineering-owner-phase0/bootstrap",phase0.router);
  app.use((_req,res)=>res.status(404).json({error:"NOT_FOUND"}));
  const server=app.listen(port,"127.0.0.1");
  server.on("error",error=>{
    console.error("[owner-otp-runtime] Listen failed:",error instanceof Error?error.name:"unknown");
    process.exitCode=1;
  });
}
