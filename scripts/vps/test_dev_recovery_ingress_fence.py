import copy
import json
import os
import socket
import subprocess
import unittest
from unittest.mock import patch

from dev_recovery_ingress_fence import (
    FenceDenied, IngressFence, IngressFenceGroup, Runtime, ruleset, verify_rules, TABLE, CHAIN,
    TARGETS, NAME, inspect_target, front_scope_plan,
)

ATTEMPT = "a" * 32
RUNTIME = Runtime("b" * 64, "sha256:" + "c" * 64, 123, 8080, (1, 2))
RULES = {"nftables": [
    {"metainfo": {"json_schema_version": 1}},
    {"table": {"family": "inet", "name": TABLE, "handle": 1}},
    {"chain": {"family": "inet", "table": TABLE, "name": CHAIN, "handle": 2,
               "type": "filter", "hook": "input", "prio": -300, "policy": "accept"}},
    {"rule": {"family": "inet", "table": TABLE, "chain": CHAIN, "handle": 3,
              "comment": "cst-dev-fence:" + ATTEMPT,
              "expr": [{"match": {"op": "==", "left": {"payload":
                                    {"protocol": "tcp", "field": "dport"}}, "right": 8080}},
                       {"reject": {"type": "tcp reset"}}]}},
]}


class FenceTests(unittest.TestCase):
    def test_atomic_create_and_scoped_port(self):
        rule = ruleset(8080, ATTEMPT)
        self.assertIn("create table inet " + TABLE, rule)
        self.assertIn("tcp dport 8080 reject with tcp reset", rule)
        self.assertNotIn("flush", rule)
        self.assertNotIn("iifname", rule)  # cover in-container loopback too

    def test_invalid_port_or_injection(self):
        for port, attempt in [(22, ATTEMPT), (8080, ATTEMPT + "\n"), (8080, "x" * 32)]:
            with self.subTest(port=port, attempt=attempt):
                with self.assertRaises(FenceDenied):
                    ruleset(port, attempt)

    def test_exact_readback(self):
        self.assertEqual(len(verify_rules(json.dumps(RULES), 8080, ATTEMPT)), 64)

    def test_deny_wrong_attempt_port_and_rule(self):
        for path, value in [
            ((3, "rule", "comment"), "wrong"),
            ((2, "chain", "prio"), 0),
            ((2, "chain", "policy"), "drop"),
            ((3, "rule", "expr"), [{"accept": None}]),
            ((1, "table", "name"), "different"),
        ]:
            bad = copy.deepcopy(RULES)
            bad["nftables"][path[0]][path[1]][path[2]] = value
            with self.subTest(path=path), self.assertRaises(FenceDenied):
                verify_rules(json.dumps(bad), 8080, ATTEMPT)
        for port, attempt in [(3000, ATTEMPT), (8080, "b" * 32)]:
            with self.assertRaises(FenceDenied):
                verify_rules(json.dumps(RULES), port, attempt)

    def test_deny_extra_chain_or_rule(self):
        bad = copy.deepcopy(RULES)
        bad["nftables"].append(bad["nftables"][3])
        with self.assertRaises(FenceDenied):
            verify_rules(json.dumps(bad), 8080, ATTEMPT)

    def test_no_global_fence_claim(self):
        fence = object.__new__(IngressFence)
        fence.runtime = RUNTIME
        fence.attempt = ATTEMPT
        with patch.object(fence, "_verify_target"), patch.object(fence, "_nft", return_value=json.dumps(RULES)):
            evidence = fence.readback()
        self.assertTrue(evidence["transport_fenced"])
        self.assertNotIn("blocks_new_work", evidence)
        self.assertNotIn("exclusive", evidence)

    def test_abort_rejects_changed_receipt(self):
        fence = object.__new__(IngressFence)
        with patch.object(fence, "readback", return_value={"actual": True}), patch.object(fence, "_nft") as nft:
            with self.assertRaises(FenceDenied):
                fence.abort_before_cutover({"actual": False})
            nft.assert_not_called()

    def test_failed_acquire_never_deletes(self):
        fence = object.__new__(IngressFence)
        fence.runtime = RUNTIME
        fence.attempt = ATTEMPT
        fence.name = NAME
        with (patch.object(fence, "_verify_target"), patch.object(fence, "_nft") as nft,
              patch.object(fence, "readback", side_effect=FenceDenied("readback"))):
            with self.assertRaises(FenceDenied):
                fence.acquire()
            self.assertEqual(nft.call_count, 1)
            self.assertEqual(nft.call_args.args, ("-f", "-"))



    @unittest.skipUnless(os.environ.get("CST_TEST_ISOLATED_NETNS") == "1",
                         "requires explicitly isolated Linux network namespace")
    def test_real_kernel_ipv4_ipv6(self):
        # Never mutate host namespace; this test must run beneath unshare --net.
        current, original = os.stat("/proc/self/ns/net"), os.stat("/proc/1/ns/net")
        self.assertNotEqual((current.st_dev, current.st_ino),
                            (original.st_dev, original.st_ino))
        def command(*args, data=None, check=True):
            return subprocess.run(args, input=data, text=True, check=check,
                                  capture_output=True)
        command("ip", "link", "set", "lo", "up")
        listeners = []
        cases = [(socket.AF_INET, "127.0.0.1"), (socket.AF_INET6, "::1")]
        def connects(af, host, port):
            with socket.socket(af, socket.SOCK_STREAM) as sock:
                sock.settimeout(1)
                return sock.connect_ex((host, port)) == 0
        try:
            for af, host in cases:
                for port in (8080, 8081):
                    listener = socket.socket(af, socket.SOCK_STREAM)
                    listeners.append(listener)
                    if af == socket.AF_INET6:
                        listener.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
                    listener.bind((host, port))
                    listener.listen(8)
                    self.assertTrue(connects(af, host, port))
            command("nft", "-f", "-", data=ruleset(8080, ATTEMPT))
            self.assertEqual(len(verify_rules(command("nft", "-j", "list", "table",
                                                      "inet", TABLE).stdout, 8080, ATTEMPT)), 64)
            for af, host in cases:
                self.assertFalse(connects(af, host, 8080))
                self.assertTrue(connects(af, host, 8081))
            self.assertNotEqual(command("nft", "-f", "-", data=ruleset(8080, ATTEMPT),
                                        check=False).returncode, 0)
            command("nft", "delete", "table", "inet", TABLE)
            for af, host in cases:
                self.assertTrue(connects(af, host, 8080))
        finally:
            # Exception does not modify host namespace. unshare destroys the isolated
            # namespace when its process exits, including any leftover test rule.
            for listener in listeners:
                listener.close()


class GroupFenceTests(unittest.TestCase):
    def test_explicit_deferred_scope_is_not_a_receipt(self):
        plan = front_scope_plan()
        self.assertEqual(set(plan["whole_port_candidates"]),
                         {"core-ai-dev", "core-ai-dev-pr2080-canary"})
        self.assertEqual(set(plan["deferred_mixed_purpose"]),
                         {"ai-engine-dev-oauth-web", "cst-dev-mcp-gateway-oauth-aligned"})
        self.assertNotIn("transport_fenced", plan)

    def fake(self, _fd, _attempt, name):
        from unittest.mock import Mock
        index = [n for n, _ in TARGETS].index(name) + 1
        f = Mock()
        f.runtime = Runtime(str(index) * 64, "sha256:" + "c" * 64,
                            index + 100, 8080, (1, index))
        f.acquire.return_value = {"transport_fenced": True, "runtime_id": f.runtime.id}
        f.readback.return_value = f.acquire.return_value
        return f

    def test_unlisted_name_denied_before_docker(self):
        with patch("dev_recovery_ingress_fence.run") as run:
            with self.assertRaisesRegex(FenceDenied, "NOT_ALLOWLISTED"):
                inspect_target("ai-core-prod-api")
            run.assert_not_called()

    def test_mixed_purpose_whole_port_acquire_denied(self):
        f = object.__new__(IngressFence)
        f.name = "ai-engine-dev-oauth-web"
        with patch.object(f, "_nft") as nft:
            with self.assertRaisesRegex(FenceDenied, "MIXED_PURPOSE"):
                f.acquire()
            nft.assert_not_called()

    def test_mixed_purpose_group_denied_before_any_rule(self):
        opened = []
        def factory(*args):
            f = self.fake(*args)
            opened.append(f)
            return f
        with patch("dev_recovery_ingress_fence.IngressFence", side_effect=factory):
            with self.assertRaisesRegex(FenceDenied, "MIXED_PURPOSE"):
                IngressFenceGroup(1, ATTEMPT)
        self.assertEqual(len(opened), len(TARGETS))
        for f in opened:
            f.acquire.assert_not_called()
            f.close_handle.assert_called_once()

    def test_missing_front_closes_preflight_handles(self):
        opened = []
        def factory(*args):
            if len(opened) == 2:
                raise FenceDenied("FENCE_BACKGROUND_PROFILE_UNVERIFIED")
            f = self.fake(*args)
            opened.append(f)
            return f
        with patch("dev_recovery_ingress_fence.IngressFence", side_effect=factory):
            with self.assertRaisesRegex(FenceDenied, "BACKGROUND_PROFILE"):
                IngressFenceGroup(1, ATTEMPT)
        for f in opened:
            f.acquire.assert_not_called()
            f.close_handle.assert_called_once()

    def test_entire_group_readback_when_all_fronts_safe_in_fixture(self):
        # Explicit fixture-only future coverage, never production enablement.
        with patch("dev_recovery_ingress_fence.IngressFence", side_effect=self.fake), \
                patch("dev_recovery_ingress_fence.WHOLE_PORT_SCOPE", {n for n, _ in TARGETS}):
            group = IngressFenceGroup(1, ATTEMPT)
            try:
                result = group.acquire()
                self.assertEqual(set(result["front_receipts"]), {n for n, _ in TARGETS})
                self.assertNotIn("blocks_new_work", result)
                self.assertNotIn("exclusive", result)
                self.assertEqual(group.readback(), result)
            finally:
                group.close_handles()

    def test_partial_acquire_never_removes_or_certifies(self):
        with patch("dev_recovery_ingress_fence.IngressFence", side_effect=self.fake), \
                patch("dev_recovery_ingress_fence.WHOLE_PORT_SCOPE", {n for n, _ in TARGETS}):
            group = IngressFenceGroup(1, ATTEMPT)
            try:
                group.fences[TARGETS[1][0]].acquire.side_effect = FenceDenied("unknown")
                with self.assertRaisesRegex(FenceDenied, "unknown"):
                    group.acquire()
                with self.assertRaisesRegex(FenceDenied, "PARTIAL"):
                    group.readback()
                for f in group.fences.values():
                    f.abort_before_cutover.assert_not_called()
            finally:
                group.close_handles()


if __name__ == "__main__":
    unittest.main()
