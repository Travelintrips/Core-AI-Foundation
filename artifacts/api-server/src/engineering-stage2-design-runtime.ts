/**
 * CST-DEV Stage2 P1 dedicated design OTP standalone HTTP service loaded ONLY after bootstrap gate.
 * Do not import platform app/index, scheduler, dispatcher or GPT02 worker.
 */
import express from "express";
import cookieParser from "cookie-parser";
import { createEngineeringStage2DesignHttpRouter } from "./routes/engineering-stage2-design-http.js";
import { loadScopedStage2DesignOwner } from "./services/engineeringStage2DesignScopedOwnerRead.js";
import { verifyEngineeringOwnerCookie } from "./services/engineeringOwnerOtpStrictCookie.js";
import { createEngineeringOwnerOtpStandaloneDelivery } from "./services/engineeringOwnerOtpStandaloneMail.js";

export function serveEngineeringStage2Design(port: number): void {
  // Standalone shares exactly ONE restricted OTP pool (max=1), never the
  // global @workspace/db writer pool or app-wide sendEmail audit writer.
  const router=createEngineeringStage2DesignHttpRouter({
    verifyInternalCookie:verifyEngineeringOwnerCookie,
    lookupOwnerById:(pool,id)=>loadScopedStage2DesignOwner(pool,{id}),
    lookupOwnerByEmail:(pool,email)=>loadScopedStage2DesignOwner(pool,{email}),
    deliverOtp:createEngineeringOwnerOtpStandaloneDelivery(),
  });
  const app=express();
  app.disable("x-powered-by");
  app.set("trust proxy","loopback");
  app.use((_req,res,next)=>{res.set("Cache-Control","private, no-store");next();});
  app.use(express.json({limit:"8kb",strict:true}));
  app.use(cookieParser());
  app.use("/api/engineering-stage2-p1-review",router);
  app.use((_req,res)=>res.status(404).json({error:"NOT_FOUND"}));
  const server=app.listen(port,"127.0.0.1");
  server.on("error",error=>{
    console.error("[stage2-design-runtime] Listen failed:",error instanceof Error?error.name:"unknown");
    process.exitCode=1;
  });
}
