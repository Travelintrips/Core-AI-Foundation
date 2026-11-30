import { describe, expect, it } from "vitest";
import { assertDevelopmentDatabaseIsolation } from "../../../../lib/db/src/env.js";

const devRef = "xssrfshdrtdfupgqwfdw";
const devEnv = { APP_ENV: "development", SUPABASE_URL_DEV: `https://${devRef}.supabase.co` };

describe("DEV database pooler project isolation", () => {
  it("accepts a custom runtime role only when its project suffix matches DEV", () => {
    expect(() => assertDevelopmentDatabaseIsolation(`postgresql://aicore_dev_runtime.${devRef}:dummy@aws-1-ap-southeast-2.pooler.supabase.com:6543/postgres`, devEnv)).not.toThrow();
  });
  it("rejects a custom runtime role for a different project", () => {
    expect(() => assertDevelopmentDatabaseIsolation("postgresql://aicore_dev_runtime.otherproject:dummy@aws-1-ap-southeast-2.pooler.supabase.com:6543/postgres", devEnv)).toThrow(/isolation violation/);
  });
  it("rejects a pooler role with no project identity", () => {
    expect(() => assertDevelopmentDatabaseIsolation("postgresql://aicore_dev_runtime:dummy@aws-1-ap-southeast-2.pooler.supabase.com:6543/postgres", devEnv)).toThrow(/must identify/);
  });
});
