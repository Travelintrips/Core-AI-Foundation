import { describe,it,expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname,resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root=resolve(dirname(fileURLToPath(import.meta.url)),"..");
const read=(p:string)=>readFileSync(resolve(root,p),"utf8");
describe("CST-DEV Issue1947 P1 independent Stage-2 design OTP isolation",()=>{
  it("never mounts Stage2 on the shared AI Core app",()=>{
    const app=read("app.ts");
    expect(app).not.toMatch(/engineering-stage2-design(?:-runtime|-http)?\.js/);
    expect(app).not.toContain("/api/engineering-stage2-p1-review");
  });
  it("keeps a dedicated runtime and loopback-only listener",()=>{
    const runtime=read("engineering-stage2-design-runtime.ts");
    expect(runtime).toContain('app.listen(port,"127.0.0.1")');
    expect(runtime).toContain('"/api/engineering-stage2-p1-review"');
    expect(runtime).not.toContain("from \"@workspace/db\"");
    expect(runtime).not.toMatch(/^import\s+[^;]*(?:worker|dispatch|scheduler)/im);
  });
  it("requires a distinct standalone feature flag, DEV project and loopback binding",()=>{
    const b=read("engineering-stage2-design-standalone.ts");
    for(const s of [
      'env["APP_ENV"] !== "development"',
      'env["ENGINEERING_STAGE2_DESIGN_ENABLED"] !== "true"',
      'env["ENGINEERING_STAGE2_DESIGN_STANDALONE_ENABLED"] !== "true"',
      'env["ENGINEERING_STAGE2_DESIGN_PROJECT"] !== PROJECT',
      'env["ENGINEERING_STAGE2_DESIGN_BIND_HOST"] !== HOST',
      'const HOST = "127.0.0.1"',
      "port === 18947",
    ]) expect(b).toContain(s);
  });
  it("isolates SQL tables, role and review ID from historical Owner OTP",()=>{
    const sql=read("../scripts/security/stage2-p1-design-otp-dev-initial.sql");
    expect(sql).toContain("CREATE ROLE engineering_stage2_design_dev_login");
    expect(sql).toContain("engineering_stage2_design_challenges");
    expect(sql).toContain("engineering_stage2_design_decisions");
    expect(sql).toContain("issue1947-p1-terminal-e2e-design-20261206");
    expect(sql).not.toContain("CREATE TABLE ai_platform.engineering_owner_otp");
    const pg=read("services/engineeringStage2DesignOtpPg.ts");
    expect(pg).toContain("engineering_stage2_design_dev_login");
    expect(pg).not.toContain("ai_platform.engineering_owner_otp_decisions");
  });
  it("requires a detached reviewer signature, fixed design hash and isolated key",()=>{
    const router=read("routes/engineering-stage2-design-http.ts");
    expect(router).toContain("verifyStage2ReviewerAttestation");
    expect(router).toContain("CST_DEV_STAGE2_REVIEWER_SIGNATURE_NOT_VERIFIED");
    expect(router).toContain('ENGINEERING_STAGE2_DESIGN_PEPPER');
    expect(router).not.toContain('ENGINEERING_OWNER_OTP_PEPPER');
  });
  it("keeps all implementation, merge, deploy and dispatch permissions false",()=>{
    const core=read("services/engineeringStage2DesignOtpCore.ts");
    expect(core).toContain("implementationAuthorized:false");
    expect(core).toContain("mergePermitted:false");
    expect(core).toContain("deployPermitted:false");
    expect(core).toContain("dispatchPermitted:false");
    expect(core).toContain('releaseDecision:"NO_GO"');
    expect(core).toContain("issue1947-p1-terminal-e2e-design-20261206");
  });
});
