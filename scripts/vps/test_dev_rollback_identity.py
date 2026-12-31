import unittest
from dev_rollback_identity import restore_original


class RollbackIdentityTests(unittest.TestCase):
    def setUp(self):
        self.original = "a" * 64
        self.candidate = "b" * 64
        self.image = "sha256:" + "c" * 64
        self.old_image = "sha256:" + "0" * 64
        self.attempt = "d" * 32
        self.sha = "e" * 40
        self.live = "dev-fixture"
        self.backup = "dev-fixture-backup"
        self.containers = {
            self.original: self.item(self.original, self.backup, False, self.old_image, None),
            self.candidate: self.item(self.candidate, self.live, True, self.image, self.attempt),
        }
        self.actions = []

    def item(self, cid, name, running, image, attempt):
        return {"Id": cid, "Name": "/" + name, "Image": image,
                "Config": {"Labels": {"cst.dev.release-attempt": attempt, "cst.dev.commit": self.sha}},
                "State": {"Running": running}}

    def inspect(self, cid):
        return self.containers[cid]

    def occupants(self, name):
        return [cid for cid, c in self.containers.items() if c["Name"] == "/" + name]

    def command(self, *args):
        self.actions.append(args)
        if args[1] == "rm":
            self.containers.pop(args[-1])
        elif args[1] == "rename":
            self.containers[args[2]]["Name"] = "/" + args[3]
        elif args[1] == "start":
            self.containers[args[2]]["State"]["Running"] = True

    def run_gate(self):
        restore_original(inspect=self.inspect, command=self.command,
                         list_occupants=self.occupants, original_id=self.original,
                         original_image_id=self.old_image,
                         live_name=self.live, rollback_name=self.backup,
                         candidate_image_id=self.image, candidate_sha=self.sha, attempt_id=self.attempt)

    def test_failed_rename_preserves_original(self):
        self.containers.pop(self.candidate)
        self.containers[self.original] = self.item(self.original, self.live, True, self.old_image, None)
        self.run_gate()
        self.assertEqual(self.actions, [])

    def test_lost_rename_ack_restores_original(self):
        self.containers.pop(self.candidate)
        self.containers[self.original]["State"]["Running"] = True
        self.run_gate()
        self.assertEqual(self.actions, [("docker", "rename", self.original, self.live)])

    def test_candidate_removed_by_id_and_original_restored(self):
        self.run_gate()
        self.assertEqual(self.actions, [("docker", "rm", "-f", self.candidate),
                                       ("docker", "rename", self.original, self.live),
                                       ("docker", "start", self.original)])

    def test_same_image_unrelated_attempt_denied(self):
        self.containers[self.candidate]["Config"]["Labels"]["cst.dev.release-attempt"] = "e" * 32
        with self.assertRaisesRegex(RuntimeError, "ROLLBACK_CANDIDATE_IDENTITY_UNVERIFIED"):
            self.run_gate()
        self.assertEqual(self.actions, [])

    def test_wrong_image_denied(self):
        self.containers[self.candidate]["Image"] = "sha256:" + "f" * 64
        with self.assertRaisesRegex(RuntimeError, "ROLLBACK_CANDIDATE_IDENTITY_UNVERIFIED"):
            self.run_gate()
        self.assertEqual(self.actions, [])

    def test_unknown_original_location_denied(self):
        self.containers[self.original]["Name"] = "/unexpected"
        with self.assertRaisesRegex(RuntimeError, "ROLLBACK_ORIGINAL_LOCATION_UNVERIFIED"):
            self.run_gate()
        self.assertEqual(self.actions, [])
    def test_original_image_mismatch_denied_before_mutation(self):
        self.containers[self.original]["Image"] = "sha256:" + "9" * 64
        with self.assertRaisesRegex(RuntimeError, "ROLLBACK_ORIGINAL_ID_MISMATCH"):
            self.run_gate()
        self.assertEqual(self.actions, [])
    def test_wrong_commit_label_denied(self):
        self.containers[self.candidate]["Config"]["Labels"]["cst.dev.commit"] = "1" * 40
        with self.assertRaisesRegex(RuntimeError, "ROLLBACK_CANDIDATE_IDENTITY_UNVERIFIED"):
            self.run_gate()
        self.assertEqual(self.actions, [])
