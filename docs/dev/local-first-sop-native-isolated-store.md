# Disposable native SOP_READ authority store (draft)

Default OFF. Never apply SQL to Core, Hub, tenant or any active database. The database name guard is not a substitute for a standalone network-isolated cluster. Use dedicated connections, separate restricted producer and readback roles and supervisor-provisioned native identity. The application never issues grants. No active router registration or dispatch.

Local adapter tests: `node --test scripts/dev/local-first-sop-native-isolated-pg.test.mjs` (4 passed). Standalone PostgreSQL 17 schema tests: 12 checks passed, including unique durable receipt, independent SQL role readback, missing time, wrong event, stale fence, replay and revoked/rotated credentials. Fixture uses SET ROLE; this is not a separately authenticated native receiver, not an actual GPT02/OpenClaw execution, not Final ACK. The disposable container was removed. The fixture only provisions synthetic roles inside the disposable database. No native identity has been verified, and no release is authorized.

Before acceptance, use an isolated native actual session, exact policy ref, separately authenticated producer/receiver, and official gate/readback. No global worker or dispatcher, no B001-06, no PROD or active database changes.
