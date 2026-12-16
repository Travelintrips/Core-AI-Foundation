"""Run the candidate only on a second disposable PG17 database in CI."""
import json
import os
from pathlib import Path
import secrets
import tempfile
import unittest

from test_issue1947_release_provider_pg17 import fixture_directory


if __name__ == "__main__":
    directory = fixture_directory()
    import psycopg

    from issue1947_dev_release_authorization import ReleaseGrantDenied
    from test_issue1947_release_provider import ProviderFixture
    from test_issue1947_release_receipts import OWNER, STAGE, digest, encode

    DATABASE = "cst_issue1947_ledger_fixture"
    RECEIPTS = "cst_dev_release_1947_store.receipts"
    EVENTS = "cst_dev_release_1947_store.terminal_events"
    ROLES = {STAGE: "fixture_ledger_stage", OWNER: "fixture_ledger_owner"}
    VIEWS = {STAGE: "cst_dev_release_1947.stage2_receipts",
             OWNER: "cst_dev_release_1947.owner_receipts"}

    def connect(role):
        with tempfile.NamedTemporaryFile(dir=os.environ["RUNNER_TEMP"]) as empty:
            return psycopg.connect(
                host=directory, port=5432, dbname=DATABASE, user=role,
                passfile=empty.name, connect_timeout=3, autocommit=True,
                options="-c default_transaction_read_only=on -c statement_timeout=1500"
                if role in ROLES.values() else "")

    class LedgerPgTests(ProviderFixture, unittest.TestCase):
        @classmethod
        def setUpClass(cls):
            super().setUpClass()
            cls.admin = connect("postgres")
            cls.addClassCleanup(cls.admin.close)
            identity = cls.admin.execute("""
                SELECT current_database(), current_user,
                       current_setting('server_version_num')::int / 10000,
                       inet_server_addr() IS NULL AND inet_client_addr() IS NULL,
                       NOT EXISTS (SELECT FROM pg_namespace WHERE nspname NOT LIKE 'pg_%'
                                   AND nspname NOT IN ('information_schema','public')),
                       NOT EXISTS (SELECT FROM pg_class WHERE relnamespace = 'public'::regnamespace)
            """).fetchone()
            if identity != (DATABASE, "postgres", 17, True, True, True):
                raise RuntimeError("Expected a separate empty PG17 ledger fixture")
            with cls.admin.transaction():
                cls.admin.execute("""
                    REVOKE ALL ON DATABASE cst_issue1947_ledger_fixture FROM PUBLIC;
                    REVOKE ALL ON SCHEMA public FROM PUBLIC;
                    CREATE ROLE fixture_ledger_stage LOGIN NOINHERIT;
                    CREATE ROLE fixture_ledger_owner LOGIN NOINHERIT;
                    GRANT CONNECT ON DATABASE cst_issue1947_ledger_fixture
                        TO fixture_ledger_stage, fixture_ledger_owner;
                """)
            sql = Path(__file__).with_name("issue1947_release_ledger_candidate.sql")
            cls.admin.execute(sql.read_text(encoding="utf-8"))

        def setUp(self):
            super().setUp()
            # ProviderFixture.bind_packet replaces self.readers with in-memory
            # fakes on each new pair. Keep the database connections separate.
            self.pg_readers = {}
            for kind, role in ROLES.items():
                self.pg_readers[kind] = connect(role)
                self.addCleanup(self.pg_readers[kind].close)
            self.now = self.admin.execute(
                "SELECT floor(extract(epoch FROM statement_timestamp()))::bigint").fetchone()[0]
            self.clock.return_value = self.now
            self.prepare()

        def prepare(self, *, stage=None, owner=None):
            def fields(delta, overrides):
                return dict(issued_at=self.now - delta, expires_at=self.now + 300,
                            receipt_id=secrets.token_hex(16)) | (overrides or {})
            self.bind_packet(stage=fields(60, stage), owner=fields(40, owner),
                             grant=dict(issued_at=self.now - 20, expires_at=self.now + 200))
            for kind, reader in self.pg_readers.items():
                self.assertIsInstance(reader, psycopg.Connection)
                self.assertEqual(reader.info.user, ROLES[kind])
                self.assertEqual(reader.info.dbname, DATABASE)

        def put(self, raw, claims=None):
            actual, = self.admin.execute(
                f"INSERT INTO {RECEIPTS} (payload, claims) VALUES (%s,%s::jsonb) RETURNING receipt_sha256",
                (raw, (claims or raw).decode('ascii'))).fetchone()
            self.assertEqual(actual, digest(raw))

        def seed(self):
            with self.admin.transaction():
                self.put(self.data[STAGE])
                self.put(self.data[OWNER])

        def end_receipt(self, kind, event):
            self.admin.execute(f"INSERT INTO {EVENTS} (receipt_sha256,event_kind) VALUES (%s,%s)",
                               (digest(self.data[kind]), event))

        def visible(self, kind):
            return self.pg_readers[kind].execute(
                f"SELECT payload,state FROM {VIEWS[kind]} WHERE receipt_sha256=%s",
                (digest(self.data[kind]),)).fetchall()

        def test_real_views_through_provider_and_client_only_compare(self):
            self.seed()
            for kind in ROLES:
                self.assertEqual(self.visible(kind), [(self.data[kind], "CURRENT_UNSPENT")])
            before = self.admin.execute(f"SELECT xmin::text,ctid::text,* FROM {RECEIPTS} ORDER BY 3").fetchall()
            result = self.exchange(self.pg_readers)
            for field in ("stage2_readback_matches", "owner_readback_matches"):
                self.assertIs(result[field], True)
            for field in ("receipt_consumed", "release_authorized", "deployment_authorized",
                          "prod_authorized", "worker_authorized"):
                self.assertIs(result[field], False)
            self.assertEqual(self.admin.execute(
                f"SELECT xmin::text,ctid::text,* FROM {RECEIPTS} ORDER BY 3").fetchall(), before)
            for kind in ROLES:
                self.assertEqual(self.visible(kind), [(self.data[kind], "CURRENT_UNSPENT")])

        def test_acl_and_rls_boundaries(self):
            self.seed()
            for kind, reader in self.pg_readers.items():
                other = OWNER if kind == STAGE else STAGE
                self.assertEqual(reader.execute("SHOW transaction_read_only").fetchone(), ("on",))
                self.assertEqual(reader.execute("""
                    SELECT has_schema_privilege(current_user,'cst_dev_release_1947_store','USAGE'),
                           has_schema_privilege(current_user,'cst_dev_release_1947','CREATE'),
                           pg_has_role(current_user,'fixture_ledger_projection','MEMBER'),
                           has_table_privilege(current_user,%s,'INSERT,UPDATE,DELETE')
                """, (VIEWS[kind],)).fetchone(), (False, False, False, False))
                for relation in (VIEWS[other], RECEIPTS, EVENTS, "cst_dev_release_1947_store.eligible"):
                    with self.assertRaises(psycopg.errors.InsufficientPrivilege):
                        reader.execute(f"SELECT * FROM {relation}")
                reader.execute("SET default_transaction_read_only = off")
                for relation in (RECEIPTS, EVENTS):
                    with self.assertRaises(psycopg.errors.InsufficientPrivilege):
                        reader.execute(f"DELETE FROM {relation} WHERE false")
            self.assertEqual(self.admin.execute("""
                SELECT count(*) FROM pg_class WHERE relnamespace='cst_dev_release_1947_store'::regnamespace
                AND relkind='r' AND relrowsecurity AND relforcerowsecurity
            """).fetchone(), (2,))
            self.assertEqual(self.admin.execute("""
                SELECT rolcanlogin, rolbypassrls, rolsuper FROM pg_roles
                WHERE rolname='fixture_ledger_projection'
            """).fetchone(), (False, False, False))

        def test_terminal_states_invalidate_exact_dependents(self):
            for kind in ROLES:
                for event in ("SPENT", "REVOKED"):
                    with self.subTest(kind=kind, event=event):
                        self.prepare()
                        self.seed()
                        self.end_receipt(kind, event)
                        self.assertFalse(self.visible(OWNER))
                        self.assertEqual(bool(self.visible(STAGE)), kind == OWNER)
                        with self.assertRaises(psycopg.errors.UniqueViolation):
                            self.end_receipt(kind, event)
                        with self.assertRaises(ReleaseGrantDenied):
                            self.exchange(self.pg_readers)

        def test_revocation_during_owner_read_blocks_second_lookup(self):
            self.seed()
            original = self.attest[OWNER]

            def revoke_stage(nonce):
                response = original(nonce)
                self.end_receipt(STAGE, "REVOKED")
                return response

            self.attest[OWNER] = revoke_stage
            with self.assertRaises(ReleaseGrantDenied):
                self.exchange(self.pg_readers)
            self.assertEqual([c[0] for c in self.calls], [STAGE, OWNER])
            self.assertFalse(self.visible(OWNER))

        def test_legacy_or_wrong_claims_cannot_enter(self):
            raw = self.data[STAGE]
            doc = json.loads(raw)
            for change in (dict(kind="DESIGN_ONLY"), dict(environment="production"),
                           dict(decision="ACCEPT_REDUCED_REVIEWER_PROVENANCE"),
                           dict(expires_at=self.now + 901), dict(state="CURRENT_UNSPENT"),
                           dict(release=self.release | {"inventory_sha256": None})):
                with self.subTest(field=next(iter(change))), self.assertRaises(psycopg.IntegrityError):
                    self.put(encode(doc | change))
            with self.assertRaises(psycopg.IntegrityError):
                self.put(raw, encode(doc | dict(issuer="another-reviewer")))
            with self.assertRaises(psycopg.IntegrityError):
                self.put(b'{"environment":"development",' + raw[1:])

        def test_duplicate_and_orphan_are_rejected(self):
            with self.assertRaises(psycopg.errors.ForeignKeyViolation):
                self.put(self.data[OWNER])
            self.seed()
            with self.assertRaises(psycopg.errors.UniqueViolation):
                self.put(self.data[STAGE])
            with self.assertRaises(psycopg.errors.UniqueViolation):
                self.put(encode(json.loads(self.data[STAGE]) | {"issuer": "new-issuer"}))

        def test_expired_or_future_stage_hides_pair(self):
            for issued, expires in ((-400, -1), (300, 400)):
                self.prepare(stage=dict(issued_at=self.now + issued, expires_at=self.now + expires))
                self.seed()
                for kind in ROLES:
                    self.assertFalse(self.visible(kind))

        def test_unrelated_or_out_of_order_owner_is_hidden(self):
            for change in (dict(release=self.release | {"bundle_sha256": "f"*64}),
                           dict(issued_at=self.now - 90), dict(issuer="STAGE-channel")):
                self.prepare(owner=change)
                self.seed()
                self.assertTrue(self.visible(STAGE))
                self.assertFalse(self.visible(OWNER))

    unittest.main(argv=[os.path.basename(__file__)], verbosity=2)
