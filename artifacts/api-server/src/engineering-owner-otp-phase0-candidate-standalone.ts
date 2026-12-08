/**
 * CST-DEV Issue1947: separate Phase-0 Owner OTP standalone CANDIDATE ONLY.
 * This entrypoint is NEVER imported by the existing Owner OTP service.
 * No platform app/index, worker, scheduler, or PROD imports.
 *
 * Run/deploy requires a separately authenticated Owner release approval.
 * The existing active service/unit and existing OTP runtime are untouched.
 */
const PROJECT="xssrfshdrtdfupgqwfdw";
const LOOPBACK="127.0.0.1";

export function assertPhase0CandidateStandaloneGate(
  env:NodeJS.ProcessEnv=process.env
):number {
  if(env["APP_ENV"]!=="development"||
     env["NODE_ENV"]==="production"||
     env["ENGINEERING_OWNER_OTP_ENABLED"]!=="true"||
     env["ENGINEERING_OWNER_OTP_STANDALONE_ENABLED"]!=="true"||
     env["ENGINEERING_OWNER_OTP_PROJECT"]!==PROJECT||
     env["ENGINEERING_OWNER_OTP_BIND_HOST"]!==LOOPBACK||
     env["CST_PHASE0_ENABLED"]!=="true"||
     env["CST_PHASE0_PROJECT"]!==PROJECT||
     env["CST_PHASE0_SOURCE_HEAD_READY"]!=="true")
    throw Error("CST_DEV_PHASE0_CANDIDATE_DISABLED");
  const raw=env["ENGINEERING_OWNER_OTP_STANDALONE_PORT"]??"";
  if(!/^[1-9][0-9]{3,4}$/.test(raw)||
     !Number.isSafeInteger(Number(raw))||Number(raw)<1024||
     Number(raw)>65535||Number(raw)===3000)
    throw Error("CST_DEV_PHASE0_CANDIDATE_PORT_DENIED");
  if(!/^[1-9][0-9]{0,8}$/.test(
       env["ENGINEERING_OWNER_OTP_INTERNAL_OWNER_ID"]??"")||
     env["CST_PHASE0_OWNER_ID"]!==
     env["ENGINEERING_OWNER_OTP_INTERNAL_OWNER_ID"])
    throw Error("CST_DEV_PHASE0_CANDIDATE_OWNER_NOT_PINNED");
  return Number(raw);
}

async function main():Promise<void> {
  // Enforce DEV-only, localhost-only, opt-in before importing any DB/email
  // or Phase-0 runtime modules. No source modules execute on refusal.
  const port=assertPhase0CandidateStandaloneGate();
  const {serveEngineeringOwnerOtpPhase0Candidate}=await import(
    "./engineering-owner-otp-phase0-candidate-runtime.js");
  serveEngineeringOwnerOtpPhase0Candidate(port);
}
main().catch((error:unknown)=>{
  const name=error instanceof Error?error.message:"UNKNOWN_ERROR";
  // Refusal codes, not DB details, filenames, OTP values or secrets.
  const reason=name.startsWith("CST_DEV_PHASE0_CANDIDATE_")?name:
    "CST_DEV_PHASE0_CANDIDATE_STARTUP_FAILED";
  console.error("[owner-otp-phase0-candidate]",reason);
  process.exitCode=1;
});