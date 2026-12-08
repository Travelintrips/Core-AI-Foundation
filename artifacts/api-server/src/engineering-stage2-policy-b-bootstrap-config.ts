/**
 * CST-DEV Issue #1947 Policy B: standalone startup configuration contract.
 * Pure validation + local CA reading. No DB, SMTP, Hub, HTTP or worker import.
 * Live activation still requires a separately verified Owner policy decision.
 */
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {isAbsolute} from "node:path";

const PROJECT="xssrfshdrtdfupgqwfdw";
const POOLER="aws-1-ap-southeast-2.pooler.supabase.com";
const ROLE="engineering_stage2_policy_b_dev_login";
const PURPOSE="ISSUE1947_STAGE2_P1_POLICY_AMENDMENT_REVIEW_ONLY";
const POLICY_ID="CST_DEV_STAGE2_P1_SINGLE_OWNER_ADVISORY_B_DRAFT_V1";
const BASELINE="0f387e403d13fb46a31a036b86569d105da70a82";
const DIGEST="bc1e2fc457fec084897359e7faa4cbe8bf287b08748731b7b8ae7305b22970c4";
const SHA40=/^[a-f0-9]{40}$/;
const SHA64=/^[a-f0-9]{64}$/;
const UUID=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const EMAIL=/^[^\s@<>"\r\n]+@[^\s@<>"\r\n]+\.[^\s@<>"\r\n]+$/;
const HOST="127.0.0.1";

export interface PolicyBStartupConfig {
  readonly ownerId:number;
  readonly ownerEmail:string;
  readonly port:number;
  readonly project:typeof PROJECT;
  readonly evidence:{
    readonly policyId:typeof POLICY_ID;
    readonly purpose:typeof PURPOSE;
    readonly project:typeof PROJECT;
    readonly environment:"development";
    readonly baselineSha:typeof BASELINE;
    readonly proposalDigestSha256:typeof DIGEST;
    readonly prHeadSha:string;
    readonly reviewerRunId:string;
    readonly reviewerReportSha256:string;
    readonly reviewerVerdict:"PASS_ADVISORY_SOURCE_ONLY";
    readonly reviewerProvenanceCryptographicallyVerified:false;
  };
  readonly githubPrNumber:number;
  readonly githubReadOnlyToken:string;
  readonly otpKeyBase64url:string;
  readonly db:{
    readonly host:typeof POOLER;
    readonly port:5432;
    readonly database:"postgres";
    readonly username:string;
    readonly password:string;
    readonly ca:Buffer;
  };
}

const deny=(reason:string):never=>{throw Error("POLICY_B_BOOTSTRAP_"+reason)};

/** All checks are fail-closed and run before network-dependent imports. */
export function parsePolicyBBootstrapConfig(
  env:NodeJS.ProcessEnv=process.env
):PolicyBStartupConfig {
  if(env.APP_ENV!=="development" || env.NODE_ENV==="production" ||
     env.ENGINEERING_STAGE2_POLICY_B_ENABLED!=="true" ||
     env.ENGINEERING_STAGE2_POLICY_B_STANDALONE_ENABLED!=="true" ||
     env.ENGINEERING_STAGE2_POLICY_B_PROJECT!==PROJECT ||
     env.ENGINEERING_STAGE2_POLICY_B_BIND_HOST!==HOST)
    deny("DEFAULT_OFF");
  const portText=env.ENGINEERING_STAGE2_POLICY_B_PORT??"";
  const idText=env.ENGINEERING_STAGE2_POLICY_B_OWNER_ID??"";
  if(!/^[1-9][0-9]{3,4}$/.test(portText) ||
     !/^[1-9][0-9]{0,8}$/.test(idText))
    deny("PORT_OR_OWNER");
  const port=Number(portText),ownerId=Number(idText);
  if(port<1024 || port>65535 || [3000,18947].includes(port) ||
     !Number.isSafeInteger(ownerId)||ownerId<=0)
    deny("PORT_OR_OWNER");
  const ownerEmail=env.ENGINEERING_STAGE2_POLICY_B_OWNER_EMAIL??"";
  if(ownerEmail.length>320 || !EMAIL.test(ownerEmail) ||
     ownerEmail!==ownerEmail.toLowerCase())
    deny("OWNER_EMAIL");

  const prText=env.ENGINEERING_STAGE2_POLICY_B_PR_NUMBER??"";
  const prNumber=Number(prText);
  if(!/^[1-9][0-9]{0,8}$/.test(prText) ||
     !Number.isSafeInteger(prNumber) || prNumber<=0)
    deny("REVIEW_PR_NOT_PINNED");
  const head=env.ENGINEERING_STAGE2_POLICY_B_HEAD_SHA??"";
  const buildHead=env.ENGINEERING_STAGE2_POLICY_B_BUILD_SOURCE_SHA??"";
  // The independently reviewed PR must cover this compiled bootstrap, not
  // just the earlier source-only PR #1964 without a runnable listener.
  if(!SHA40.test(buildHead) || buildHead!==head)
    deny("BUILD_SOURCE_NOT_REVIEWED");
  const report=env.ENGINEERING_STAGE2_POLICY_B_REVIEW_SHA256??"";
  const run=env.ENGINEERING_STAGE2_POLICY_B_REVIEW_RUN_ID??"";
  if(!SHA40.test(head) || !SHA64.test(report) || !UUID.test(run))
    deny("REVIEW_EVIDENCE_INVALID");
  // Source provenance is verified against live GitHub during startup AND
  // before each OTP issue/confirm/readback. Env values alone grant nothing.
  const bearer=env.ENGINEERING_STAGE2_POLICY_B_GITHUB_READONLY_TOKEN??"";
  if(!/^[A-Za-z0-9_\-]{40,512}$/.test(bearer))
    deny("GITHUB_READ_TOKEN");

  const key=env.ENGINEERING_STAGE2_POLICY_B_OTP_KEY??"";
  if(!/^[A-Za-z0-9_-]{43}$/.test(key) ||
     Buffer.from(key,"base64url").length!==32 ||
     Buffer.from(key,"base64url").toString("base64url")!==key)
    deny("OTP_KEY");

  let url:URL;
  try{url=new URL(env.ENGINEERING_STAGE2_POLICY_B_DB_URL??"");}
  catch {deny("DATABASE_SCOPE");}
  if(url!.protocol!=="postgresql:" || url!.hostname!==POOLER ||
     url!.port!=="5432" || url!.pathname!=="/postgres" ||
     url!.search!=="" || url!.hash!=="" ||
     url!.username!==ROLE+"."+PROJECT ||
     !url!.password || url!.password.length>1024)
    deny("DATABASE_SCOPE");
  const caPath=env.ENGINEERING_STAGE2_POLICY_B_CA_PATH??"";
  const caPin=env.ENGINEERING_STAGE2_POLICY_B_CA_SHA256??"";
  if(!isAbsolute(caPath) || !SHA64.test(caPin))
    deny("TLS_CA_PIN");
  let ca:Buffer;
  try{ca=readFileSync(caPath);}
  catch {deny("TLS_CA_UNAVAILABLE");}
  if(ca!.length<256 || ca!.length>32768 ||
     !ca!.toString("utf8").includes("-----BEGIN CERTIFICATE-----") ||
     createHash("sha256").update(ca!).digest("hex")!==caPin)
    deny("TLS_CA_FINGERPRINT");

  return Object.freeze({
    ownerId,ownerEmail,port,project:PROJECT,
    evidence:Object.freeze({
      policyId:POLICY_ID,purpose:PURPOSE,project:PROJECT,
      environment:"development" as const,baselineSha:BASELINE,
      proposalDigestSha256:DIGEST,prHeadSha:head,
      reviewerRunId:run,reviewerReportSha256:report,
      reviewerVerdict:"PASS_ADVISORY_SOURCE_ONLY" as const,
      reviewerProvenanceCryptographicallyVerified:false as const
    }),
    githubPrNumber:prNumber,githubReadOnlyToken:bearer,otpKeyBase64url:key,
    db:Object.freeze({
      host:POOLER,port:5432 as const,database:"postgres" as const,
      username:url!.username,password:decodeURIComponent(url!.password),
      ca:Buffer.from(ca!)
    })
  });
}
