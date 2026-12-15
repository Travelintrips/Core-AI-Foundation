"""Exercise both ends of #2013 with disposable Unix streams and synthetic pins."""
import socket
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import Mock, patch

import issue1947_release_provider as provider
from issue1947_dev_release_authorization import ReleaseGrantDenied
from issue1947_postmerge_evidence import MergeContext
from issue1947_release_readback import verify_via_local_channels
from test_issue1947_release_receipts import OWNER, STAGE, ReceiptFixture, digest, encode


class FakeReader:
    """Only the cursor operations used here. SQL semantics are tested in PG17."""

    def __init__(self, raw):
        self.autocommit = True
        self.info = SimpleNamespace(transaction_status=0)
        self.rows = [(raw, True, True)]
        self.queries = []

    @contextmanager
    def cursor(self):
        yield self

    def execute(self, sql, params):
        self.queries.append((sql, params))

    def fetchmany(self, limit):
        return self.rows[:limit]


class ProviderFixture(ReceiptFixture):
    def setUp(self):
        super().setUp()
        self.bind_packet()

    def bind_packet(self, **changes):
        self.client = self.packet(**changes)
        del self.client["read_current"]
        self.host = {name: self.client[name] for name in
                     ("grant_bytes", "grant_signature", "review_signature", "trust")}
        self.host["context"] = MergeContext(
            **self.release, owner_intent_receipt_sha256=digest(self.data[OWNER]),
            stage2_receipt_sha256=digest(self.data[STAGE]))
        self.attest = {kind: self.fixture_custodian(kind) for kind in (STAGE, OWNER)}
        self.readers = {kind: FakeReader(raw) for kind, raw in self.data.items()}

    def fixture_custodian(self, kind):
        sha = digest(self.data[kind])
        return lambda nonce: self.read(kind, sha, nonce).signature

    def exchange(self, readers):
        with ThreadPoolExecutor(max_workers=2) as pool:
            stage, stage_peer = socket.socketpair()
            owner, owner_peer = socket.socketpair()
            jobs = [pool.submit(provider.serve_readback_once, peer, purpose=kind,
                                connection=readers[kind], attest_current=self.attest[kind],
                                **self.host)
                    for kind, peer in ((STAGE, stage_peer), (OWNER, owner_peer))]
            try:
                result = verify_via_local_channels(stage2_socket=stage, owner_socket=owner,
                                                   **self.client)
            finally:
                for job in jobs:
                    job.result()
            return result


class ProviderTests(ProviderFixture, unittest.TestCase):
    def request(self, **changes):
        return encode(dict(operation="CST_DEV_ISSUE1947_READ_CURRENT_V1", purpose=STAGE,
                           receipt_sha256=digest(self.data[STAGE]), nonce="a"*64) | changes)

    def refuse(self, raw, **changes):
        client, peer = socket.socketpair()
        with client, peer:
            client.settimeout(1)
            client.sendall(raw)
            client.shutdown(socket.SHUT_WR)
            args = dict(self.host, purpose=STAGE, connection=self.readers[STAGE],
                        attest_current=self.attest[STAGE])
            with self.assertRaisesRegex(ReleaseGrantDenied, "^ISSUE1947_PROVIDER_DENIED$"):
                provider.serve_readback_once(peer, **(args | changes))
            self.assertEqual(peer.fileno(), -1)
            try:
                data = client.recv(1)
            except ConnectionResetError:
                data = b""  # Invalid host pins can close before request parsing.
            self.assertEqual(data, b"")

    def test_full_client_provider_comparison_without_authority(self):
        result = self.exchange(self.readers)
        self.assertEqual([c[0] for c in self.calls], [STAGE, OWNER])
        self.assertNotEqual(self.calls[0][2], self.calls[1][2])
        self.assertIs(result["owner_readback_matches"], True)
        self.assertIs(result["stage2_readback_matches"], True)
        for key in ("release_authorized", "receipt_consumed", "worker_authorized",
                    "prod_authorized", "deployment_authorized"):
            self.assertIs(result[key], False)
        for kind, table in ((STAGE, "stage2_receipts"), (OWNER, "owner_receipts")):
            queries = self.readers[kind].queries
            self.assertEqual(len(queries), 2)
            for sql, params in queries:
                self.assertTrue(sql.lstrip().startswith("SELECT "))
                self.assertIn("FROM cst_dev_release_1947." + table, sql)
                self.assertEqual(params, (digest(self.data[kind]),))

    def test_malformed_requests_never_reach_database_or_custodian(self):
        valid = self.request()
        for raw in (b"", b"{", b"[]", b"x"*513, valid + b" ", valid + valid,
                    b'{"nonce":"' + b"a"*64 + b'",' + valid[1:],
                    self.request(purpose=OWNER), self.request(operation="CONSUME"),
                    self.request(receipt_sha256=digest(self.data[OWNER])),
                    self.request(nonce="A"*64), self.request(nonce=True),
                    self.request(nonce="a"*63), self.request(extra="unexpected")):
            self.refuse(raw)
        self.assertEqual(self.readers[STAGE].queries, [])
        self.assertEqual(self.calls, [])

    def test_independent_provider_binding_checked_before_any_lookup(self):
        self.refuse(self.request(), purpose="DESIGN_ONLY")
        self.refuse(self.request(), grant_signature="invalid")
        self.refuse(self.request(), review_signature="invalid")
        self.refuse(self.request(), trust=None)
        self.assertEqual(self.readers[STAGE].queries, [])
        self.assertEqual(self.calls, [])

    def test_no_attestation_for_missing_duplicate_noncurrent_or_altered_payload(self):
        row = (self.data[STAGE], True, True)
        for rows in ([], [row, row], [(row[0], False, True)], [(row[0], True, False)],
                     [(None, True, True)], [(row[0], 1, True)], [(b"altered", True, True)]):
            self.readers[STAGE].rows = rows
            self.refuse(self.request())
        self.assertEqual(self.calls, [])

    def test_bad_receipt_semantics_denied_even_when_outer_signatures_match(self):
        for bad in (dict(decision="APPROVED_DESIGN_ONLY"), dict(environment="production"),
                    dict(reviewer_report_sha256="f"*64), dict(expires_at=1099),
                    dict(release=self.release | dict(bundle_sha256="e"*64))):
            self.bind_packet(stage=bad)
            self.refuse(self.request())
        self.assertEqual(self.calls, [])

    def test_wrong_owner_link_not_attested(self):
        self.bind_packet(owner=dict(stage2_receipt_sha256="e"*64))
        with self.assertRaises(ReleaseGrantDenied):
            self.exchange(self.readers)
        self.assertEqual([c[0] for c in self.calls], [STAGE])

    def test_stale_transaction_or_unavailable_reader(self):
        reader = self.readers[STAGE]
        reader.autocommit = False
        self.refuse(self.request())
        reader.autocommit = True
        reader.info.transaction_status = 2
        self.refuse(self.request())
        reader.info.transaction_status = 0
        reader.execute = Mock(side_effect=RuntimeError("private database error"))
        self.refuse(self.request())
        self.assertEqual(self.calls, [])

    def test_wrong_signature_and_custodian_error_return_no_bytes(self):
        for fn in (None, lambda nonce: bytes(64), self.attest[OWNER],
                   Mock(side_effect=RuntimeError("private signer error"))):
            self.refuse(self.request(), attest_current=fn)

    def test_spent_during_attestation_is_not_forwarded(self):
        def spent(nonce):
            self.readers[STAGE].rows = [(self.data[STAGE], False, True)]
            return self.attest[STAGE](nonce)

        self.refuse(self.request(), attest_current=spent)
        self.assertEqual(len(self.readers[STAGE].queries), 2)

    def test_expiry_during_custody(self):
        def expire(nonce):
            self.clock.return_value = 1300
            return self.attest[STAGE](nonce)

        self.refuse(self.request(), attest_current=expire)
        self.assertEqual(len(self.calls), 1)

    def test_stalled_ledger_cannot_extend_deadline(self):
        with patch.object(provider, "time") as clock:
            clock.monotonic.return_value = 10
            clock.time.return_value = 1100
            reader = self.readers[STAGE]

            def delayed(limit):
                clock.monotonic.return_value = 16
                return reader.rows[:limit]

            reader.fetchmany = delayed
            self.refuse(self.request())
        self.assertEqual(self.calls, [])
