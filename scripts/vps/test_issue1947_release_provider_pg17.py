"""Standalone CI test against an empty, disposable PostgreSQL 17 Unix socket.

Discovery must never import the driver, connect, or run these fixtures.
"""
import os
from pathlib import Path
import re
import sys
import tempfile
import unittest


def fixture_directory():
    if (os.getenv("GITHUB_ACTIONS") != "true" or len(sys.argv) != 2
            or not os.getenv("RUNNER_TEMP") or any(k.startswith("PG") for k in os.environ)):
        raise SystemExit("Expected isolated CI PostgreSQL fixture")
    root = Path(os.environ["RUNNER_TEMP"])
    directory = Path(sys.argv[1])
    endpoint = directory / ".s.PGSQL.5432"
    if (not root.is_absolute() or directory.parent != root or not directory.is_absolute()
            or not re.fullmatch(r"issue1947-pg\.[A-Za-z0-9]{6,32}", directory.name)
            or directory.resolve(strict=True) != directory or endpoint.is_symlink()
            or not endpoint.is_socket() or "," in str(directory)):
        raise SystemExit("Expected explicit runner-local fixture socket")
    return str(directory)


if __name__ == "__main__":
    directory = fixture_directory()
    import psycopg
    from issue1947_dev_release_authorization import ReleaseGrantDenied
    from test_issue1947_release_provider import ProviderFixture
    from test_issue1947_release_receipts import OWNER, STAGE, digest

    DATABASE = "cst_issue1947_fixture"
    READERS = {STAGE: "fixture_stage_reader", OWNER: "fixture_owner_reader"}
    LEDGER = "cst_dev_release_1947.fixture_rows"

    def connect(role):
        options = "-c default_transaction_read_only=on -c statement_timeout=1500"
        # libpq expects a private regular file. Never consult a user password file.
        with tempfile.NamedTemporaryFile(dir=os.environ["RUNNER_TEMP"]) as empty:
            return psycopg.connect(host=directory, port=5432, dbname=DATABASE, user=role,
                                   passfile=empty.name, connect_timeout=3, autocommit=True,
                                   options=options if role in READERS.values() else "")

    class PgTests(ProviderFixture, unittest.TestCase):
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
                                   AND nspname NOT IN ('information_schema', 'public')),
                       NOT EXISTS (SELECT FROM pg_class WHERE relnamespace = 'public'::regnamespace)
            """).fetchone()
            if identity != (DATABASE, "postgres", 17, True, True, True):
                raise RuntimeError("Expected empty PG17 fixture database on local socket")
            with cls.admin.transaction():
                cls.admin.execute("""
                    CREATE ROLE fixture_stage_reader LOGIN NOINHERIT;
                    CREATE ROLE fixture_owner_reader LOGIN NOINHERIT;
                    REVOKE ALL ON DATABASE cst_issue1947_fixture FROM PUBLIC;
                    GRANT CONNECT ON DATABASE cst_issue1947_fixture
                        TO fixture_stage_reader, fixture_owner_reader;
                    REVOKE ALL ON SCHEMA public FROM PUBLIC;
                    CREATE SCHEMA cst_dev_release_1947;
                    GRANT USAGE ON SCHEMA cst_dev_release_1947
                        TO fixture_stage_reader, fixture_owner_reader;
                    CREATE TABLE cst_dev_release_1947.fixture_rows (
                        channel text NOT NULL, receipt_sha256 text NOT NULL,
                        payload bytea NOT NULL, state text NOT NULL
                    );
                    CREATE VIEW cst_dev_release_1947.stage2_receipts AS
                        SELECT receipt_sha256, payload, state
                        FROM cst_dev_release_1947.fixture_rows WHERE channel = 'stage2';
                    CREATE VIEW cst_dev_release_1947.owner_receipts AS
                        SELECT receipt_sha256, payload, state
                        FROM cst_dev_release_1947.fixture_rows WHERE channel = 'owner';
                    GRANT SELECT ON cst_dev_release_1947.stage2_receipts TO fixture_stage_reader;
                    GRANT SELECT ON cst_dev_release_1947.owner_receipts TO fixture_owner_reader;
                """)

        def setUp(self):
            super().setUp()
            self.readers = {}
            for purpose, role in READERS.items():
                conn = connect(role)
                self.addCleanup(conn.close)
                self.readers[purpose] = conn
            self.seed()

        def seed(self):
            with self.admin.transaction():
                self.admin.execute(f"TRUNCATE {LEDGER}")
                for purpose, name in ((STAGE, "stage2"), (OWNER, "owner")):
                    raw = self.data[purpose]
                    self.admin.execute(f"INSERT INTO {LEDGER} VALUES (%s, %s, %s, 'CURRENT_UNSPENT')",
                                       (name, digest(raw), raw))

        def rows(self):
            return self.admin.execute(f"SELECT xmin::text, ctid::text, * FROM {LEDGER} ORDER BY ctid").fetchall()

        def compare(self, denied=False):
            before = self.rows()
            if denied:
                with self.assertRaises(ReleaseGrantDenied):
                    self.exchange(self.readers)
            else:
                result = self.exchange(self.readers)
                for field in ("owner_readback_matches", "stage2_readback_matches"):
                    self.assertIs(result[field], True)
                for field in ("receipt_consumed", "release_authorized", "worker_authorized",
                              "deployment_authorized", "prod_authorized"):
                    self.assertIs(result[field], False)
            self.assertEqual(self.rows(), before)
            for conn in self.readers.values():
                self.assertFalse(conn.closed)
                self.assertTrue(conn.autocommit)
                self.assertEqual(conn.info.transaction_status, psycopg.pq.TransactionStatus.IDLE)

        def test_current_pair_is_comparison_only(self):
            self.compare()

        def test_spent_during_stage_attestation_stops_before_owner(self):
            attest = self.attest[STAGE]

            def spend_fixture(nonce):
                signature = attest(nonce)
                # A separate writer commits between the provider's two SELECTs.
                changed = self.admin.execute(
                    f"UPDATE {LEDGER} SET state = 'SPENT' WHERE channel = 'stage2'")
                self.assertEqual(changed.rowcount, 1)
                return signature

            self.attest[STAGE] = spend_fixture
            with self.assertRaises(ReleaseGrantDenied):
                self.exchange(self.readers)
            self.assertEqual([call[0] for call in self.calls], [STAGE])
            self.assertEqual(self.admin.execute(
                f"SELECT channel, state FROM {LEDGER} ORDER BY channel").fetchall(),
                [("owner", "CURRENT_UNSPENT"), ("stage2", "SPENT")])

        def test_ambiguous_or_inactive_rows_and_wrong_payload(self):
            for purpose in READERS:
                sha = digest(self.data[purpose])
                for state in ("CURRENT_UNSPENT", "REVOKED"):
                    with self.subTest(purpose=purpose, duplicate=state):
                        self.seed()
                        self.admin.execute(f"""INSERT INTO {LEDGER}
                            SELECT channel, receipt_sha256, payload, %s FROM {LEDGER}
                            WHERE receipt_sha256 = %s""", (state, sha))
                        self.compare(denied=True)
                for state in ("SPENT", "REVOKED", "REJECTED"):
                    with self.subTest(purpose=purpose, state=state):
                        self.seed()
                        self.admin.execute(f"UPDATE {LEDGER} SET state = %s WHERE receipt_sha256 = %s",
                                           (state, sha))
                        self.compare(denied=True)
                with self.subTest(purpose=purpose, altered=True):
                    self.seed()
                    self.admin.execute(f"UPDATE {LEDGER} SET payload = %s WHERE receipt_sha256 = %s",
                                       (b"altered fixture", sha))
                    self.compare(denied=True)

        def test_readers_are_separate_and_have_no_write_privileges(self):
            stage = "cst_dev_release_1947.stage2_receipts"
            owner = "cst_dev_release_1947.owner_receipts"
            for purpose, own, other in ((STAGE, stage, owner), (OWNER, owner, stage)):
                conn = self.readers[purpose]
                self.assertEqual(conn.execute("SHOW transaction_read_only").fetchone(), ("on",))
                self.assertEqual(conn.execute(f"SELECT payload FROM {own}").fetchall(),
                                 [(self.data[purpose],)])
                for forbidden in (other, LEDGER):
                    with self.assertRaises(psycopg.errors.InsufficientPrivilege):
                        conn.execute(f"SELECT * FROM {forbidden}")
                self.assertEqual(conn.execute(
                    "SELECT has_table_privilege(current_user, %s, 'INSERT,UPDATE,DELETE')",
                    (own,)).fetchone(), (False,))
                # Even turning off the session default cannot confer DML rights.
                conn.execute("SET default_transaction_read_only = off")
                with self.assertRaises(psycopg.errors.InsufficientPrivilege):
                    conn.execute(f"UPDATE {own} SET state = state WHERE false")

        def test_read_write_session_denied_even_with_select_only_grants(self):
            for purpose, conn in self.readers.items():
                with self.subTest(purpose=purpose):
                    conn.execute("SET default_transaction_read_only = off")
                    self.compare(denied=True)
                    conn.execute("SET default_transaction_read_only = on")

    unittest.main(argv=[sys.argv[0]], verbosity=2)
