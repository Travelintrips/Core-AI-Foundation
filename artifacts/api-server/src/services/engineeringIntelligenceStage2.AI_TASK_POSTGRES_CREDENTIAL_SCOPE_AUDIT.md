# Issue #1947 — AI Task DEV database credential scope audit

**Date:** 2026-12-05 | **Host:** srv1792369 | **Supabase target:** CST-DEV xssrfshdrtdfupgqwfdw | **Scope:** read-only container configuration / PostgreSQL role metadata | **Decision:** HIGH SECURITY GATE / NO_GO

This is a read-only security review. No credential values were read or printed. No container was stopped/restarted, no database connection was changed, no password reset/rotation, no role/GRANT/RLS mutation, no task/batch rows read or written, and no protected GPT02/B001 or PROD operation.

## A. Running DEV application containers configured with the postgres DB username

A metadata-only inventory of running AI Task / Core AI containers on srv1792369 found the following containers. The script parsed **only** the configured DB environment variable name, username and hostname from docker inspect; password, URL path, query parameters and all other values were withheld. docker top confirmed each listed task container runs the Node API server process.

| Container | State at snapshot | DB env name | Configured DB username | Host |
|---|---|---|---|---|
| ai-task-development | running / healthy | SUPABASE_DATABASE_URL_DEV | postgres.xssrfshdrtdfupgqwfdw | aws-1-ap-southeast-2.pooler.supabase.com |
| ai-task-dev-google-direct-authonly-20261121 | running / healthy | SUPABASE_DATABASE_URL_DEV | postgres.xssrfshdrtdfupgqwfdw | aws-1-ap-southeast-2.pooler.supabase.com |
| ai-task190-scoped-dev | running / healthy | SUPABASE_DATABASE_URL_DEV | postgres.xssrfshdrtdfupgqwfdw | aws-1-ap-southeast-2.pooler.supabase.com |
| ai-task189-scoped-dev-2e2c774a-direct | running / healthy | SUPABASE_DATABASE_URL_DEV | postgres.xssrfshdrtdfupgqwfdw | aws-1-ap-southeast-2.pooler.supabase.com |
| ai-task-dev-task183-reconciliation-7a4442b | running / healthy | SUPABASE_DATABASE_URL_DEV | postgres | db.xssrfshdrtdfupgqwfdw.supabase.co |
| oc-task183-reader-canary | running / healthy | SUPABASE_DATABASE_URL_DEV | postgres.xssrfshdrtdfupgqwfdw | aws-1-ap-southeast-2.pooler.supabase.com |

The core-ai-dev container is configured differently: SUPABASE_DEV_DATABASE_URL and SUPABASE_DATABASE_URL_DEV usernames are both aicore_dev_runtime.xssrfshdrtdfupgqwfdw. Its Node API process is running/healthy.

These are **configured credential identities**, not a per-container authentication handshake. PostgreSQL pg_stat_activity readback showed idle postgres sessions via Supavisor, but connection/application attribution is not conclusive because the pooler aggregates connections and application_name is not unique to each container. No query text was read.

## B. Effective database role capabilities

Live PostgreSQL catalog for role postgres in CST-DEV:
- rolcanlogin=true
- rolsuper=false
- rolbypassrls=true
- rolcreatedb=true
- rolcreaterole=true
- rolinherit=true

Thus the role is **not PostgreSQL SUPERUSER**, but it is still a high-privilege owner/admin role that bypasses RLS and can create databases and roles. It can bypass the task and batch RLS policies discussed in the prior Stage-2 audit. It owns the public batch tables autonomous_batches, autonomous_batch_jobs and autonomous_batch_dispatch_outbox; the role therefore has full control over those rows.

This is materially broader than the intended identity of a task-specific worker or reader canary. A container named “scoped-dev” or “reader-canary” does not become scoped/read-only when its configured database login is postgres.

## C. Impact to protected task and batch evidence

If these Node API processes use their configured DSN as intended, they have a database path capable of:
- bypassing RLS on all tables accessible to postgres;
- modifying/deleting protected autonomous_batch_jobs and autonomous_batches rows, including status/checkpoint/evidence/bridge fields;
- modifying/deleting dispatch outbox records and bypassing the lease/evidence checks of the invoker functions;
- writing other protected GPT02/AI Core records regardless of application-specific RLS policies.

This is a **credential-capability risk**, not proof that any container has modified B001-06 or another protected row. No task, batch, evidence or lease contents were read.

The ai-task-production container was observed separately with username ai_task_runtime_login.nzdweipzckfszczzqtuw on the **different PROD project**; it is out of scope and was not touched.

## D. Required remediation plan (not applied)

1. For each of the six DEV containers, establish the minimum required operations and actual query call graph; distinguish persistent API, recovery executor, reader canary, migration-only and temporary QA roles.
2. Replace runtime postgres credentials with purpose-specific NOLOGIN role memberships or dedicated least-privilege login identities. Reader canaries must have SELECT-only, row/task-scoped permissions and no BYPASSRLS. Task-specific writers receive only the exact column/table transition needed.
3. Use a separate short-lived migration/DBA credential only for explicitly approved migrations; do not place it in the long-running API worker environment.
4. Preserve current container and task state during design. Use a parallel disposable role + cloned schema for negative tests before any cutover; prove rollback and deployed role readback.
5. Rotate/revoke the old privileged connection only after all consumers have migrated, owner approves exact scope, and service health plus protected B001/GPT02 no-effect readback pass. **Do not reset or rotate passwords as an exploratory step.**
6. Re-run exact effective privilege catalog checks and container DSN-username inventory after cutover. No role with BYPASSRLS or CREATEROLE may remain in a task worker/reader runtime unless separately justified and approved.

**Gate:** MULTIPLE_DEV_NODE_SERVICES_CONFIGURED_AS_POSTGRES / POSTGRES_ROLE_BYPASSRLS_AND_CREATEROLE_CONFIRMED / CONNECTION_TO_CONTAINER_ATTRIBUTION_PARTIAL / NO_TASK_OR_BATCH_ROWS_READ_OR_MUTATED / SUPERADMIN_APPROVAL_NOT_RECORDED / IMPLEMENTATION_NO_GO / MERGE_NO_GO / DEPLOY_NO_GO.

No database, credentials, container, batch, GPT02, B001 or PROD state changed.

## E. Exact in-container DB client behavior and TLS certificate validation

The actual running image for all six DEV task containers was inspected read-only. Each has the same exact SHA-256 for the DB client source file:
- /app/artifacts/api-server/node_modules/.pnpm/node_modules/@workspace/db/src/index.ts: SHA-256 6a08928595f31f2dd008b950dbf75ab23361a061810432436ff3bed7acb0e7f1.

The source:
1. selects SUPABASE_DATABASE_URL when NODE_ENV=production, otherwise SUPABASE_DATABASE_URL_DEV;
2. passes that configured connection string to node-postgres Pool, then Drizzle;
3. configures ssl as DB_SSL === "false" ? false : { rejectUnauthorized: false }.

All six container metadata snapshots show NODE_ENV=development, APP_ENV=development, and **DB_SSL is absent**. Therefore the running client configuration defaults to TLS encryption with certificate-chain/hostname verification disabled. This is a real source/configuration fact for the inspected image, not proof of a successful man-in-the-middle attack. It weakens protection of the privileged postgres credentials in transit if DNS/network trust is compromised.

The same Node DB-client source hash across all six containers makes this more than an inference from container names. It does not establish every connection's current live session attribution, but the running containers are Node API processes and their environment selects the DEV postgres DSN.

**Required future remediation (not applied):**
- Verify the Supabase pooler/direct DB certificate chain from the exact VPS runtime and supported Node CA store.
- Set certificate verification to true (or pin an approved CA) only after disposable connectivity tests, pool startup, reconnect and rollback tests pass.
- Do not set DB_SSL=false as a workaround.
- Cut over the privileged DB identity to least-privilege roles before considering the TLS finding closed; never rotate passwords without a tested service cutover.

## F. Supabase DEV service-role key is also present in two running task API containers

A metadata-only Docker environment inspection confirmed that SUPABASE_SERVICE_ROLE_KEY_DEV is present (value never read) in:
- ai-task-development
- ai-task-dev-google-direct-authonly-20261121

Both containers' SUPABASE_URL_DEV host resolves from configuration to xssrfshdrtdfupgqwfdw.supabase.co. The other four task containers in the prior inventory did not have that environment variable. Live PostgreSQL catalog confirms the project's service_role has BYPASSRLS=true (NOLOGIN).

Exact in-container source evidence:
- /app/artifacts/api-server/src/lib/supabase.ts SHA-256 9caf8e4fcb2fa8cd45415dfb5a435953458fc33d4cc6a36685f2349fec8530e9 in both containers.
- That source selects SUPABASE_SERVICE_ROLE_KEY_DEV for NODE_ENV=development and passes it to createClient(supabaseUrl, supabaseServiceKey, ...).
- /app/artifacts/api-server/src/app.ts calls ensurePaymentProofBucket() at startup. In ai-task-development, DISABLE_STORAGE_BUCKET_AUTO_CREATE is unset; in the google-direct-authonly container it is true.
- ensurePaymentProofBucket() uses the privileged Supabase client to list storage buckets and, unless the disable flag is true, create the payment-proofs bucket if missing. This is actual server-side use of the service-role key; it does not prove any arbitrary client can obtain the key.
- /app/artifacts/api-server/src/lib/order-sync-scheduler.ts SHA-256 e899582567909e8506f34dd29a6af3d37a6c4df4b2734c9b1267ee5289265e4e also selects the DEV service key for REST calls. However, ai-task-development has LOGISTIC_ORDER_SYNC_ENABLED=false, and app startup disables the scheduler in this development runtime. Do not claim this scheduler is active in that container.

This is distinct from the direct PostgreSQL DSN username postgres.<project-ref>: the service-role key is a separate privileged API credential. The fact that it exists in a server-side environment is not itself proof of disclosure or exploitation, but it grants the application process a service-role path that bypasses RLS and needs a purpose-specific access inventory.

**Required next proof (not performed):**
1. Trace all call sites/routes using the service-role Supabase client and identify the minimum required Storage/PostgREST operations.
2. Confirm neither service-role key is injected into frontend/browser bundles, logs, HTML, error responses, or client-visible configuration.
3. Separate narrowly scoped storage/service tasks from generic task API runtime; use dedicated Storage policies or a dedicated broker where possible. Do not blindly remove the key while existing upload/payment-proof flows may depend on it.
4. Preserve current bucket state and task evidence; use a disposable DEV test project or isolated credentials for negative tests, then owner-approved parallel cutover and rollback.
5. Keep the order sync disabled in CST-DEV unless separately authorized; no sync was triggered during this audit.

No key value was read, copied, emitted, or changed. No Storage API listBuckets call was made; bucket metadata and aggregate object counts were read through SELECT-only catalog queries. No bucket setting or object was modified.

## G. Storage privilege and payment-proof bucket privacy mismatch (CST-DEV)

A read-only catalog query of storage bucket metadata found:
- payment-proofs: public=true; 301 stored objects; bucket created 2026-06-11; objects dated 2026-06-13 through 2026-10-28.
- ai-task-center-documents: public=true; 1 stored object.
- exportimport: public=true; no object-count row was returned.

No object names, paths, owners, metadata, file bytes or payment proof contents were read. Only bucket metadata and aggregate counts were queried.

The running API source /app/artifacts/api-server/src/lib/supabase.ts defines ensurePaymentProofBucket() to create payment-proofs with public:false, 10 MB limit and explicit MIME allowlist **only if the bucket is absent**. The live bucket already exists and is public=true, so the startup check does not reconcile this mismatch or make the existing bucket private. The same source's uploadPaymentProofBuffer() returns a getPublicUrl() URL. The payment-proof public short-link route separately creates a 7-day signed URL after looking up a token hash and active/non-revoked link. Because the bucket is currently public, anyone who obtains an object's path can potentially retrieve it directly through the public object URL without the short-link token. This is a privacy exposure capability, not proof that a particular object's URL was leaked or accessed by an unauthorized person.

**HIGH severity / privacy gate:** payment proofs can contain bank-account details, customer identities, transaction references and receipts. The public bucket setting defeats the intended short-link access boundary for any object path that becomes known. Do not assume random UUID filenames alone are a complete access control.

### Unauthenticated Storage API route code path (reachability caveat)

Running API source hashes:
- routes/storage.ts SHA-256 dae6385edaffa02dffaf7af7dfb08a332ff1661f444f6d4c88e53968e8b47a7e
- routes/index.ts SHA-256 8ed311d2a2dc4d92e3ae748657c2ae7ff46fb5dbc947e37c627951e03a3f1b6f
- middleware/auth.ts SHA-256 296f08550260c90493e6ed9ddbf74ce3c7e03a803e09d36da91ee1a9f7d736be

The storage router is mounted under /api. It exposes:
- POST /storage/uploads/request-url: validates MIME and size (up to 50 MB), then returns a Supabase signed upload URL. It has no explicit requireAuth middleware.
- GET /storage/objects/*path: generates a one-hour signed URL for the supplied object path. It has no explicit requireAuth middleware.
- GET /storage/public-objects/*filePath: returns a public object URL. It has no explicit requireAuth middleware.

The parent router applies extractUser, whose source explicitly says it is soft/non-blocking and does not reject unauthenticated requests. Therefore the source route path has **no hard authentication gate**. However, the Nginx vhost inspected in this review contains specific /api proxy locations and no generic /api route to 127.0.0.1:18181 was identified in the inspected active config. External reachability of these storage endpoints through the current public DEV hostname is therefore **not established**. Do not claim the endpoints were publicly exploited or even externally reachable. They remain a high-priority route-auth regression candidate before any future ingress change or direct internal access.

The payment-proof public router is distinct: its short-link handler validates token format, resolves an active non-revoked token hash and generates a signed URL. Its intended bearer-link behavior does not make the bucket's public flag private.

### Required next proof (not performed)

1. Obtain Owner decision on whether payment-proofs must be private. The application source already indicates private intent; do not silently change live bucket state because 301 existing objects and downstream flows may rely on public URLs.
2. Build a compatibility plan: private bucket + signed short links, audit all stored public URLs and consumers, and prove the existing upload/WhatsApp/Customer Portal flows still work using a disposable bucket first.
3. Check public-bucket exposure without retrieving files: confirm policy, object-path leakage channels and whether any public URLs were distributed; never list object paths or download payment proof files for this audit.
4. Add explicit requireAuth or scoped one-time upload/download tokens to the storage router before routing these endpoints through public ingress. Keep the intentional payment-proof short-link route separately scoped and rate-limited.
5. Verify Nginx ingress and API routing in a controlled test; do not run unauthenticated upload/download requests against live storage during this read-only audit.

No storage bucket setting, object, public URL, payment proof, API route, container or credential was changed. No object file was read.

## H. Bounded browser-bundle exposure check for DEV service-role key

A read-only scan inside ai-task-development checked:
- environment variable **names only** for VITE_* service/role/Supabase key variables: none found;
- built client asset paths under the known dist/assets, client/dist and public/assets patterns for the literal variable name SUPABASE_SERVICE_ROLE_KEY_DEV: no match returned.

This is a limited negative check only. It does **not** prove that no equivalent key value was ever copied into another artifact, source map, log, external static bundle, browser cache or historical build. No secret value was searched, read, copied or printed. Do not treat this as a verified key non-disclosure attestation.
