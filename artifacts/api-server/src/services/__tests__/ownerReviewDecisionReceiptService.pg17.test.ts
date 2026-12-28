import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

const shared = vi.hoisted(() => ({
  pool: null as any,
  runtimePool: null as any,
  Pool: null as any,
}));
vi.mock("@workspace/db", async () => {
  const [{ createRequire }, { drizzle }, schema] = await Promise.all([
    import("node:module"),
    import("drizzle-orm/node-postgres"),
    import("@workspace/db/schema"),
  ]);
  const url = process.env["OWNER_REVIEW_PG17_URL"];
  if (!url) {
    // The integration suite is explicitly skipped in ordinary CI. Do not fail
    // module evaluation merely because no disposable PG17 URL was provided.
    shared.pool = null;
    return { db: null, internalUsersTable: schema.internalUsersTable };
  }
  const requireForDb = createRequire(
    new URL("../../../../../lib/db/package.json", import.meta.url),
  );
  const { Pool } = requireForDb("pg") as {
    Pool: new (options: Record<string, unknown>) => any;
  };
  shared.Pool = Pool;
  shared.pool = new Pool({
    connectionString: url,
    max: 8,
    application_name: "owner-review-pg17-disposable-test",
  });
  // The app runs with the actual restricted DB role; the separate QA
  // superuser pool is reserved for identity checks and test-only fixtures.
  shared.runtimePool = new Pool({
    connectionString: url,
    max: 8,
    options: "-c role=service_role",
    application_name: "owner-review-pg17-disposable-test-runtime",
  });
  return {
    db: drizzle(shared.runtimePool, { schema }),
    internalUsersTable: schema.internalUsersTable,
  };
});

import {
  consumeOwnerReviewOtpChallenge,
  issueOwnerReviewOtpChallenge,
  activateOwnerReviewOtpChallenge,
  getOwnerReviewTargetVersion,
  getOwnerReviewTarget,
  getOwnerReviewReceiptByChallenge,
  canonicalOwnerReceiptPayload,
} from "../ownerReviewDecisionReceiptService.js";

const enabled = Boolean(process.env["OWNER_REVIEW_PG17_URL"]);
const runId = process.env["OWNER_REVIEW_PG17_RUN_ID"] ?? "";
const ownerEmail = `owner-${runId}@example.test`;
const ownerSession = `synthetic-owner-session-${runId}`;
const sha1 = (value: string) => createHash("sha1").update(value).digest("hex");
const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const reviewInput = (suffix: string) => ({
  reviewId: `PR-OWNER-${suffix}`,
  sourceSha: sha1(`source:${runId}:${suffix}`),
  manifestSha256: sha256(`manifest:${runId}:${suffix}`),
  reviewerReportSha256: sha256(`report:${runId}:${suffix}`),
  reviewerRunRef: `native-review-run-${suffix}`,
  reviewerVerdict: "PASS_SOURCE_ONLY",
  decision: "APPROVED_DESIGN_ONLY",
});

async function selectTarget(suffix: string) {
  const target = reviewInput(suffix);
  // Only this verified disposable database fixture is provisioned.
  await shared.pool.query(
    `INSERT INTO ai_platform.owner_review_active_target
    (review_id,source_sha,manifest_sha256,reviewer_report_sha256,reviewer_run_ref,reviewer_verdict)
    VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (singleton) DO UPDATE SET
    review_id=EXCLUDED.review_id,source_sha=EXCLUDED.source_sha,
    manifest_sha256=EXCLUDED.manifest_sha256,
    reviewer_report_sha256=EXCLUDED.reviewer_report_sha256,
    reviewer_run_ref=EXCLUDED.reviewer_run_ref,reviewer_verdict=EXCLUDED.reviewer_verdict`,
    [
      target.reviewId,
      target.sourceSha,
      target.manifestSha256,
      target.reviewerReportSha256,
      target.reviewerRunRef,
      target.reviewerVerdict,
    ],
  );
  return {
    reviewId: target.reviewId,
    decision: target.decision,
    targetVersion: getOwnerReviewTargetVersion(await getOwnerReviewTarget()),
  };
}

let owner: any;
let otherOwner: any;
async function issueActivated(
  owner: any,
  sessionCookie: string,
  input: Awaited<ReturnType<typeof selectTarget>>,
) {
  const challenge = await issueOwnerReviewOtpChallenge(
    owner,
    sessionCookie,
    input,
  );
  expect(
    await activateOwnerReviewOtpChallenge({
      id: challenge.id,
      owner,
      sessionCookie,
      targetVersion: input.targetVersion,
    }),
  ).toBe(true);
  return challenge;
}

beforeAll(async () => {
  if (!enabled) return;
  const rawUrl = process.env["OWNER_REVIEW_PG17_URL"]!;
  // URL() trims surrounding ASCII whitespace; the pg driver receives rawUrl.
  // Reject it so validation and the actual Pool connection string are identical.
  if (rawUrl !== rawUrl.trim() || /[\u0000-\u0020\u007f]/.test(rawUrl)) {
    throw new Error("OWNER_REVIEW_PG17_TARGET_NOT_RUN_OWNED");
  }
  const parsedUrl = new URL(rawUrl);
  const expectedPort = process.env["OWNER_REVIEW_PG17_PORT"] ?? "55497";
  if (
    !/^[0-9]{1,5}$/.test(expectedPort) || Number(expectedPort) < 1024 || Number(expectedPort) > 65535 ||
    !["postgres:", "postgresql:"].includes(parsedUrl.protocol) ||
    parsedUrl.hostname !== "127.0.0.1" ||
    // pg-connection-string maps arbitrary query parameters into Pool config.
    // Reject the entire query string so no connection option can override the
    // URL identity or startup role/options used by this disposable fixture.
    parsedUrl.search !== "" ||
    parsedUrl.port !== expectedPort ||
    parsedUrl.username !== "qa" ||
    parsedUrl.pathname !== "/qa" ||
    !runId
  ) {
    throw new Error("OWNER_REVIEW_PG17_TARGET_NOT_RUN_OWNED");
  }
  const identity = await shared.pool
    .query(`SELECT current_database() AS db, current_user AS role,
    inet_server_port() AS port, current_setting('server_version_num')::int AS version,
    (SELECT rolsuper FROM pg_roles WHERE rolname=current_user) AS superuser,
    shobj_description(oid, 'pg_database') AS marker
    FROM pg_database WHERE datname=current_database()`);
  const row = identity.rows[0];
  if (
    row.db !== "qa" ||
    row.role !== "qa" ||
    row.port !== Number(parsedUrl.port) ||
    row.superuser !== true ||
    row.version < 170000 ||
    row.version >= 180000 ||
    row.marker !== `OWNER_REVIEW_PG17_TEST_RUN:${runId}`
  ) {
    throw new Error("OWNER_REVIEW_PG17_TARGET_NOT_RUN_OWNED");
  }
  const runtime = await shared.runtimePool.query(
    "SELECT current_user AS role, current_database() AS db",
  );
  if (runtime.rows[0].role !== "service_role" || runtime.rows[0].db !== "qa") {
    throw new Error("OWNER_REVIEW_PG17_RUNTIME_ROLE_NOT_RESTRICTED");
  }
  // Verify the restricted runtime role can invoke the narrow Owner row-lock
  // function without receiving UPDATE privileges on internal_users.
  await shared.runtimePool.query(
    "SELECT * FROM ai_platform.lock_owner_review_owner($1)",
    [-1],
  );
  const inserted = await shared.pool.query(
    "INSERT INTO ai_platform.internal_users(email,password_hash,role,account_type,status,must_change_password) VALUES ($1,'synthetic','owner','internal','active',false) RETURNING *",
    [ownerEmail],
  );
  owner = {
    id: inserted.rows[0].id,
    email: inserted.rows[0].email,
    role: inserted.rows[0].role,
    accountType: inserted.rows[0].account_type,
    status: inserted.rows[0].status,
    mustChangePassword: inserted.rows[0].must_change_password,
  };
  const other = await shared.pool.query(
    "INSERT INTO ai_platform.internal_users(email,password_hash,role,account_type,status,must_change_password) VALUES ($1,'synthetic','owner','internal','active',false) RETURNING *",
    [`other-${runId}@example.test`],
  );
  otherOwner = { ...owner, id: other.rows[0].id, email: other.rows[0].email };
  vi.stubEnv("APP_ENV", "development");
  vi.stubEnv("OWNER_REVIEW_OTP_PEPPER",
    "disposable-pg17-owner-review-pepper-with-32-byte-minimum");
});

beforeEach(async () => {
  if (!enabled) return;
  await shared.pool.query(
    "UPDATE ai_platform.internal_users SET role='owner',status='active',account_type='internal',must_change_password=false,email=$2 WHERE id=$1",
    [owner.id, ownerEmail],
  );
});

afterAll(async () => {
  try {
    if (!enabled) return;
    // Receipts are intentionally immutable; the disposable PG17 database is dropped by the QA runner.
    try { await shared.runtimePool.end(); } finally { await shared.pool.end(); }
  } finally {
    vi.unstubAllEnvs();
  }
});

describe.skipIf(!enabled)(
  "Owner review decision receipt on disposable PostgreSQL 17",
  () => {
    it("removes broad default grants and gives the runtime role only the intended privileges", async () => {
      // The disposable fixture deliberately grants all table privileges by
      // default before applying the migration. Prove that the test exercises
      // that deployment condition rather than an already-restricted schema.
      const defaults = await shared.pool.query(`SELECT count(*)::int AS count
        FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a
        JOIN pg_roles r ON r.oid=a.grantee
        WHERE d.defaclnamespace='ai_platform'::regnamespace AND d.defaclobjtype='r'
          AND r.rolname='service_role' AND a.privilege_type IN ('DELETE','TRUNCATE')`);
      expect(defaults.rows[0].count).toBe(2);
      const result = await shared.pool.query(`SELECT
      has_table_privilege('service_role','ai_platform.owner_review_otp_challenges','SELECT') AS challenge_select,
      has_table_privilege('service_role','ai_platform.owner_review_otp_challenges','INSERT') AS challenge_insert,
      has_table_privilege('service_role','ai_platform.owner_review_otp_challenges','UPDATE') AS challenge_table_update,
      has_table_privilege('service_role','ai_platform.owner_review_otp_challenges','DELETE') AS challenge_delete,
      has_table_privilege('service_role','ai_platform.owner_review_otp_challenges','TRUNCATE') AS challenge_truncate,
      has_table_privilege('service_role','ai_platform.owner_review_otp_challenges','TRIGGER') AS challenge_trigger,
      has_table_privilege('service_role','ai_platform.owner_review_otp_challenges','REFERENCES') AS challenge_references,
      has_column_privilege('service_role','ai_platform.owner_review_otp_challenges','attempts','UPDATE') AS attempts_update,
      has_column_privilege('service_role','ai_platform.owner_review_otp_challenges','consumed_at','UPDATE') AS consumed_update,
      has_column_privilege('service_role','ai_platform.owner_review_otp_challenges','source_sha','UPDATE') AS source_update,
      has_table_privilege('service_role','ai_platform.owner_review_decision_receipts','INSERT') AS receipt_insert,
      has_table_privilege('service_role','ai_platform.owner_review_decision_receipts','UPDATE') AS receipt_update,
      has_table_privilege('service_role','ai_platform.owner_review_decision_receipts','DELETE') AS receipt_delete,
      has_table_privilege('service_role','ai_platform.owner_review_active_target','INSERT') AS target_insert,
      has_table_privilege('service_role','ai_platform.owner_review_active_target','UPDATE') AS target_update,
      has_table_privilege('service_role','ai_platform.owner_review_active_target','DELETE') AS target_delete,
      has_function_privilege('service_role','ai_platform.lock_owner_review_active_target()','EXECUTE') AS target_lock,
      has_table_privilege('service_role','ai_platform.internal_users','UPDATE') AS owner_table_update,
      has_function_privilege('service_role','ai_platform.lock_owner_review_owner(integer)','EXECUTE') AS owner_lock`);
      expect(result.rows[0]).toEqual({
        challenge_select: true,
        challenge_insert: true,
        challenge_table_update: false,
        challenge_delete: false,
        challenge_truncate: false,
        challenge_trigger: false,
        challenge_references: false,
        attempts_update: true,
        consumed_update: true,
        source_update: false,
        receipt_insert: true,
        receipt_update: false,
        receipt_delete: false,
        target_insert: false,
        target_update: false,
        target_delete: false,
        target_lock: true,
        owner_table_update: false,
        owner_lock: true,
      });
      const policies = await shared.pool.query(`SELECT cmd FROM pg_policies
        WHERE schemaname='ai_platform' AND tablename='owner_review_otp_challenges'
        AND 'service_role'=ANY(roles) ORDER BY cmd`);
      expect(policies.rows.map((row: { cmd: string }) => row.cmd)).toEqual([
        "INSERT",
        "SELECT",
        "UPDATE",
      ]);
      for (const role of ["anon", "authenticated"]) {
        const access = await shared.pool.query(
          `SELECT EXISTS (
          SELECT 1 FROM (VALUES ('ai_platform.owner_review_active_target'),
          ('ai_platform.owner_review_otp_challenges'),('ai_platform.owner_review_decision_receipts')) t(name)
          CROSS JOIN (VALUES ('SELECT'),('INSERT'),('UPDATE'),('DELETE'),('TRUNCATE'),('REFERENCES'),('TRIGGER')) p(priv)
          WHERE has_table_privilege($1,t.name,p.priv)
        ) AS granted`,
          [role],
        );
        expect(access.rows[0].granted).toBe(false);
      }
    });

    it("preserves shared schema ACL and unrelated access while restricting review objects", async () => {
      const token = randomUUID().replace(/-/g, "");
      const database = `qa_owner_acl_${token}`;
      const unrelated = `qa_owner_unrelated_${token}`;
      const migration = readFileSync(new URL("../../migrations/20261227_dev_owner_review_decision_receipts.sql", import.meta.url), "utf8");
      let roleCreated = false;
      let dbCreated = false;
      let fixture: any;
      let client: any;
      try {
        await shared.pool.query(`CREATE ROLE ${unrelated} NOLOGIN`);
        roleCreated = true;
        await shared.pool.query(`CREATE DATABASE ${database}`);
        dbCreated = true;
        const fixtureUrl = new URL(process.env["OWNER_REVIEW_PG17_URL"]!);
        fixtureUrl.pathname = "/" + database;
        fixture = new shared.Pool({ connectionString: fixtureUrl.toString(), max: 1 });
        client = await fixture.connect();
        await client.query(`CREATE SCHEMA ai_platform;
          CREATE TABLE ai_platform.internal_users(id integer PRIMARY KEY, email text, role text, account_type text, status text, must_change_password boolean);
          CREATE TABLE ai_platform.unrelated_fixture(value text);
          INSERT INTO ai_platform.unrelated_fixture VALUES ('existing-access');
          GRANT USAGE ON SCHEMA ai_platform TO PUBLIC, service_role, ${unrelated};
          GRANT SELECT ON ai_platform.unrelated_fixture TO anon, ${unrelated};
          ALTER DEFAULT PRIVILEGES IN SCHEMA ai_platform GRANT ALL ON TABLES TO service_role, anon, authenticated;`);
        const aclBefore = await client.query("SELECT nspacl::text AS acl FROM pg_namespace WHERE nspname='ai_platform'");
        await client.query(migration);
        const aclAfter = await client.query("SELECT nspacl::text AS acl FROM pg_namespace WHERE nspname='ai_platform'");
        expect(aclAfter.rows).toEqual(aclBefore.rows);
        for (const actor of ["anon", unrelated]) {
          await client.query("BEGIN");
          try {
            await client.query(`SET LOCAL ROLE ${actor}`);
            const unrelatedAccess = await client.query("SELECT value FROM ai_platform.unrelated_fixture");
            expect(unrelatedAccess.rows).toEqual([{ value: "existing-access" }]);
            await expect(client.query("SELECT * FROM ai_platform.owner_review_active_target")).rejects.toThrow(/permission denied/);
          } finally {
            await client.query("ROLLBACK");
          }
        }
      } finally {
        try {
          if (client) {
            try { await client.query("ROLLBACK"); } finally { client.release(); }
          }
        } finally {
          try { if (fixture) await fixture.end(); }
          finally {
            try { if (dbCreated) await shared.pool.query(`DROP DATABASE ${database}`); }
            finally { if (roleCreated) await shared.pool.query(`DROP ROLE ${unrelated}`); }
          }
        }
      }
    });

    it.each([
      {
        actor: "service_role",
        inherit: true,
        set: false,
        admin: false,
        label: "runtime INHERIT-only",
      },
      {
        actor: "service_role",
        inherit: false,
        set: true,
        admin: false,
        label: "runtime SET-only",
      },
      {
        actor: "anon",
        inherit: true,
        set: false,
        admin: false,
        label: "anon inherits runtime",
      },
      {
        actor: "authenticated",
        inherit: false,
        set: true,
        admin: false,
        label: "authenticated assumes runtime",
      },
      {
        actor: "service_role",
        inherit: false,
        set: false,
        admin: true,
        label: "runtime ADMIN-only",
      },
      {
        actor: "anon",
        inherit: false,
        set: false,
        admin: true,
        label: "anon ADMIN-only over runtime",
      },
      {
        actor: "authenticated",
        inherit: false,
        set: false,
        admin: true,
        label: "authenticated ADMIN-only over runtime",
      },
    ])(
      "rejects $label and rolls back the candidate migration",
      async ({ actor, inherit, set, admin }) => {
        // beforeAll has already verified the loopback PG17 disposable identity,
        // marker and QA superuser. Each negative migration uses a fresh, unique
        // database on that exact instance, never a live database.
        const token = randomUUID().replace(/-/g, "");
        const database = `qa_owner_acl_${token}`;
        const grantedRole =
          actor === "service_role" ? `qa_owner_role_${token}` : "service_role";
        const migration = readFileSync(
          new URL(
            "../../migrations/20261227_dev_owner_review_decision_receipts.sql",
            import.meta.url,
          ),
          "utf8",
        );
        let roleCreated = false;
        let membershipGranted = false;
        let dbCreated = false;
        let fixture: any;
        let client: any;
        try {
          if (actor === "service_role") {
            await shared.pool.query(`CREATE ROLE ${grantedRole} NOLOGIN`);
            roleCreated = true;
          }
          const baseline = await shared.pool.query(
            "SELECT pg_has_role($1,$2,'MEMBER') AS member",
            [actor, grantedRole],
          );
          expect(baseline.rows[0].member).toBe(false);
          await shared.pool.query(
            `GRANT ${grantedRole} TO ${actor} WITH INHERIT ${inherit ? "TRUE" : "FALSE"}, SET ${set ? "TRUE" : "FALSE"}, ADMIN ${admin ? "TRUE" : "FALSE"}`,
          );
          membershipGranted = true;
          const membership = await shared.pool.query(
            "SELECT pg_has_role($1,$2,'USAGE') AS inherited, pg_has_role($1,$2,'SET') AS assumable",
            [actor, grantedRole],
          );
          expect(membership.rows[0]).toEqual({
            inherited: inherit,
            assumable: set,
          });
          const administration = await shared.pool.query(
            `SELECT admin_option FROM pg_auth_members
          WHERE member = $1::regrole AND roleid = $2::regrole`,
            [actor, grantedRole],
          );
          expect(administration.rows).toEqual([{ admin_option: admin }]);
          await shared.pool.query(`CREATE DATABASE ${database}`);
          dbCreated = true;
          const fixtureUrl = new URL(process.env["OWNER_REVIEW_PG17_URL"]!);
          fixtureUrl.pathname = "/" + database;
          fixture = new shared.Pool({
            connectionString: fixtureUrl.toString(),
            max: 1,
          });
          await fixture.query(`CREATE SCHEMA ai_platform;
          GRANT USAGE ON SCHEMA ai_platform TO service_role;
          CREATE TABLE ai_platform.internal_users(id integer PRIMARY KEY, email text, role text, account_type text, status text, must_change_password boolean);
          GRANT SELECT, UPDATE ON TABLE ai_platform.internal_users TO service_role;
          ALTER DEFAULT PRIVILEGES IN SCHEMA ai_platform GRANT ALL ON TABLES TO service_role, anon, authenticated;`);
          if (actor === "service_role") {
            await fixture.query(
              `ALTER DEFAULT PRIVILEGES IN SCHEMA ai_platform GRANT ALL ON TABLES TO ${grantedRole}`,
            );
          }
          client = await fixture.connect();
          await expect(client.query(migration)).rejects.toThrow(
            admin
              ? /owner review role has unexpected role administration authority/
              : /owner review (runtime|untrusted) role has unexpected effective privileges/,
          );
          await client.query("ROLLBACK");
          const state = await client.query(`SELECT
          to_regclass('ai_platform.owner_review_active_target') IS NULL AS no_target,
          to_regclass('ai_platform.owner_review_otp_challenges') IS NULL AS no_challenge,
          to_regclass('ai_platform.owner_review_decision_receipts') IS NULL AS no_receipt,
          to_regprocedure('ai_platform.lock_owner_review_active_target()') IS NULL AS no_reader`);
          expect(state.rows[0]).toEqual({
            no_target: true,
            no_challenge: true,
            no_receipt: true,
            no_reader: true,
          });
        } finally {
          try {
            if (client) {
              try { await client.query("ROLLBACK"); }
              finally { client.release(); }
            }
          } finally {
            try { if (fixture) await fixture.end(); }
            finally {
              try { if (dbCreated) await shared.pool.query("DROP DATABASE " + database); }
              finally {
                try {
                  if (membershipGranted) await shared.pool.query("REVOKE " + grantedRole + " FROM " + actor);
                } finally {
                  if (roleCreated) await shared.pool.query("DROP ROLE " + grantedRole);
                }
              }
            }
          }
        }
      },
    );

    it("rejects an unexpected default-ACL grantee with TRUNCATE and fully rolls back", async () => {
      const token = randomUUID().replace(/-/g, "");
      const database = "qa_owner_acl_" + token;
      const unexpectedRole = "qa_owner_unexpected_" + token;
      const migration = readFileSync(
        new URL(
          "../../migrations/20261227_dev_owner_review_decision_receipts.sql",
          import.meta.url,
        ),
        "utf8",
      );
      let roleCreated = false;
      let dbCreated = false;
      let fixture: any;
      let client: any;
      try {
        await shared.pool.query("CREATE ROLE " + unexpectedRole + " NOLOGIN");
        roleCreated = true;
        await shared.pool.query("CREATE DATABASE " + database);
        dbCreated = true;
        const fixtureUrl = new URL(process.env["OWNER_REVIEW_PG17_URL"]!);
        fixtureUrl.pathname = "/" + database;
        fixture = new shared.Pool({
          connectionString: fixtureUrl.toString(),
          max: 1,
        });
        await fixture.query(
          "CREATE SCHEMA ai_platform; " +
            "GRANT USAGE ON SCHEMA ai_platform TO service_role; " +
            "CREATE TABLE ai_platform.internal_users(id integer PRIMARY KEY, email text, role text, account_type text, status text, must_change_password boolean); " +
            "ALTER DEFAULT PRIVILEGES IN SCHEMA ai_platform GRANT ALL ON TABLES TO service_role, anon, authenticated; " +
            "ALTER DEFAULT PRIVILEGES IN SCHEMA ai_platform GRANT TRUNCATE ON TABLES TO " +
            unexpectedRole,
        );
        client = await fixture.connect();
        await expect(client.query(migration)).rejects.toThrow(
          /owner review protected table has unexpected ACL grantee or privilege/,
        );
        await client.query("ROLLBACK");
        const state = await client.query(
          "SELECT " +
            "to_regclass('ai_platform.owner_review_active_target') IS NULL AS no_target, " +
            "to_regclass('ai_platform.owner_review_otp_challenges') IS NULL AS no_challenge, " +
            "to_regclass('ai_platform.owner_review_decision_receipts') IS NULL AS no_receipt, " +
            "to_regprocedure('ai_platform.lock_owner_review_active_target()') IS NULL AS no_reader",
        );
        expect(state.rows[0]).toEqual({
          no_target: true,
          no_challenge: true,
          no_receipt: true,
          no_reader: true,
        });
      } finally {
        try {
          if (client) {
            try {
              await client.query("ROLLBACK");
            } finally {
              client.release();
            }
          }
        } finally {
          try {
            if (fixture) await fixture.end();
          } finally {
            try {
              if (dbCreated)
                await shared.pool.query("DROP DATABASE " + database);
            } finally {
              if (roleCreated)
                await shared.pool.query("DROP ROLE " + unexpectedRole);
            }
          }
        }
      }
    });
    it.each([
      {
        kind: "parameter",
        path: "direct",
        denial: "trigger suppression authority",
      },
      {
        kind: "parameter",
        path: "set",
        denial: "trigger suppression authority",
      },
      {
        kind: "parameter-alter",
        path: "set",
        denial: "trigger suppression authority",
      },
      { kind: "missing-schema-usage", path: "direct", denial: "requires existing ai_platform schema usage" },
      { kind: "schema", path: "direct", denial: "container ownership" },
      { kind: "schema", path: "set", denial: "container ownership" },
      { kind: "database", path: "direct", denial: "container ownership" },
      { kind: "admin", path: "set", denial: "role administration authority" },
      {
        kind: "createrole",
        path: "set",
        denial: "role administration authority",
      },
      {
        kind: "grant-option",
        path: "inherit",
        denial: "runtime role has unexpected effective privileges",
      },
      {
        kind: "target-owner",
        path: "set",
        denial: "initial install refuses pre-existing protected objects",
      },
      {
        kind: "function-default-acl",
        path: "direct",
        denial: "owner review protected function has unexpected ACL grantee or privilege",
      },
      {
        kind: "function-owner",
        path: "direct",
        denial: "initial install refuses pre-existing protected objects",
      },
      {
        kind: "incomplete-admin-table",
        path: "direct",
        denial: "initial install refuses pre-existing protected objects",
      },
    ])(
      "rejects $kind ($path) and fully rolls back the migration",
      async ({ kind, path, denial }) => {
        const token = randomUUID().replace(/-/g, "");
        const database = `qa_owner_acl_${token}`;
        const delegated = `qa_owner_role_${token}`;
        const functionRole = delegated + "_function";
        const adminTarget = `${delegated}_admin`;
        const role = path === "direct" ? "service_role" : delegated;
        const migration = readFileSync(
          new URL(
            "../../migrations/20261227_dev_owner_review_decision_receipts.sql",
            import.meta.url,
          ),
          "utf8",
        );
        let delegatedCreated = false;
        let functionRoleCreated = false;
        let adminCreated = false;
        let parameterGranted = false;
        let dbCreated = false;
        let fixture: any;
        let client: any;
        const parameterPrivilege =
          kind === "parameter-alter" ? "ALTER SYSTEM" : "SET";
        try {
          if (path !== "direct") {
            await shared.pool.query(`CREATE ROLE ${delegated} NOLOGIN`);
            delegatedCreated = true;
            await shared.pool.query(
              `GRANT ${delegated} TO service_role WITH INHERIT ${path === "inherit" ? "TRUE" : "FALSE"}, SET ${path === "set" ? "TRUE" : "FALSE"}, ADMIN FALSE`,
            );
            const access = await shared.pool.query(
              "SELECT pg_has_role('service_role',$1,'USAGE') AS inherited, pg_has_role('service_role',$1,'SET') AS assumable",
              [delegated],
            );
            expect(access.rows[0]).toEqual({
              inherited: path === "inherit",
              assumable: path === "set",
            });
          }
          if (kind === "admin") {
            await shared.pool.query(`CREATE ROLE ${adminTarget} NOLOGIN`);
            adminCreated = true;
            await shared.pool.query(
              `GRANT ${adminTarget} TO ${role} WITH INHERIT FALSE, SET FALSE, ADMIN TRUE`,
            );
            const grant = await shared.pool.query(
              "SELECT admin_option,inherit_option,set_option FROM pg_auth_members WHERE member=$1::regrole AND roleid=$2::regrole",
              [role, adminTarget],
            );
            expect(grant.rows).toEqual([
              { admin_option: true, inherit_option: false, set_option: false },
            ]);
          }
          if (kind === "createrole") {
            await shared.pool.query(`ALTER ROLE ${role} CREATEROLE`);
          }
          if (kind === "parameter" || kind === "parameter-alter") {
            const baseline = await shared.pool.query(
              "SELECT has_parameter_privilege($1,'session_replication_role',$2) AS allowed",
              [role, parameterPrivilege],
            );
            expect(baseline.rows[0].allowed).toBe(false);
            await shared.pool.query(
              `GRANT ${parameterPrivilege} ON PARAMETER session_replication_role TO ${role}`,
            );
            parameterGranted = true;
            const check = await shared.pool.query(
              "SELECT has_parameter_privilege($1,'session_replication_role',$2) AS allowed",
              [role, parameterPrivilege],
            );
            expect(check.rows[0].allowed).toBe(true);
          }
          await shared.pool.query(
            `CREATE DATABASE ${database}${kind === "database" ? ` OWNER ${role}` : ""}`,
          );
          dbCreated = true;
          const fixtureUrl = new URL(process.env["OWNER_REVIEW_PG17_URL"]!);
          fixtureUrl.pathname = "/" + database;
          fixture = new shared.Pool({
            connectionString: fixtureUrl.toString(),
            max: 1,
          });
          await fixture.query(`CREATE SCHEMA ai_platform;
          GRANT USAGE ON SCHEMA ai_platform TO service_role;
          CREATE TABLE ai_platform.internal_users(id integer PRIMARY KEY, email text, role text, account_type text, status text, must_change_password boolean);
          ALTER DEFAULT PRIVILEGES IN SCHEMA ai_platform GRANT ALL ON TABLES TO service_role, anon, authenticated;`);
          if (kind === "missing-schema-usage") {
            await fixture.query("REVOKE USAGE ON SCHEMA ai_platform FROM service_role");
            const usage = await fixture.query("SELECT has_schema_privilege('service_role','ai_platform','USAGE') AS allowed");
            expect(usage.rows[0].allowed).toBe(false);
          }
          if (kind === "function-default-acl") {
            await shared.pool.query("CREATE ROLE " + functionRole + " NOLOGIN");
            functionRoleCreated = true;
            await fixture.query(
              "ALTER DEFAULT PRIVILEGES IN SCHEMA ai_platform GRANT EXECUTE ON FUNCTIONS TO " + functionRole,
            );
          }
          if (kind === "schema")
            await fixture.query(`ALTER SCHEMA ai_platform OWNER TO ${role}`);
          if (kind === "target-owner") {
            // A prior table can retain DDL ownership even after ordinary ACL revocation.
            const createTarget = migration.match(
              /CREATE TABLE ai_platform\.owner_review_active_target \([\s\S]+?\n\);/,
            );
            expect(createTarget).not.toBeNull();
            await fixture.query(createTarget![0]);
            await fixture.query(`ALTER TABLE ai_platform.owner_review_active_target OWNER TO ${role};
            REVOKE ALL ON ai_platform.owner_review_active_target FROM ${role};`);
          }
          if (kind === "function-owner") {
            await fixture.query(`CREATE FUNCTION ai_platform.check_owner_review_consumption_binding()
            RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END;';
            ALTER FUNCTION ai_platform.check_owner_review_consumption_binding() OWNER TO ${role};`);
          }
          if (kind === "incomplete-admin-table") {
            // An authorized owner does not make an incompatible schema safe.
            // Deliberately omit all approval, expiry and binding checks.
            await fixture.query(
              "CREATE TABLE ai_platform.owner_review_otp_challenges(id uuid PRIMARY KEY)",
            );
          }
          let candidate = migration;
          if (kind === "grant-option") {
            // Seed precisely one otherwise allowed privilege, but with delegation
            // authority, just before the actual ACL gate. This models a residual
            // object ACL in the migration transaction without pre-creating any
            // receipt object. Do not modify the gate or the production SQL file.
            const marker = "DO $grants$";
            expect(migration.split(marker)).toHaveLength(2);
            candidate = migration.replace(
              marker,
              `GRANT SELECT ON ai_platform.owner_review_decision_receipts TO ${role} WITH GRANT OPTION;\n${marker}`,
            );
          }
          client = await fixture.connect();
          await expect(client.query(candidate)).rejects.toThrow(denial);
          await client.query("ROLLBACK");
          const state = await client.query(`SELECT
          to_regclass('ai_platform.owner_review_active_target') IS NULL AS no_target,
          to_regclass('ai_platform.owner_review_otp_challenges') IS NULL AS no_challenge,
          to_regclass('ai_platform.owner_review_decision_receipts') IS NULL AS no_receipt,
          to_regprocedure('ai_platform.lock_owner_review_active_target()') IS NULL AS no_reader`);
          expect(state.rows[0]).toEqual({
            no_target: kind !== "target-owner",
            no_challenge: kind !== "incomplete-admin-table",
            no_receipt: true,
            no_reader: true,
          });
          if (kind === "incomplete-admin-table") {
            const columns = await client.query(
              "SELECT attname FROM pg_attribute WHERE attrelid='ai_platform.owner_review_otp_challenges'::regclass AND attnum>0 AND NOT attisdropped ORDER BY attnum",
            );
            expect(columns.rows).toEqual([{ attname: "id" }]);
            const constraints = await client.query(
              "SELECT contype FROM pg_constraint WHERE conrelid='ai_platform.owner_review_otp_challenges'::regclass ORDER BY contype",
            );
            expect(constraints.rows).toEqual([{ contype: "p" }]);
          }
          if (kind === "target-owner") {
            const preserved = await client.query(
              "SELECT relowner::regrole::text AS owner FROM pg_class WHERE oid='ai_platform.owner_review_active_target'::regclass",
            );
            expect(preserved.rows[0].owner).toBe(role);
          }
          if (kind === "function-owner") {
            const preserved = await client.query(
              "SELECT proowner::regrole::text AS owner,prosrc FROM pg_proc WHERE oid='ai_platform.check_owner_review_consumption_binding()'::regprocedure",
            );
            expect(preserved.rows[0]).toEqual({
              owner: role,
              prosrc: "BEGIN RETURN NULL; END;",
            });
          }
        } finally {
          try {
            if (client) {
              try { await client.query("ROLLBACK"); }
              finally { client.release(); }
            }
          } finally {
            try { if (fixture) await fixture.end(); }
            finally {
              try { if (dbCreated) await shared.pool.query("DROP DATABASE " + database); }
              finally {
                try {
                  if (parameterGranted) await shared.pool.query(
                    "REVOKE " + parameterPrivilege + " ON PARAMETER session_replication_role FROM " + role,
                  );
                } finally {
                  try { if (adminCreated) await shared.pool.query("DROP ROLE " + adminTarget); }
                  finally {
                    try { if (delegatedCreated) await shared.pool.query("DROP ROLE " + delegated); }
                    finally { if (functionRoleCreated) await shared.pool.query("DROP ROLE " + functionRole); }
                  }
                }
              }
            }
          }
        }
      },
    );

    it("prevents challenge deletion and truncation even after attempt exhaustion", async () => {
      const input = await selectTarget("NO_RESET");
      const challenge = await issueActivated(owner, ownerSession, input);
      // Reach exhaustion through five valid one-at-a-time database-time failures.
      for (let attempt = 0; attempt < 5; attempt += 1) {
        await shared.runtimePool.query(
          `UPDATE ai_platform.owner_review_otp_challenges
           SET attempts=attempts+1,
               failed_attempts_at=array_append(failed_attempts_at,clock_timestamp()),
               invalidated_at=CASE WHEN attempts+1>=5 THEN clock_timestamp() ELSE invalidated_at END,
               otp_hmac=CASE WHEN attempts+1>=5 THEN repeat('0',64) ELSE otp_hmac END
           WHERE id=$1`,
          [challenge.id],
        );
      }
      await expect(
        shared.runtimePool.query(
          "DELETE FROM ai_platform.owner_review_otp_challenges WHERE id=$1",
          [challenge.id],
        ),
      ).rejects.toThrow(/permission denied/);
      const client = await shared.runtimePool.connect();
      try {
        await client.query("BEGIN");
        await expect(
          client.query(
            "TRUNCATE ai_platform.owner_review_otp_challenges CASCADE",
          ),
        ).rejects.toThrow(/permission denied/);
      } finally {
        try { await client.query("ROLLBACK"); } finally { client.release(); }
      }
      const state = await shared.pool.query(
        "SELECT attempts,invalidated_at,consumed_at FROM ai_platform.owner_review_otp_challenges WHERE id=$1",
        [challenge.id],
      );
      expect(state.rows[0].attempts).toBe(5);
      expect(state.rows[0].invalidated_at).not.toBeNull();
      expect(state.rows[0].consumed_at).toBeNull();
      expect(
        await consumeOwnerReviewOtpChallenge({
          id: challenge.id,
          code: challenge.code,
          owner,
          sessionCookie: ownerSession,
        }),
      ).toEqual({ ok: false, reason: "attempts_exhausted" });
    });

    it("stores only HMAC/fingerprints and appends one canonical DESIGN_ONLY receipt", async () => {
      const input = await selectTarget("ONE");
      const challenge = await issueActivated(owner, ownerSession, input);
      const stored = await shared.pool.query(
        "SELECT otp_hmac,session_fingerprint,owner_email_fingerprint FROM ai_platform.owner_review_otp_challenges WHERE id=$1",
        [challenge.id],
      );
      expect(stored.rows[0].otp_hmac).not.toContain(challenge.code);
      expect(stored.rows[0].session_fingerprint).not.toContain(ownerSession);
      expect(stored.rows[0].owner_email_fingerprint).not.toContain(ownerEmail);

      const result = await consumeOwnerReviewOtpChallenge({
        id: challenge.id,
        code: challenge.code,
        owner,
        sessionCookie: ownerSession,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(
        createHash("sha256").update(result.payloadCanonical).digest("hex"),
      ).toBe(result.payloadSha256);
      const rows = await shared.pool.query(
        "SELECT decision,purpose,payload_sha256,payload_canonical FROM ai_platform.owner_review_decision_receipts WHERE challenge_id=$1",
        [challenge.id],
      );
      expect(rows.rowCount).toBe(1);
      expect(rows.rows[0].decision).toBe("APPROVED_DESIGN_ONLY");
      expect(rows.rows[0].purpose).toBe("DESIGN_ONLY");
      expect(rows.rows[0].payload_sha256).toBe(result.payloadSha256);
      const parsedPayload = JSON.parse(rows.rows[0].payload_canonical);
      expect(parsedPayload.releaseDecision).toBeUndefined();
      expect(parsedPayload.targetRevision).toBe(
        challenge.target.targetRevision,
      );
      expect(canonicalOwnerReceiptPayload(parsedPayload).canonical).toBe(
        result.payloadCanonical,
      );
      await expect(
        shared.pool.query(
          "UPDATE ai_platform.owner_review_decision_receipts SET decision='REJECTED' WHERE challenge_id=$1",
          [challenge.id],
        ),
      ).rejects.toThrow(/append-only/);
      await expect(
        shared.pool.query(
          "DELETE FROM ai_platform.owner_review_decision_receipts WHERE challenge_id=$1",
          [challenge.id],
        ),
      ).rejects.toThrow(/append-only/);
      await expect(
        shared.pool.query(
          "TRUNCATE ai_platform.owner_review_decision_receipts",
        ),
      ).rejects.toThrow(/append-only/);
      const replay = await consumeOwnerReviewOtpChallenge({
        id: challenge.id,
        code: challenge.code,
        owner,
        sessionCookie: ownerSession,
      });
      expect(replay).toEqual({ ok: false, reason: "already_consumed" });
      expect(
        await getOwnerReviewReceiptByChallenge({
          id: challenge.id,
          owner,
          sessionCookie: ownerSession,
        }),
      ).toEqual(result);
      expect(
        await getOwnerReviewReceiptByChallenge({
          id: challenge.id,
          owner,
          sessionCookie: "other-session",
        }),
      ).toBeNull();
      await shared.pool.query(
        "UPDATE ai_platform.internal_users SET role='admin' WHERE id=$1",
        [owner.id],
      );
      expect(
        await consumeOwnerReviewOtpChallenge({
          id: challenge.id,
          code: challenge.code,
          owner,
          sessionCookie: ownerSession,
        }),
      ).toEqual({ ok: false, reason: "owner_inactive" });
      const terminal = await shared.pool.query(
        "SELECT consumed_at, invalidated_at FROM ai_platform.owner_review_otp_challenges WHERE id=$1",
        [challenge.id],
      );
      expect(terminal.rows[0].consumed_at).not.toBeNull();
      expect(terminal.rows[0].invalidated_at).toBeNull();
    });

    it("recovers a receipt using identical JavaScript email normalization", async () => {
      const paddedEmail = `\u00a0${owner.email.toUpperCase()}\u00a0`;
      await shared.pool.query(
        "UPDATE ai_platform.internal_users SET email=$2 WHERE id=$1",
        [owner.id, paddedEmail],
      );
      const comparison = await shared.pool.query(
        "SELECT lower(btrim(email)) AS sql_normalized FROM ai_platform.internal_users WHERE id=$1",
        [owner.id],
      );
      expect(comparison.rows[0].sql_normalized).not.toBe(
        owner.email.trim().toLowerCase(),
      );
      const challenge = await issueActivated(
        owner,
        ownerSession,
        await selectTarget("EMAIL_NORMALIZATION"),
      );
      const result = await consumeOwnerReviewOtpChallenge({
        id: challenge.id,
        code: challenge.code,
        owner,
        sessionCookie: ownerSession,
      });
      expect(result.ok).toBe(true);
      expect(
        await getOwnerReviewReceiptByChallenge({
          id: challenge.id,
          owner,
          sessionCookie: ownerSession,
        }),
      ).toEqual(result);
      await shared.pool.query(
        "UPDATE ai_platform.internal_users SET email=$2 WHERE id=$1",
        [owner.id, `changed-${runId}@example.test`],
      );
      expect(
        await getOwnerReviewReceiptByChallenge({
          id: challenge.id,
          owner,
          sessionCookie: ownerSession,
        }),
      ).toBeNull();
    });

    it("serializes concurrent consumption to exactly one receipt", async () => {
      const challenge = await issueActivated(
        owner,
        ownerSession,
        await selectTarget("RACE"),
      );
      const outcomes = await Promise.all([
        consumeOwnerReviewOtpChallenge({
          id: challenge.id,
          code: challenge.code,
          owner,
          sessionCookie: ownerSession,
        }),
        consumeOwnerReviewOtpChallenge({
          id: challenge.id,
          code: challenge.code,
          owner,
          sessionCookie: ownerSession,
        }),
      ]);
      expect(outcomes.filter((x) => x.ok)).toHaveLength(1);
      expect(
        outcomes.filter((x) => !x.ok && x.reason === "already_consumed"),
      ).toHaveLength(1);
      const count = await shared.pool.query(
        "SELECT count(*)::int AS count FROM ai_platform.owner_review_decision_receipts WHERE challenge_id=$1",
        [challenge.id],
      );
      expect(count.rows[0].count).toBe(1);
    });

    it("limits wrong codes to five attempts and invalidates the challenge", async () => {
      const challenge = await issueActivated(
        owner,
        ownerSession,
        await selectTarget("WRONG"),
      );
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const result = await consumeOwnerReviewOtpChallenge({
          id: challenge.id,
          code: challenge.code === "00000000" ? "00000001" : "00000000",
          owner,
          sessionCookie: ownerSession,
        });
        expect(result).toEqual({ ok: false, reason: "wrong_code" });
      }
      const final = await consumeOwnerReviewOtpChallenge({
        id: challenge.id,
        code: challenge.code,
        owner,
        sessionCookie: ownerSession,
      });
      expect(final).toEqual({ ok: false, reason: "attempts_exhausted" });
      const count = await shared.pool.query(
        "SELECT count(*)::int AS count FROM ai_platform.owner_review_decision_receipts WHERE challenge_id=$1",
        [challenge.id],
      );
      expect(count.rows[0].count).toBe(0);
    });

    it("preserves the failed-OTP budget when a challenge is replaced", async () => {
      const input = await selectTarget("CUMULATIVE_BUDGET");
      const first = await issueActivated(owner, ownerSession, input);
      const wrong = first.code === "00000000" ? "00000001" : "00000000";
      expect(await consumeOwnerReviewOtpChallenge({
        id: first.id, code: wrong, owner, sessionCookie: ownerSession,
      })).toEqual({ ok: false, reason: "wrong_code" });

      // Reissuing invalidates the first challenge but must not reset its
      // failed attempt from the shared 15-minute Owner/revision budget.
      const second = await issueActivated(owner, ownerSession, input);
      for (let attempt = 0; attempt < 4; attempt += 1) {
        expect(await consumeOwnerReviewOtpChallenge({
          id: second.id,
          code: second.code === "00000000" ? "00000001" : "00000000",
          owner,
          sessionCookie: ownerSession,
        })).toEqual({ ok: false, reason: "wrong_code" });
      }
      expect(await consumeOwnerReviewOtpChallenge({
        id: second.id, code: second.code, owner, sessionCookie: ownerSession,
      })).toEqual({ ok: false, reason: "attempts_exhausted" });
      const receipts = await shared.pool.query(
        "SELECT count(*)::int AS count FROM ai_platform.owner_review_decision_receipts WHERE source_sha=$1",
        [second.target.sourceSha],
      );
      expect(receipts.rows[0].count).toBe(0);
    });

    it("keeps recent failed attempts in the rolling window after the challenge ages", async () => {
      const input = await selectTarget("AGED_CHALLENGE_BUDGET");
      const first = await issueActivated(owner, ownerSession, input);
      const wrong = first.code === "00000000" ? "00000001" : "00000000";
      expect(await consumeOwnerReviewOtpChallenge({ id: first.id, code: wrong, owner, sessionCookie: ownerSession })).toEqual({ ok: false, reason: "wrong_code" });
      await shared.pool.query("UPDATE ai_platform.owner_review_otp_challenges SET created_at=clock_timestamp()-interval '14 minutes' WHERE id=$1", [first.id]);
      const second = await issueActivated(owner, ownerSession, input);
      for (let attempt = 0; attempt < 4; attempt += 1) {
        expect(await consumeOwnerReviewOtpChallenge({ id: second.id, code: second.code === "00000000" ? "00000001" : "00000000", owner, sessionCookie: ownerSession })).toEqual({ ok: false, reason: "wrong_code" });
      }
      expect(await consumeOwnerReviewOtpChallenge({ id: second.id, code: second.code, owner, sessionCookie: ownerSession })).toEqual({ ok: false, reason: "attempts_exhausted" });
    });

    it("denies after Owner role is demoted between issue and consume", async () => {
      const challenge = await issueActivated(
        owner,
        ownerSession,
        await selectTarget("DEMOTE"),
      );
      await shared.pool.query(
        "UPDATE ai_platform.internal_users SET role='admin' WHERE id=$1",
        [owner.id],
      );
      const lockedOwner = await shared.runtimePool.query(
        "SELECT * FROM ai_platform.lock_owner_review_owner($1)",
        [owner.id],
      );
      expect(lockedOwner.rows).toEqual([]);
      const result = await consumeOwnerReviewOtpChallenge({
        id: challenge.id,
        code: challenge.code,
        owner,
        sessionCookie: ownerSession,
      });
      expect(result).toEqual({ ok: false, reason: "owner_inactive" });
      const count = await shared.pool.query(
        "SELECT count(*)::int AS count FROM ai_platform.owner_review_decision_receipts WHERE challenge_id=$1",
        [challenge.id],
      );
      expect(count.rows[0].count).toBe(0);
    });

    it("rejects a different session even when the OTP is correct", async () => {
      const challenge = await issueActivated(
        owner,
        ownerSession,
        await selectTarget("SESSION"),
      );
      const result = await consumeOwnerReviewOtpChallenge({
        id: challenge.id,
        code: challenge.code,
        owner,
        sessionCookie: "different-session",
      });
      expect(result).toEqual({ ok: false, reason: "not_found" });
    });

    it("uses database time to reject an expired challenge", async () => {
      const challenge = await issueActivated(
        owner,
        ownerSession,
        await selectTarget("EXPIRED"),
      );
      await shared.pool.query(
        "UPDATE ai_platform.owner_review_otp_challenges SET expires_at=clock_timestamp()+interval '150 milliseconds' WHERE id=$1",
        [challenge.id],
      );
      await shared.pool.query("SELECT pg_sleep(0.2)");
      const result = await consumeOwnerReviewOtpChallenge({
        id: challenge.id,
        code: challenge.code,
        owner,
        sessionCookie: ownerSession,
      });
      expect(result).toEqual({ ok: false, reason: "expired" });
    });

    it("rolls back a receipt inserted before challenge consumption fails", async () => {
      const challenge = await issueActivated(
        owner,
        ownerSession,
        await selectTarget("ROLLBACK"),
      );
      await shared.pool
        .query(`CREATE FUNCTION ai_platform.qa_fail_consume() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.consumed_at IS NOT NULL THEN
            IF NOT EXISTS (SELECT 1 FROM ai_platform.owner_review_decision_receipts WHERE challenge_id=NEW.id) THEN
              RAISE EXCEPTION 'QA receipt not inserted before failure';
            END IF;
            RAISE EXCEPTION 'QA injected failure after receipt insert';
          END IF;
          RETURN NEW;
        END; $$;
        CREATE TRIGGER qa_fail_consume BEFORE UPDATE OF consumed_at ON ai_platform.owner_review_otp_challenges
        FOR EACH ROW EXECUTE FUNCTION ai_platform.qa_fail_consume();`);
      try {
        await expect(
          consumeOwnerReviewOtpChallenge({
            id: challenge.id,
            code: challenge.code,
            owner,
            sessionCookie: ownerSession,
          }),
        ).rejects.toMatchObject({
          cause: expect.objectContaining({
            message: "QA injected failure after receipt insert",
          }),
        });
        const state = await shared.pool.query(
          "SELECT consumed_at, (SELECT count(*)::int FROM ai_platform.owner_review_decision_receipts WHERE challenge_id=$1) AS receipts FROM ai_platform.owner_review_otp_challenges WHERE id=$1",
          [challenge.id],
        );
        expect(state.rows[0]).toEqual({ consumed_at: null, receipts: 0 });
      } finally {
        await shared.pool.query(
          "DROP TRIGGER qa_fail_consume ON ai_platform.owner_review_otp_challenges; DROP FUNCTION ai_platform.qa_fail_consume()",
        );
      }
      expect(
        (
          await consumeOwnerReviewOtpChallenge({
            id: challenge.id,
            code: challenge.code,
            owner,
            sessionCookie: ownerSession,
          })
        ).ok,
      ).toBe(true);
    });

    it("does not consume pending transport or a superseded target", async () => {
      const input = await selectTarget("PENDING");
      const challenge = await issueOwnerReviewOtpChallenge(
        owner,
        ownerSession,
        input,
      );
      const confirm = () =>
        consumeOwnerReviewOtpChallenge({
          id: challenge.id,
          code: challenge.code,
          owner,
          sessionCookie: ownerSession,
        });
      expect(await confirm()).toEqual({
        ok: false,
        reason: "transport_not_accepted",
      });
      expect(
        await activateOwnerReviewOtpChallenge({
          id: challenge.id,
          owner,
          sessionCookie: ownerSession,
          targetVersion: input.targetVersion,
        }),
      ).toBe(true);
      await shared.pool.query(
        "UPDATE ai_platform.owner_review_active_target SET manifest_sha256=$1",
        ["7".repeat(64)],
      );
      await expect(
        issueOwnerReviewOtpChallenge(owner, ownerSession, input),
      ).rejects.toThrow(/SUPERSEDED/);
      expect(await confirm()).toEqual({
        ok: false,
        reason: "target_superseded",
      });
    });

    it("does not mutate another Owner challenge when caller is demoted", async () => {
      const challenge = await issueActivated(
        otherOwner,
        "other-session",
        await selectTarget("OTHER"),
      );
      await shared.pool.query(
        "UPDATE ai_platform.internal_users SET role='admin' WHERE id=$1",
        [owner.id],
      );
      expect(
        await consumeOwnerReviewOtpChallenge({
          id: challenge.id,
          code: challenge.code,
          owner,
          sessionCookie: ownerSession,
        }),
      ).toEqual({ ok: false, reason: "not_found" });
      const state = await shared.pool.query(
        "SELECT consumed_at, invalidated_at, attempts FROM ai_platform.owner_review_otp_challenges WHERE id=$1",
        [challenge.id],
      );
      expect(state.rows[0]).toEqual({
        consumed_at: null,
        invalidated_at: null,
        attempts: 0,
      });
    });

    it("resolves a cross-Owner revision race without leaking the other receipt", async () => {
      const input = await selectTarget("CROSS_RACE");
      const first = await issueActivated(owner, ownerSession, input);
      const second = await issueActivated(otherOwner, "other-session", input);
      const outcomes = await Promise.all([
        consumeOwnerReviewOtpChallenge({
          id: first.id,
          code: first.code,
          owner,
          sessionCookie: ownerSession,
        }),
        consumeOwnerReviewOtpChallenge({
          id: second.id,
          code: second.code,
          owner: otherOwner,
          sessionCookie: "other-session",
        }),
      ]);
      expect(outcomes.filter((x) => x.ok)).toHaveLength(1);
      expect(outcomes.filter((x) => !x.ok)).toEqual([
        { ok: false, reason: "decision_already_recorded" },
      ]);
      expect(
        await getOwnerReviewReceiptByChallenge({
          id: first.id,
          owner: otherOwner,
          sessionCookie: "other-session",
        }),
      ).toBeNull();
    });

    it("rejects an unconsumed receipt direct insert by service_role", async () => {
      const challenge = await issueActivated(
        owner,
        ownerSession,
        await selectTarget("DB_GUARD"),
      );
      const client = await shared.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL ROLE service_role");
        await client.query(
          `INSERT INTO ai_platform.owner_review_decision_receipts
          (id,challenge_id,owner_user_id,decision,purpose,source_sha,manifest_sha256,reviewer_report_sha256,payload_canonical,payload_sha256)
          SELECT $2,id,owner_user_id,decision,purpose,source_sha,manifest_sha256,reviewer_report_sha256,'{}',$3
          FROM ai_platform.owner_review_otp_challenges WHERE id=$1`,
          [challenge.id, randomUUID(), sha256("{}")],
        );
        await expect(client.query("COMMIT")).rejects.toThrow(
          /challenge binding mismatch/,
        );
      } finally {
        try { await client.query("ROLLBACK"); } finally { client.release(); }
      }
      expect(
        await getOwnerReviewReceiptByChallenge({
          id: challenge.id,
          owner,
          sessionCookie: ownerSession,
        }),
      ).toBeNull();
    });

    it("rejects mismatched receipt and orphan consumption by service_role", async () => {
      const challenge = await issueActivated(
        owner,
        ownerSession,
        await selectTarget("DB_MISMATCH"),
      );
      const client = await shared.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL ROLE service_role");
        await client.query(
          `INSERT INTO ai_platform.owner_review_decision_receipts
          (id,challenge_id,owner_user_id,decision,purpose,source_sha,manifest_sha256,reviewer_report_sha256,payload_canonical,payload_sha256)
          SELECT $2,id,owner_user_id,'REJECTED',purpose,source_sha,manifest_sha256,reviewer_report_sha256,'{}',$3
          FROM ai_platform.owner_review_otp_challenges WHERE id=$1`,
          [challenge.id, randomUUID(), sha256("{}")],
        );
        await client.query(
          "UPDATE ai_platform.owner_review_otp_challenges SET consumed_at=clock_timestamp(),otp_hmac=repeat('0',64) WHERE id=$1",
          [challenge.id],
        );
        await expect(client.query("COMMIT")).rejects.toThrow(
          /challenge binding mismatch/,
        );
        await client.query("ROLLBACK");
        await client.query("BEGIN");
        await client.query("SET LOCAL ROLE service_role");
        await client.query(
          "UPDATE ai_platform.owner_review_otp_challenges SET consumed_at=clock_timestamp(),otp_hmac=repeat('0',64) WHERE id=$1",
          [challenge.id],
        );
        await expect(client.query("COMMIT")).rejects.toThrow(
          /consumption requires committed receipt/,
        );
      } finally {
        try { await client.query("ROLLBACK"); } finally { client.release(); }
      }
      expect(
        (
          await consumeOwnerReviewOtpChallenge({
            id: challenge.id,
            code: challenge.code,
            owner,
            sessionCookie: ownerSession,
          })
        ).ok,
      ).toBe(true);
    });

    it("rejects orphan consumption even with a caller-controlled UUID equality operator", async () => {
      const seed = await issueActivated(
        owner,
        ownerSession,
        await selectTarget("SEARCH_PATH_SEED"),
      );
      expect(
        (
          await consumeOwnerReviewOtpChallenge({
            id: seed.id,
            code: seed.code,
            owner,
            sessionCookie: ownerSession,
          })
        ).ok,
      ).toBe(true);
      const orphan = await issueActivated(
        owner,
        ownerSession,
        await selectTarget("SEARCH_PATH_ORPHAN"),
      );
      const schema = `qa_owner_shadow_${randomUUID().replace(/-/g, "")}`;
      const client = await shared.pool.connect();
      try {
        await client.query(`CREATE SCHEMA ${schema};
          CREATE FUNCTION ${schema}.always_match(uuid,uuid) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT true';
          CREATE OPERATOR ${schema}.= (FUNCTION=${schema}.always_match, LEFTARG=uuid, RIGHTARG=uuid);
          GRANT USAGE ON SCHEMA ${schema} TO service_role;`);
        await client.query("BEGIN");
        await client.query("SET LOCAL ROLE service_role");
        await client.query(`SET LOCAL search_path TO ${schema}, pg_catalog`);
        const shadow = await client.query(
          "SELECT $1::uuid = $2::uuid AS matched",
          [seed.id, orphan.id],
        );
        expect(shadow.rows[0].matched).toBe(true);
        await client.query(
          "UPDATE ai_platform.owner_review_otp_challenges SET consumed_at=clock_timestamp(),otp_hmac=repeat('0',64) WHERE id OPERATOR(pg_catalog.=) $1::uuid",
          [orphan.id],
        );
        await expect(client.query("COMMIT")).rejects.toThrow(
          /consumption requires committed receipt/,
        );
      } finally {
        try {
          await client.query("ROLLBACK");
          await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        } finally {
          client.release();
        }
      }
      expect(
        await getOwnerReviewReceiptByChallenge({
          id: orphan.id,
          owner,
          sessionCookie: ownerSession,
        }),
      ).toBeNull();
    });

    it("serializes target rotation against confirmation and rejects the old revision even with identical evidence", async () => {
      const input = await selectTarget("TARGET_LOCK");
      const challenge = await issueActivated(owner, ownerSession, input);
      const admin = await shared.pool.connect();
      let confirm:
        | ReturnType<typeof consumeOwnerReviewOtpChallenge>
        | undefined;
      try {
        await admin.query("BEGIN");
        const rotated = await admin.query(
          "UPDATE ai_platform.owner_review_active_target SET review_id=review_id RETURNING revision",
        );
        expect(rotated.rows[0].revision).not.toBe(
          challenge.target.targetRevision,
        );
        confirm = consumeOwnerReviewOtpChallenge({
          id: challenge.id,
          code: challenge.code,
          owner,
          sessionCookie: ownerSession,
        });
        // Attach a rejection handler immediately while preserving the original promise for the assertion below.
        void confirm.catch(() => {});
        // The old target must not be usable while an administrator owns the
        // exclusive row lock. Observe a real PostgreSQL lock wait.
        let blocked = false;
        for (let attempt = 0; attempt < 60; attempt++) {
          const wait = await shared.pool.query(`SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity WHERE pid<>pg_backend_pid()
            AND application_name='owner-review-pg17-disposable-test-runtime'
            AND wait_event_type='Lock' AND query LIKE '%lock_owner_review_active_target%'
          ) AS blocked`);
          if (wait.rows[0].blocked) {
            blocked = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(blocked).toBe(true);
        await admin.query("COMMIT");
        expect(await confirm).toEqual({
          ok: false,
          reason: "target_superseded",
        });
        await expect(
          issueOwnerReviewOtpChallenge(owner, ownerSession, input),
        ).rejects.toThrow(/SUPERSEDED/);
      } finally {
        try { await admin.query("ROLLBACK"); } finally {
          try { admin.release(); } finally {
            if (confirm) await confirm.catch(() => {});
          }
        }
      }
    });

    it("prevents runtime target writes and direct activation of a superseded revision", async () => {
      const input = await selectTarget("DIRECT_STALE");
      const challenge = await issueOwnerReviewOtpChallenge(
        owner,
        ownerSession,
        input,
      );
      await selectTarget("DIRECT_STALE"); // identical tuple, new revision
      const client = await shared.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL ROLE service_role");
        await expect(
          client.query(
            "UPDATE ai_platform.owner_review_active_target SET review_id=review_id",
          ),
        ).rejects.toThrow(/permission denied/);
        await client.query("ROLLBACK");
        await client.query("BEGIN");
        await client.query("SET LOCAL ROLE service_role");
        await expect(
          client.query(
            "UPDATE ai_platform.owner_review_otp_challenges SET transport_accepted_at=clock_timestamp() WHERE id=$1",
            [challenge.id],
          ),
        ).rejects.toThrow(/active target mismatch/);
      } finally {
        try { await client.query("ROLLBACK"); } finally { client.release(); }
      }
      expect(
        await activateOwnerReviewOtpChallenge({
          id: challenge.id,
          owner,
          sessionCookie: ownerSession,
          targetVersion: input.targetVersion,
        }),
      ).toBe(false);
    });

    it("rejects direct expired and exhausted transitions through service_role", async () => {
      const client = await shared.pool.connect();
      try {
        const attemptsInput = await selectTarget("EXHAUSTED");
        const attemptsChallenge = await issueOwnerReviewOtpChallenge(
          owner,
          ownerSession,
          attemptsInput,
        );
        await client.query("BEGIN");
        await client.query("SET LOCAL ROLE service_role");
        await expect(
          client.query(
            "UPDATE ai_platform.owner_review_otp_challenges SET attempts=5,transport_accepted_at=clock_timestamp() WHERE id=$1",
            [attemptsChallenge.id],
          ),
        ).rejects.toThrow(/failed-attempt timestamps|exhausted|not eligible/);
        await client.query("ROLLBACK");
        await client.query("BEGIN");
        await client.query("SET LOCAL ROLE service_role");
        // Reach exhaustion only through five valid append-only attempts.
        for (let attempt = 0; attempt < 5; attempt += 1) {
          await client.query(
            `UPDATE ai_platform.owner_review_otp_challenges
             SET attempts=attempts+1,
                 failed_attempts_at=array_append(failed_attempts_at,clock_timestamp()),
                 invalidated_at=CASE WHEN attempts+1>=5 THEN clock_timestamp() ELSE invalidated_at END,
                 otp_hmac=CASE WHEN attempts+1>=5 THEN repeat('0',64) ELSE otp_hmac END
             WHERE id=$1`,
            [attemptsChallenge.id],
          );
        }
        await client.query("COMMIT");
        await client.query("BEGIN");
        await client.query("SET LOCAL ROLE service_role");
        await expect(
          client.query(
            "UPDATE ai_platform.owner_review_otp_challenges SET transport_accepted_at=clock_timestamp() WHERE id=$1",
            [attemptsChallenge.id],
          ),
        ).rejects.toThrow(/terminal challenge/);
        await client.query("ROLLBACK");
        const expiryInput = await selectTarget("EXPIRED_DIRECT");
        const expPending = await issueOwnerReviewOtpChallenge(
          owner,
          ownerSession,
          expiryInput,
        );
        const expAccepted = await issueActivated(
          otherOwner,
          "other-session",
          expiryInput,
        );
        await shared.pool.query(
          "UPDATE ai_platform.owner_review_otp_challenges SET expires_at=clock_timestamp()+interval '150 milliseconds' WHERE id=ANY($1::uuid[])",
          [[expPending.id, expAccepted.id]],
        );
        await shared.pool.query("SELECT pg_sleep(0.2)");
        await client.query("BEGIN");
        await client.query("SET LOCAL ROLE service_role");
        await expect(
          client.query(
            "UPDATE ai_platform.owner_review_otp_challenges SET transport_accepted_at=clock_timestamp() WHERE id=$1",
            [expPending.id],
          ),
        ).rejects.toThrow(/transition not eligible/);
        await client.query("ROLLBACK");
        await client.query("BEGIN");
        await client.query("SET LOCAL ROLE service_role");
        await expect(
          client.query(
            "UPDATE ai_platform.owner_review_otp_challenges SET consumed_at=clock_timestamp(),otp_hmac=repeat('0',64) WHERE id=$1",
            [expAccepted.id],
          ),
        ).rejects.toThrow(/transition not eligible/);
      } finally {
        try { await client.query("ROLLBACK"); } finally { client.release(); }
      }
    });

    it("rejects duplicate JSON keys and whitespace even with a matching digest through service_role", async () => {
      await selectTarget("CANONICAL");
      await shared.pool.query(
        "UPDATE ai_platform.owner_review_active_target SET reviewer_run_ref=$1",
        ['review-漢字-"quote"-tab\t-newline\n'],
      );
      const target = await getOwnerReviewTarget();
      const input = {
        reviewId: target.reviewId,
        decision: "APPROVED_DESIGN_ONLY",
        targetVersion: getOwnerReviewTargetVersion(target),
      };
      const challenge = await issueActivated(owner, ownerSession, input);
      const c = (
        await shared.pool.query(
          "SELECT *,date_trunc('milliseconds',clock_timestamp()) AS issued FROM ai_platform.owner_review_otp_challenges WHERE id=$1",
          [challenge.id],
        )
      ).rows[0];
      const receiptId = randomUUID();
      const payload = canonicalOwnerReceiptPayload({
        authMethod: "email_otp_step_up",
        challengeId: c.id,
        decision: c.decision,
        environment: c.environment,
        issuedAt: c.issued.toISOString(),
        manifestSha256: c.manifest_sha256,
        nonceHash: c.nonce_hash,
        ownerEmailFingerprint: c.owner_email_fingerprint,
        ownerUserId: c.owner_user_id,
        project: c.project,
        purpose: c.purpose,
        receiptId,
        reviewId: c.review_id,
        reviewerReportSha256: c.reviewer_report_sha256,
        reviewerRunRef: c.reviewer_run_ref,
        reviewerVerdict: c.reviewer_verdict,
        schemaVersion: 1,
        sessionFingerprint: c.session_fingerprint,
        sourceSha: c.source_sha,
        targetRevision: c.target_revision,
        verifier: "owner-review-receipt-v1",
      });
      const client = await shared.pool.connect();
      try {
        for (const noncanonical of [
          payload.canonical + " ",
          '{"schemaVersion":1,' + payload.canonical.slice(1),
        ]) {
          expect(JSON.parse(noncanonical)).toEqual(
            JSON.parse(payload.canonical),
          );
          await client.query("BEGIN");
          await client.query("SET LOCAL ROLE service_role");
          await client.query(
            `INSERT INTO ai_platform.owner_review_decision_receipts
            (id,challenge_id,owner_user_id,decision,purpose,source_sha,manifest_sha256,reviewer_report_sha256,payload_canonical,payload_sha256,issued_at)
            SELECT $2,id,owner_user_id,decision,purpose,source_sha,manifest_sha256,reviewer_report_sha256,$3,$4,$5
            FROM ai_platform.owner_review_otp_challenges WHERE id=$1`,
            [
              challenge.id,
              receiptId,
              noncanonical,
              sha256(noncanonical),
              c.issued,
            ],
          );
          await client.query(
            "UPDATE ai_platform.owner_review_otp_challenges SET consumed_at=clock_timestamp(),otp_hmac=repeat('0',64) WHERE id=$1",
            [challenge.id],
          );
          await expect(client.query("COMMIT")).rejects.toThrow(
            /canonical payload binding mismatch/,
          );
          await client.query("ROLLBACK");
        }
      } finally {
        try { await client.query("ROLLBACK"); } finally { client.release(); }
      }
      const result = await consumeOwnerReviewOtpChallenge({
        id: challenge.id,
        code: challenge.code,
        owner,
        sessionCookie: ownerSession,
      });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(
          canonicalOwnerReceiptPayload(JSON.parse(result.payloadCanonical))
            .sha256,
        ).toBe(result.payloadSha256);
      }
    });

    it("rechecks password-change requirement under Owner lock at issue, activate and confirm", async () => {
      const input = await selectTarget("PASSWORD");
      await shared.pool.query(
        "UPDATE ai_platform.internal_users SET must_change_password=true WHERE id=$1",
        [owner.id],
      );
      await expect(
        issueOwnerReviewOtpChallenge(owner, ownerSession, input),
      ).rejects.toThrow(/OWNER_REVIEW_OWNER_REQUIRED/);
      await shared.pool.query(
        "UPDATE ai_platform.internal_users SET must_change_password=false WHERE id=$1",
        [owner.id],
      );
      const pending = await issueOwnerReviewOtpChallenge(
        owner,
        ownerSession,
        input,
      );
      await shared.pool.query(
        "UPDATE ai_platform.internal_users SET must_change_password=true WHERE id=$1",
        [owner.id],
      );
      expect(
        await activateOwnerReviewOtpChallenge({
          id: pending.id,
          owner,
          sessionCookie: ownerSession,
          targetVersion: input.targetVersion,
        }),
      ).toBe(false);
      await shared.pool.query(
        "UPDATE ai_platform.internal_users SET must_change_password=false WHERE id=$1",
        [owner.id],
      );
      const challenge = await issueActivated(owner, ownerSession, input);
      await shared.pool.query(
        "UPDATE ai_platform.internal_users SET must_change_password=true WHERE id=$1",
        [owner.id],
      );
      expect(
        await consumeOwnerReviewOtpChallenge({
          id: challenge.id,
          code: challenge.code,
          owner,
          sessionCookie: ownerSession,
        }),
      ).toEqual({ ok: false, reason: "owner_inactive" });
      expect(
        await getOwnerReviewReceiptByChallenge({
          id: challenge.id,
          owner,
          sessionCookie: ownerSession,
        }),
      ).toBeNull();
    });

    it("invalidates a prior active challenge for the same exact review revision", async () => {
      const input = await selectTarget("REPLACE");
      const first = await issueActivated(owner, ownerSession, input);
      const second = await issueActivated(owner, ownerSession, input);
      const firstState = await shared.pool.query(
        "SELECT invalidated_at FROM ai_platform.owner_review_otp_challenges WHERE id=$1",
        [first.id],
      );
      expect(firstState.rows[0].invalidated_at).not.toBeNull();
      const result = await consumeOwnerReviewOtpChallenge({
        id: first.id,
        code: first.code,
        owner,
        sessionCookie: ownerSession,
      });
      expect(result).toEqual({ ok: false, reason: "invalidated" });
      expect(second.id).not.toBe(first.id);
    });
  },
);
