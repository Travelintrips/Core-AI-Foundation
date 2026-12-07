/**
 * CST-DEV only: standalone OTP SMTP transport with no generic audit writer.
 * The OTP challenge's markSent() is the scoped, transactional send checkpoint.
 * SMTP acceptance is not proof that an inbox has received the message.
 */
import nodemailer from "nodemailer";
import type { OtpDeliveryMessage } from "../routes/engineering-owner-otp-http.js";

export function createEngineeringOwnerOtpStandaloneDelivery(
  env:NodeJS.ProcessEnv=process.env,
): (message:OtpDeliveryMessage)=>Promise<{ok:boolean}> {
  const host=(env["SMTP_HOST"]??"smtp.hostinger.com").trim();
  const port=Number(env["SMTP_PORT"]??"465");
  const user=(env["SMTP_USER"]??"").trim();
  const pass=env["SMTP_PASS"]??"";
  const from=(env["SMTP_FROM"]??user).trim();
  if(host!=="smtp.hostinger.com" || port!==465 ||
     !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(user) ||
     from!==user || pass.length<1){
    throw new Error("CST_DEV_OWNER_OTP_SMTP_CONFIGURATION_DENIED");
  }
  const transport=nodemailer.createTransport({
    host,port,secure:true,auth:{user,pass},
    tls:{rejectUnauthorized:true,minVersion:"TLSv1.2"},
  });
  return async(message)=>{
    if(!message || typeof message.to!=="string" ||
       !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(message.to) ||
       message.to.length>320) return {ok:false};
    try {
      const result=await transport.sendMail({
        from,to:message.to,subject:message.subject,
        text:message.text,html:message.html,
      });
      return {
        ok:result.rejected.length===0 &&
          result.accepted.length===1 &&
          result.accepted[0]?.toLowerCase()===message.to.toLowerCase(),
      };
    } catch {
      // Deliberately no SMTP exception detail, addresses or OTP in logs.
      return {ok:false};
    }
  };
}
