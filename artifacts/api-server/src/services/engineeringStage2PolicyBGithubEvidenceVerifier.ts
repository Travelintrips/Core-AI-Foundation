/**
 * CST-DEV Issue1947 Policy B: live, read-only GitHub code-review verifier.
 *
 * This may inform the purpose-specific Owner OTP design decision ONLY. It
 * never authenticates the Owner, signs an OpenClaw run, permits a merge,
 * worker dispatch or DEV/PROD release. PR author controls advisory packet:
 * returned "true" is NOT independent cryptographic reviewer provenance.
 *
 * Default OFF unless the caller explicitly creates a verifier with a
 * scoped read-only GitHub credential and an immutable PR number.
 */
import type {PolicyBEvidence} from "./engineeringStage2PolicyBOwnerConsentCore.js";

const REPO="Travelintrips/Core-AI-Foundation";
const API="https://api.github.com/repos/"+REPO;
const RULESET=28858616;
const HEAD=/^[a-f0-9]{40}$/;
const DIGEST=/^[a-f0-9]{64}$/;
const RUN=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const HUMAN="Travelintrips";
const REQUIRED=new Set(["Finalize CI Verify","OpenClaw Advisory Evidence"]);
const POLICY_DOC="docs/dev/issue1947-stage2-policy-b-design-candidate-20261206.md";
const MAX_RESPONSE_BYTES=150_000;
const FILE_PAGE_SIZE=10;
const MAX_PR_FILES=99;
const MAX_FILES_AGGREGATE_BYTES=1_000_000;

export interface PolicyBGithubReviewOptions {
  enabled:boolean;
  prNumber:number;
  /** Read-scoped token held in server memory; NEVER emitted/logged. */
  bearer:string;
  /**
   * Optional additional source files that MUST be in the actual current PR
   * diff. Used by Policy B executable bootstrap to reject review of a PR
   * that does not include the runnable entrypoint.
   */
  requiredSourceFiles?:readonly string[];
  /** Inject only for local tests; runtime should use global fetch. */
  fetcher?: typeof fetch;
}
type Json=Record<string,unknown>;
const object=(value:unknown):value is Json=>
  value!==null && typeof value==="object" && !Array.isArray(value);
const nonempty=(v:unknown):v is string=>typeof v==="string" && v.length>0;
const asArray=(v:unknown):unknown[]=>Array.isArray(v)?v:[];
const exactKeys=(v:unknown,keys:string[]):boolean=>
  object(v)&&Object.keys(v).length===keys.length &&
  keys.every(k=>Object.hasOwn(v,k));

function parsedAdvisory(
  pr:Json,evidence:PolicyBEvidence,changedPaths:string[]
):boolean {
  const body=pr["body"];
  if(typeof body!=="string"||body.length>20000)return false;
  // Match the CURRENT protected OpenClaw CI gate's six-field, multiline
  // CST_OPENCLAW_REVIEW_V1 packet. The server's separate report hash is
  // trusted configuration data, not a seventh untrusted PR-body field.
  if((body.match(/CST_OPENCLAW_REVIEW_V1/g)??[]).length!==1)return false;
  // GitHub's source-review packet may be compact or pretty-printed JSON.
  // Either form must be byte-for-byte canonical: duplicated fields,
  // inserted aliases, and arbitrary JSON formatting still fail closed.
  const marker=/<!--\s*CST_OPENCLAW_REVIEW_V1\s*\r?\n([\s\S]*?)\r?\n\s*-->/g;
  const matches=[...body.matchAll(marker)];
  if(matches.length!==1)return false;
  const json=matches[0]![1]!;
  let packet:unknown;
  try{packet=JSON.parse(json)}catch{return false}
  if(!exactKeys(packet,[
     "reviewerAgent","executorAgent","sourceSha","runId",
     "verdict","reviewedPaths"
  ]))return false;
  // Canonical compact JSON rejects duplicate keys and ambiguous aliases.
  // Unlike a regex-only parser, this does not silently accept duplicate JSON.
  if(JSON.stringify(packet)!==json &&
     JSON.stringify(packet,null,2)!==json)return false;
  const p=packet as Json;
  const paths=p["reviewedPaths"];
  return p["reviewerAgent"]==="cst-engineering-reviewer" &&
    p["executorAgent"]==="gpt02-dev" &&
    p["sourceSha"]===evidence.prHeadSha &&
    p["runId"]===evidence.reviewerRunId && RUN.test(String(p["runId"])) &&
    p["verdict"]===evidence.reviewerVerdict &&
    p["verdict"]==="PASS_ADVISORY_SOURCE_ONLY" &&
    Array.isArray(paths) && paths.length>0 && paths.length<=500 &&
    paths.every(path=>typeof path==="string" && path.length>1 &&
      path.length<=512 && !path.startsWith("/") && !path.includes("\\") &&
      !path.split("/").some(t=>t==="." || t===".." || t==="")) &&
    new Set(paths).size===paths.length &&
    paths.length===changedPaths.length &&
    paths.every(path=>changedPaths.includes(path)) &&
    paths.includes(POLICY_DOC);
}

function allowedRuleset(r:Json):boolean {
  if(r["enforcement"]!=="active")return false;
  const ref=object(r["conditions"])?r["conditions"]["ref_name"]:null;
  if(!object(ref)||!Array.isArray(ref["include"]) ||
    ref["include"].length!==1||ref["include"][0]!=="refs/heads/develop"||
    !Array.isArray(ref["exclude"])||ref["exclude"].length!==0)
    return false;
  if(!Array.isArray(r["bypass_actors"])||r["bypass_actors"].length!==0)
    return false;
  const rules=asArray(r["rules"]);
  const pull=rules.find(q=>object(q)&&q["type"]==="pull_request");
  if(!pull)return false;
  const checkRule=rules.find(q=>object(q)&&q["type"]==="required_status_checks");
  if(!object(checkRule)||!object(checkRule["parameters"]))return false;
  const checks=asArray(checkRule["parameters"]["required_status_checks"]);
  if(checks.length<2)return false;
  for(const name of REQUIRED){
    if(checks.filter(q=>object(q)&&q["context"]===name &&
      q["integration_id"]===15368).length!==1)return false;
  }
  return true;
}

function trustedChecks(result:Json,sha:string):boolean {
  const runs=asArray(result["check_runs"]);
  if(runs.length===0 || result["total_count"]===undefined)return false;
  const latest=new Map<string,{when:string;ok:boolean}>();
  for(const entry of runs){
    if(!object(entry)|| !REQUIRED.has(entry["name"] as string))continue;
    const app=entry["app"];
    const label=String(entry["name"]);
    const timestamp=String(entry["completed_at"]??"");
    const valid=entry["head_sha"]===sha && entry["status"]==="completed" &&
      entry["conclusion"]==="success" && object(app) &&
      app["id"]===15368 &&
      /^\d{4}-\d{2}-\d{2}T/.test(timestamp);
    const prior=latest.get(label);
    if(!prior || timestamp>=prior.when)
      latest.set(label,{when:timestamp,ok:valid});
  }
  return [...REQUIRED].every(x=>latest.get(x)?.ok===true);
}
function trustedHumanReviews(reviews:unknown[],sha:string):boolean {
  let accepted:Json|null=null;
  let changed=false;
  for(const review of reviews){
    if(!object(review))return false;
    const u=review["user"];
    if(!object(u)||!nonempty(u["login"]))return false;
    if(review["state"]==="CHANGES_REQUESTED" && review["commit_id"]===sha &&
       u["type"]==="User")changed=true;
    if(u["login"]!==HUMAN)continue;
    // GitHub returns ordered reviews. Later DISMISSED or COMMENTED can't be
    // used as approval. Require final human decision on exact current SHA.
    if(["APPROVED","DISMISSED","CHANGES_REQUESTED"].includes(String(review["state"])))
      accepted=review;
  }
  if(!accepted || changed)return false;
  const reviewer=accepted["user"] as Json;
  return reviewer["type"]==="User" &&
    accepted["state"]==="APPROVED" &&
    accepted["commit_id"]===sha &&
    accepted["author_association"]==="OWNER";
}

export function createStage2PolicyBGithubReviewVerifier(options:PolicyBGithubReviewOptions){
  if(!options || options.enabled!==true ||
    !Number.isSafeInteger(options.prNumber) || options.prNumber<1 ||
    typeof options.bearer!=="string" ||
    options.bearer.length<10||options.bearer.length>8192 ||
    !/^[A-Za-z0-9._~+/-]+=*$/.test(options.bearer) ||
    (options.fetcher!==undefined && typeof options.fetcher!=="function")){
    throw Error("POLICY_B_GITHUB_READONLY_TRUST_CONFIG_REQUIRED");
  }
  const requiredSourceFiles=options.requiredSourceFiles??[];
  if(!Array.isArray(requiredSourceFiles) || requiredSourceFiles.length>20 ||
     new Set(requiredSourceFiles).size!==requiredSourceFiles.length ||
     requiredSourceFiles.some(path=>typeof path!=="string" ||
       path.length===0 || path.length>512 ||
       !/^[A-Za-z0-9._/-]+$/.test(path) ||
       path.startsWith("/") ||
       path.split("/").some(segment=>!segment || segment==="." || segment==="..")))
    throw Error("POLICY_B_GITHUB_REQUIRED_SOURCE_SCOPE_INVALID");
  const pr=options.prNumber;
  const bearer=options.bearer;
  const transport=options.fetcher??fetch;
  async function api(path:string,allowPageNext=false):
    Promise<unknown> {
    if(!/^\/[A-Za-z0-9/_-]+(?:\?per_page=100|\?per_page=10&page=[1-9][0-9]?)?$/.test(path))
      throw Error("POLICY_B_GITHUB_PATH_DENIED");
    if(allowPageNext &&
       !/^\/pulls\/[1-9][0-9]*\/files\?per_page=10&page=[1-9][0-9]?$/.test(path))
      throw Error("POLICY_B_GITHUB_FILES_PATH_DENIED");
    const response=await transport(API+path,{
      method:"GET",redirect:"error",cache:"no-store",
      headers:{
        Accept:"application/vnd.github+json",
        Authorization:"Bearer "+bearer,
        "X-GitHub-Api-Version":"2022-11-28",
        "User-Agent":"CST-PolicyB-OwnerConsent-ReadOnly"
      },
      signal:AbortSignal.timeout(5000)
    });
    if(!response.ok || (response.status!==200))throw Error("GITHUB_READ_UNAVAILABLE");
    if(!/application\/json/i.test(response.headers.get("content-type")??""))
      throw Error("GITHUB_RESPONSE_NOT_JSON");
    const next=/\brel\s*=\s*"?next\b/i.test(response.headers.get("link")??"");
    if(next && !allowPageNext)
      throw Error("GITHUB_PAGINATION_INCOMPLETE");
    const length=Number(response.headers.get("content-length"));
    if(Number.isFinite(length)&&length>MAX_RESPONSE_BYTES)
      throw Error("GITHUB_RESPONSE_TOO_LARGE");
    if(!response.body)throw Error("GITHUB_EMPTY_RESPONSE");
    let total=0,bufs:Buffer[]=[];
    const reader=response.body.getReader();
    try{
      for(;;){
        const {done,value}=await reader.read();
        if(done)break;
        total+=value.byteLength;
        if(total>MAX_RESPONSE_BYTES){
          await reader.cancel().catch(()=>undefined);
          throw Error("GITHUB_RESPONSE_TOO_LARGE");
        }
        bufs.push(Buffer.from(value));
      }
    }finally{reader.releaseLock()}
    const parsed=JSON.parse(Buffer.concat(bufs).toString("utf8"));
    return allowPageNext?{json:parsed,next,bytes:total}:parsed;
  }
  // Preserve 150KB PER API response. Do not follow attacker-supplied Link
  // URLs. Derive each page URL from the immutable PR number + count, and
  // reject missing/extra/duplicate pages or more than 1MB aggregate bytes.
  async function allPrFiles(expected:number):Promise<unknown[]> {
    if(!Number.isSafeInteger(expected)||expected<1||expected>MAX_PR_FILES)
      throw Error("POLICY_B_GITHUB_CHANGED_FILE_COUNT_DENIED");
    const pages=Math.ceil(expected/FILE_PAGE_SIZE);
    let total=0;
    const files:unknown[]=[];
    for(let page=1;page<=pages;page++){
      const r=await api("/pulls/"+pr+"/files?per_page="+
        FILE_PAGE_SIZE+"&page="+page,true) as {
          json:unknown;next:boolean;bytes:number
        };
      const expectedOnPage=Math.min(FILE_PAGE_SIZE,expected-files.length);
      if(!Array.isArray(r.json)||r.json.length!==expectedOnPage||
         r.next!==(page<pages))
        throw Error("POLICY_B_GITHUB_FILE_PAGE_TRUNCATED");
      total+=r.bytes;
      if(total>MAX_FILES_AGGREGATE_BYTES)
        throw Error("POLICY_B_GITHUB_FILE_PAGES_OVERSIZED");
      files.push(...r.json);
    }
    if(files.length!==expected || new Set(files.map(x=>
      object(x)?x["filename"]:undefined)).size!==expected)
      throw Error("POLICY_B_GITHUB_FILE_SCOPE_NOT_UNIQUE");
    return files;
  }
  const verifyCurrentSourceReview=async(evidence:PolicyBEvidence):Promise<boolean>=>{
    // NO network, OAuth, Owner action, OTP, or PR changes in this method.
    if(!evidence || evidence.environment!=="development" ||
      evidence.project!=="xssrfshdrtdfupgqwfdw" ||
      evidence.purpose!=="ISSUE1947_STAGE2_P1_POLICY_AMENDMENT_REVIEW_ONLY" ||
      evidence.reviewerVerdict!=="PASS_ADVISORY_SOURCE_ONLY" ||
      evidence.reviewerProvenanceCryptographicallyVerified!==false ||
      typeof evidence.prHeadSha!=="string"||!HEAD.test(evidence.prHeadSha) ||
      typeof evidence.reviewerReportSha256!=="string"||
      !DIGEST.test(evidence.reviewerReportSha256) ||
      typeof evidence.reviewerRunId!=="string"||!RUN.test(evidence.reviewerRunId))
      return false;
    const sha=evidence.prHeadSha;
    try{
      const [rawPr,rawRules,rawReviews,rawChecks]=await Promise.all([
        api("/pulls/"+pr),
        api("/rulesets/"+RULESET),
        api("/pulls/"+pr+"/reviews?per_page=100"),
        api("/commits/"+sha+"/check-runs?per_page=100")
      ]);
      if(!object(rawPr)||!object(rawRules)||!object(rawChecks) ||
         !Array.isArray(rawReviews)||!Number.isSafeInteger(rawPr["changed_files"])||
         (rawPr["changed_files"] as number)<1 ||
         (rawPr["changed_files"] as number)>MAX_PR_FILES)return false;
      // A bogus or stale head never starts paging.
      if(!object(rawPr["head"])||rawPr["head"]["sha"]!==sha)return false;
      const rawFiles=await allPrFiles(rawPr["changed_files"] as number);
      // Fail closed on source/body/count drift across page requests.
      const latest=await api("/pulls/"+pr);
      if(!object(latest)||!object(latest["head"])||
         latest["head"]["sha"]!==sha||
         latest["body"]!==rawPr["body"]||
         latest["changed_files"]!==rawPr["changed_files"]||
         latest["state"]!==rawPr["state"]||
         latest["draft"]!==rawPr["draft"]||
         latest["merged"]!==rawPr["merged"]||
         !object(latest["base"])||!object(rawPr["base"])||
         latest["base"]["ref"]!==rawPr["base"]["ref"])return false;
      if(rawPr["state"]!=="open"||rawPr["draft"]!==false ||
        rawPr["merged"]===true || !object(rawPr["head"]) ||
        rawPr["head"]["sha"]!==sha || !object(rawPr["base"]) ||
        rawPr["base"]["ref"]!=="develop" ||
        !object(rawPr["user"])||
        rawPr["user"]["login"]!=="github-actions[bot]" ||
        !allowedRuleset(rawRules))return false;
      if(rawFiles.length===0 || rawFiles.length>=100)return false;
      const names=rawFiles.map(x=>object(x)?x["filename"]:null);
      if(names.some(x=>typeof x!=="string") ||
        new Set(names).size!==names.length ||
        !names.includes(POLICY_DOC) ||
        !requiredSourceFiles.every(path=>names.includes(path)))return false;
      return parsedAdvisory(rawPr,evidence,names as string[]) &&
        trustedHumanReviews(rawReviews,sha) &&
        trustedChecks(rawChecks,sha);
    }catch{
      return false;
    }
  };
  return Object.freeze({verifyCurrentSourceReview});
}
