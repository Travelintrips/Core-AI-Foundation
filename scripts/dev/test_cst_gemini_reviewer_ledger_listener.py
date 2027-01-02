import socket
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path
from cst_gemini_reviewer_ledger_listener import accept_once
from cst_gemini_reviewer_custody_readback import LedgerReadback
from cst_gemini_reviewer_custody_admission import GrantDenied

class ListenerTest(unittest.TestCase):
    def test_accept_and_close(self):
        reader = object.__new__(LedgerReadback)
        with tempfile.TemporaryDirectory() as d:
            path = str(Path(d) / "ledger.sock")
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener, socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
                listener.bind(path)
                listener.listen(1)
                listener.settimeout(1)
                client.settimeout(1)
                client.connect(path)
                with patch("cst_gemini_reviewer_ledger_listener.serve_ledger_once") as serve:
                    accept_once(listener, reader)
                    serve.assert_called_once()
                    self.assertIs(serve.call_args.args[1], reader)
                    self.assertEqual(serve.call_args.args[0].fileno(), -1)
                self.assertEqual(client.recv(1), b"")

    def test_reject_nonlistener(self):
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            with self.assertRaises(GrantDenied):
                accept_once(s, object.__new__(LedgerReadback))

    def test_reject_tcp(self):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            with self.assertRaises(GrantDenied):
                accept_once(s, object.__new__(LedgerReadback))

    def test_reject_wrong_reader(self):
        with tempfile.TemporaryDirectory() as d:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
                s.bind(str(Path(d) / "ledger.sock"))
                s.listen(1)
                with self.assertRaises(GrantDenied):
                    accept_once(s, object())
