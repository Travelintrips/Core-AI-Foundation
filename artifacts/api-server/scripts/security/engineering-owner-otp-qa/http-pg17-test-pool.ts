/**
 * Issue1947 QA-only compile-time @workspace/db/pg adapter.
 * This intentionally replaces the production pool ONLY in a disposable
 * esbuild fixture; never modify or import from production source.
 * A process launched outside the GitHub network-none fixture fails closed.
 */
import { Pool as RealPool } from "pg";
import { existsSync } from "node:fs";
import { join } from "node:path";

const SOCK="/tmp/cst-otp-pg17-socket";
let activeQaPool: Pool | null = null;
/** Reuse the router's ONE restricted connection pool (limit=1). */
export function qaRouterPool(): Pool | null { return activeQaPool; }
export class Pool extends RealPool {
  constructor(_unused: unknown) {
    if(process.env.GITHUB_ACTIONS!=="true" ||
       process.env.CST_OWNER_OTP_SYNTHETIC_HTTP_QA!=="true" ||
       process.env.CST_OWNER_OTP_PG17_SOCKET!==SOCK ||
       !existsSync(join(SOCK,".s.PGSQL.5432"))) {
      throw new Error("CST_DEV_OWNER_OTP_HTTP_TEST_POOL_UNAUTHORIZED");
    }
    super({
      host:SOCK,port:5432,database:"postgres",
      user:"engineering_owner_otp_dev_login",max:1,
      connectionTimeoutMillis:5000,idleTimeoutMillis:1000,
      application_name:"cst-issue1947-http-pg17-network-none-test",
    });
    if(activeQaPool!==null) {
      throw new Error("CST_DEV_OWNER_OTP_QA_SECOND_POOL_FORBIDDEN");
    }
    activeQaPool=this;
  }
}
