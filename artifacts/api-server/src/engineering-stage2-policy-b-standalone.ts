/**
 * Standalone source-only Policy B bootstrap. Not referenced by app/index,
 * existing Docker CMD, Nginx or GPT02/B001 workers.
 *
 * DO NOT activate until separately authenticated Owner policy consent,
 * source review of THIS bootstrap, and DEV provisioning gate are recorded.
 */
import {parsePolicyBBootstrapConfig} from
  "./engineering-stage2-policy-b-bootstrap-config.js";

async function main():Promise<void> {
  // Every default-OFF and pin check must pass BEFORE loading the DB, Hub,
  // SMTP, GitHub verifier, HTTP server or worker-related dependencies.
  const config=parsePolicyBBootstrapConfig(process.env);
  const {startPolicyBStandalone}=await import(
    "./engineering-stage2-policy-b-server.js"
  );
  await startPolicyBStandalone(config);
}
main().catch(()=>{
  // Generic fixed error only; never emit secrets, CA contents or OTP.
  console.error("[policy-b] STANDALONE_BOOTSTRAP_REFUSED");
  process.exitCode=1;
});
