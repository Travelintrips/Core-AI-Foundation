import {describe,it,expect} from "vitest";
import jwt from "jsonwebtoken";
import {verifyEngineeringOwnerCookie} from "../engineeringOwnerOtpStrictCookie.js";

const secret="qa-owner-otp-session-secret-".repeat(3);
const valid=()=>jwt.sign({sub:27},secret,{expiresIn:"12h"});
describe("Issue 1947: existing Owner cookie means a real browser SESSION, not a token purpose",()=>{
  it("accepts the existing signed cookie format for exactly the pinned Owner",()=>{
    expect(verifyEngineeringOwnerCookie(valid(),27,secret)).toBe(27);
  });
  it("denies reset-password JWT even when signed with the same secret and sub",()=>{
    const reset=jwt.sign({sub:27,purpose:"password_reset",passwordChangedAt:null},
      secret,{expiresIn:"15m"});
    expect(verifyEngineeringOwnerCookie(reset,27,secret)).toBeNull();
  });
  it("denies magic-login JWT even when signed with the same secret and sub",()=>{
    const magic=jwt.sign({sub:27,purpose:"magic_login"},secret,{expiresIn:"10m"});
    expect(verifyEngineeringOwnerCookie(magic,27,secret)).toBeNull();
  });
  it("rejects extra claims, wrong Owner ID and non-HS256 algorithms",()=>{
    const extra=jwt.sign({sub:27,role:"owner"},secret,{expiresIn:"1h"});
    const wrong=jwt.sign({sub:28},secret,{expiresIn:"1h"});
    const h384=jwt.sign({sub:27},secret,{expiresIn:"1h",algorithm:"HS384"});
    expect(verifyEngineeringOwnerCookie(extra,27,secret)).toBeNull();
    expect(verifyEngineeringOwnerCookie(wrong,27,secret)).toBeNull();
    expect(verifyEngineeringOwnerCookie(h384,27,secret)).toBeNull();
  });
  it("denies missing or weak signing secret and tampering",()=>{
    expect(verifyEngineeringOwnerCookie(valid(),27,undefined)).toBeNull();
    expect(verifyEngineeringOwnerCookie(valid(),27,"too-short")).toBeNull();
    expect(verifyEngineeringOwnerCookie(valid()+"x",27,secret)).toBeNull();
    expect(verifyEngineeringOwnerCookie("x",27,secret)).toBeNull();
  });
  it("rejects expired sessions and longer-than-normal original lifetime",()=>{
    const expired=jwt.sign({sub:27,iat:Math.floor(Date.now()/1000)-90000},
      secret,{expiresIn:"12h"});
    const extended=jwt.sign({sub:27},secret,{expiresIn:"24h"});
    expect(verifyEngineeringOwnerCookie(expired,27,secret)).toBeNull();
    expect(verifyEngineeringOwnerCookie(extended,27,secret)).toBeNull();
  });
});
