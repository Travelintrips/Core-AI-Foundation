/** QA-only alias: the production @workspace/db/pg pool is NEVER changed. */
import { Pool as RealPool } from "pg";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { qaSql } from "./pg17-qa-query.mjs";

const SOCK="/tmp/cst-otp-pg17-socket";
const native=process.env.CST_OWNER_OTP_NATIVE_PG17_QA==="true";
let activeQaPool: Pool | null = null;
export function qaRouterPool(): Pool | null { return activeQaPool; }
export class Pool extends RealPool {
  constructor(_unused: unknown) {
    if(native) {
      if(process.env.CST_OWNER_OTP_SYNTHETIC_HTTP_QA!=="true") {
        throw new Error("CST_DEV_OWNER_OTP_LOCAL_HTTP_POOL_SCOPE_BLOCKED");
      }
      // Pinned cluster token + 127.0.0.1 and random port must match.
      qaSql("SELECT 1;");
    } else if(process.env.GITHUB_ACTIONS!=="true" ||
       process.env.CST_OWNER_OTP_SYNTHETIC_HTTP_QA!=="true" ||
       process.env.CST_OWNER_OTP_PG17_SOCKET!==SOCK ||
       !existsSync(join(SOCK,".s.PGSQL.5432"))) {
      throw new Error("CST_DEV_OWNER_OTP_HTTP_TEST_POOL_UNAUTHORIZED");
    }
    super(native ? {
      host:"127.0.0.1",
      port:Number(process.env.CST_OWNER_OTP_NATIVE_PG_PORT),
      database:"postgres",user:"engineering_owner_otp_dev_login",
      password:process.env.PGPASSWORD,ssl:false,max:1,
      connectionTimeoutMillis:5000,idleTimeoutMillis:1000,
      application_name:"cst-issue1947-http-pg17-native-local-qa",
    } : {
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
