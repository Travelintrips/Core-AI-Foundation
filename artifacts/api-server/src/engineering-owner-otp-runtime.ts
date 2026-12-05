/**
 * CST-DEV Issue1947 standalone HTTP service loaded ONLY after bootstrap gate.
 * Do not import platform app/index, scheduler, dispatcher or GPT02 worker.
 */
import express from "express";
import cookieParser from "cookie-parser";
import { createEngineeringOwnerOtpRouter } from "./routes/engineering-owner-otp.js";

export function serveEngineeringOwnerOtp(port: number): void {
  const router=createEngineeringOwnerOtpRouter();
  const app=express();
  app.disable("x-powered-by");
  app.set("trust proxy","loopback");
  app.use((_req,res,next)=>{res.set("Cache-Control","private, no-store");next();});
  app.use(express.json({limit:"8kb",strict:true}));
  app.use(cookieParser());
  app.use("/api/engineering-owner-review",router);
  app.use((_req,res)=>res.status(404).json({error:"NOT_FOUND"}));
  const server=app.listen(port,"127.0.0.1");
  server.on("error",error=>{
    console.error("[owner-otp-runtime] Listen failed:",error instanceof Error?error.name:"unknown");
    process.exitCode=1;
  });
}
