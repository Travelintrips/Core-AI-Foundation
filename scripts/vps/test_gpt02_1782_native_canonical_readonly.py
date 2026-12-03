"""Offline source tests: synthetic DB cursor only, no real credentials or network."""
import hashlib
import unittest
from dataclasses import fields
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import quote

import gpt02_1782_native_canonical_readonly as m
from test_gpt02_1782_evidence_to_journal import create_inputs, native_row_from_args
from test_gpt02_1782_reservation_preflight import NOW


def example_row():
    inputs = create_inputs()
    record = native_row_from_args(inputs)
    return tuple(record[key] for key in m.COLUMNS) + (NOW,)


class Cursor:
    def __init__(self, guard=None, row=None):
        self.guard = guard or (True, 5000, False, False, False, False, False, True, 170002)
        self.row = example_row() if row is None else row
        self.commands = []
        self.result_count = 0

    def execute(self, sql, args=None):
        self.commands.append((sql, args))

    def fetchone(self):
        self.result_count += 1
        return self.guard if self.result_count == 1 else self.row

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class Connection:
    def __init__(self, cursor):
        self.c = cursor
        self.rollbacks = 0

    def cursor(self):
        return self.c

    def rollback(self):
        self.rollbacks += 1

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class NativeIntentsSourceTests(unittest.TestCase):
    def test_genuine_shape_from_existing_native_intent_has_no_authority(self):
        c = Cursor()
        x = m._read_transaction(c, example_row()[0], NOW)
        self.assertTrue(x.dev_pooler_tls_verified)
        self.assertTrue(x.db_transaction_read_only)
        self.assertTrue(x.db_role_non_elevated)
        self.assertEqual(set(x.native_row), m.NATIVE_FIELDS)
        for flag in ("signed_worker_verified", "signed_issuer_verified",
                     "owner_session_verified", "reserve_permitted",
                     "reader_e2e_verified", "job_checkpoint_changed"):
            self.assertFalse(getattr(x, flag))
        self.assertNotIn("native_row=", repr(x))
        self.assertEqual([k for k in m.COLUMNS if k not in x.native_row], [])

    def test_fixed_readonly_statements_timeout_and_parameterized_select(self):
        c = Cursor()
        intent_id = example_row()[0]
        m._read_transaction(c, intent_id, NOW)
        self.assertEqual(c.commands[0], ("BEGIN READ ONLY", None))
        self.assertEqual(c.commands[1], ("SET LOCAL statement_timeout='5000ms'", None))
        self.assertEqual(c.commands[2], ("SET LOCAL lock_timeout='2000ms'", None))
        self.assertEqual(c.commands[3][0], m.ROLE_GUARD)
        self.assertEqual(c.commands[4][0], m.QUERY)
        self.assertEqual(c.commands[4][1], (intent_id, m.EXPECTED_PROJECT))
        self.assertFalse(any("ALTER ROLE" in q or "UPDATE " in q or "INSERT " in q or
                             "DELETE " in q or "CREATE " in q or "DROP " in q
                             for q, _ in c.commands))

    def test_broad_or_unverified_database_role_is_rejected_before_select(self):
        candidates = [
            (False, 5000, False, False, False, False, False, True, 170002),
            (True, 120000, False, False, False, False, False, True, 170002),
            (True, 5000, True, False, False, False, False, True, 170002),
            (True, 5000, False, True, False, False, False, True, 170002),
            (True, 5000, False, False, True, False, False, True, 170002),
            (True, 5000, False, False, False, True, False, True, 170002),
            (True, 5000, False, False, False, False, True, True, 170002),
            (True, 5000, False, False, False, False, False, False, 170002),
            (True, 5000, False, False, False, False, False, True, 160002),
            (True, 5000, False, False, False, False, False, True, True),
        ]
        for guard in candidates:
            with self.subTest(guard=guard):
                c = Cursor(guard=guard)
                with self.assertRaisesRegex(m.CanonicalReadBlocked, "DB_READONLY_ROLE_GUARD_FAILED"):
                    m._read_transaction(c, example_row()[0], NOW)
                self.assertEqual(len(c.commands), 4)

    def test_expired_future_other_project_or_mismatched_identity_fails(self):
        variations = [
            lambda z: z.__setitem__(m.COLUMNS.index("expires_at"), NOW),
            lambda z: z.__setitem__(m.COLUMNS.index("verified_at"), NOW+1),
            lambda z: z.__setitem__(m.COLUMNS.index("project_id"), "wrong"),
            lambda z: z.__setitem__(m.COLUMNS.index("state"), "CLAIMED"),
            lambda z: z.__setitem__(m.COLUMNS.index("version"), True),
            lambda z: z.__setitem__(m.COLUMNS.index("owner_id"), True),
            lambda z: z.__setitem__(m.COLUMNS.index("envelope"), {"wrong":True}),
            lambda z: z.__setitem__(m.COLUMNS.index("credential_binding"), "not-sha"),
            lambda z: z.__setitem__(m.COLUMNS.index("claim_id"), "not-uuid"),
            lambda z: z.__setitem__(m.COLUMNS.index("nonce"), None),
            lambda z: z.__setitem__(m.COLUMNS.index("envelope"), {"receipt":None,"signature":"A"*86}),
            lambda z: z.__setitem__(-1, NOW+4000),
        ]
        for patch_row in variations:
            with self.subTest(patch=patch_row):
                row = list(example_row())
                patch_row(row)
                c = Cursor(row=tuple(row))
                with self.assertRaises(m.CanonicalReadBlocked):
                    m._read_transaction(c, example_row()[0], NOW)

    def test_no_existing_row_denies(self):
        class AbsentCursor(Cursor):
            def fetchone(self):
                self.result_count += 1
                return self.guard if self.result_count == 1 else None
        with self.assertRaisesRegex(m.CanonicalReadBlocked, "CANONICAL_INTENT_NOT_FOUND_OR_VERIFIED"):
            m._read_transaction(AbsentCursor(), example_row()[0], NOW)

    def test_exact_pooler_tls_settings_cannot_be_redirected(self):
        user = "fixture-worker." + m.EXPECTED_PROJECT
        password = "not-a-real-password"
        fake_ca = b"TEST_ROOT_CA\n"
        url = ("postgresql://" + quote(user) + ":" + quote(password) + "@" +
               m.POOL_HOST + ":6543/postgres")
        values = {"SUPABASE_DATABASE_URL_DEV":url}
        with patch.object(m,"EXPECTED_USER_SHA",hashlib.sha256(user.encode()).hexdigest()), \
             patch.object(m,"EXPECTED_CA_SHA",hashlib.sha256(fake_ca).hexdigest()), \
             patch.object(m.context,"read_root_file",return_value=SimpleNamespace(data=fake_ca)):
            cfg=m._pg_config(values)
            self.assertEqual(cfg["sslmode"], "verify-full")
            self.assertEqual(cfg["sslrootcert"], str(m.CA_PATH))
            self.assertEqual(cfg["host"], m.POOL_HOST)
            self.assertEqual(cfg["port"], 6543)
            self.assertTrue(cfg["autocommit"])
            for altered in (url.replace(m.POOL_HOST,"evil.invalid"),
                            url.replace(":6543/",":5432/"),
                            url+"?sslmode=disable",
                            url.replace("/postgres","/production")):
                with self.assertRaises(m.CanonicalReadBlocked):
                    m._pg_config({"SUPABASE_DATABASE_URL_DEV":altered})
        self.assertNotIn(password, repr(m.NativeCanonicalObservation(example_row()[0], NOW, NOW, {})))

    def test_existing_env_settings_must_be_strict(self):
        raw=(b"APP_ENV=development\nNODE_ENV=development\n"+
             ("SUPABASE_URL_DEV="+m.EXPECTED_URL+"\n").encode()+
             b"SUPABASE_DATABASE_URL_DEV=postgresql://user:password@server:6543/postgres\n")
        with patch.object(m.context,"read_root_file",return_value=SimpleNamespace(data=raw)):
            self.assertEqual(m._parse_env()["APP_ENV"],"development")
        with patch.object(m.context,"read_root_file",return_value=SimpleNamespace(data=raw+b"NODE_ENV=production\n")):
            with self.assertRaisesRegex(m.CanonicalReadBlocked,"DEV_ENV_DUPLICATE"):
                m._parse_env()
        with patch.object(m.context,"read_root_file",return_value=SimpleNamespace(data=raw.replace(
                b"APP_ENV=development",b"APP_ENV=production"))):
            with self.assertRaisesRegex(m.CanonicalReadBlocked,"DEV_PROJECT_MISMATCH"):
                m._parse_env()

    def test_root_only_and_one_rollback_on_success(self):
        uuid=example_row()[0]
        con=Connection(Cursor())
        with patch.object(m.os,"geteuid",return_value=0), \
             patch.object(m.os,"getegid",return_value=0), \
             patch.object(m,"_parse_env",return_value={}), \
             patch.object(m,"_pg_config",return_value={"password":"test-only"}), \
             patch("psycopg.connect",return_value=con) as connect, \
             patch.object(m.time,"time",return_value=NOW/1000):
            out=m.read_current_verified_native_intent(uuid)
        self.assertEqual(out.intent_id,uuid)
        self.assertEqual(con.rollbacks,1)
        self.assertEqual(connect.call_count,1)
        with patch.object(m.os,"geteuid",return_value=1000):
            with self.assertRaisesRegex(m.CanonicalReadBlocked,"ROOT_AND_CANONICAL_IDENTITY_REQUIRED"):
                m.read_current_verified_native_intent(uuid)

    def test_error_does_not_expose_original_driver_exception(self):
        with patch.object(m.os,"geteuid",return_value=0), \
             patch.object(m.os,"getegid",return_value=0), \
             patch.object(m,"_parse_env",return_value={}), \
             patch.object(m,"_pg_config",return_value={"password":"PRIVATE-NEVER-PRINT"}), \
             patch("psycopg.connect",side_effect=ValueError("PRIVATE-NEVER-PRINT")):
            with self.assertRaises(m.CanonicalReadBlocked) as out:
                m.read_current_verified_native_intent(example_row()[0])
        self.assertEqual(out.exception.code,"AUTHENTICATED_DEV_SOURCE_UNAVAILABLE")
        self.assertNotIn("PRIVATE-NEVER-PRINT",str(out.exception))


if __name__ == "__main__":
    unittest.main()
