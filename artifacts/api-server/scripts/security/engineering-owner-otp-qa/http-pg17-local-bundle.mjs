// Local-first QA bundle. Same alias and forbidden-import policy as GitHub CI.
import { build } from "esbuild";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here=resolve(fileURLToPath(new URL(".", import.meta.url)));
const root=resolve(here,"../../../../..");
const qa="artifacts/api-server/scripts/security/engineering-owner-otp-qa";
const output=join(root,"artifacts/api-server/dist/engineering-owner-otp-http-pg17-local-qa.mjs");
if(process.env.CST_OWNER_OTP_LOCAL_BUNDLE!=="true") {
  throw new Error("LOCAL_ONLY_HTTP_BUNDLE_SCOPE_REQUIRED");
}
const buildResult=await build({
  absWorkingDir:root,
  entryPoints:[qa+"/http-pg17-e2e.mts"],
  outfile:output,
  bundle:true,
  platform:"node",
  format:"esm",
  packages:"bundle",
  external:["*.node"],
  alias:{
    "@workspace/db/pg":"./"+qa+"/http-pg17-test-pool.ts",
    "pg":"./lib/db/node_modules/pg",
  },
  banner:{js:'import { createRequire as __cstCreateRequire } from "node:module"; const require = __cstCreateRequire(import.meta.url);'},
  metafile:true,
  logLevel:"warning",
});
const paths=Object.keys(buildResult.metafile.inputs).map(p=>p.replaceAll("\\","/"));
const banned=[
  /\/src\/app\.ts$/, /\/src\/index\.ts$/,
  /\/internalAuthService\.ts$/, /\/emailService\.ts$/,
  /\/jobDispatcherService\.ts$/, /\/aiSchedulerService\.ts$/,
  /lib\/db\/src\/index\.ts$/, /lib\/db\/src\/env\.ts$/,
];
if(paths.some(p=>banned.some(r=>r.test(p)))) {
  throw new Error("LOCAL_HTTP_BUNDLE_FORBIDDEN_SHARED_WRITER_IMPORT");
}
if(!paths.some(p=>p.endsWith("/http-pg17-test-pool.ts")) ||
   !paths.some(p=>p.endsWith("/engineering-owner-otp-http.ts"))) {
  throw new Error("LOCAL_HTTP_BUNDLE_MISSING_REAL_ROUTER_OR_TEST_POOL");
}
console.log("LOCAL_HTTP_REAL_ROUTER_SOURCE_AND_QA_POOL_PASS");
console.log("LOCAL_HTTP_NO_SHARED_WRITER_OR_WORKERS_PASS");
console.log("LOCAL_HTTP_BUNDLE_PATH="+output);
