"""CST-DEV only: original GPT02 mount-gate APIs must remain AST-identical.

Pins were computed from the actual pre-canonical installed root-owned source
SHA256 2fadd277... on the authorized CST-DEV VPS. A pass is source compatibility,
never a mount, credential, runtime installation or reader authorization.
"""
from __future__ import annotations

import ast
from hashlib import sha256
from pathlib import Path
import unittest

SOURCE = Path(__file__).with_name("gpt02_superadmin_reader_mount_gate.py")
OLD_INSTALLED_SHA256 = "2fadd277611b476743693dabbc85f4f48fc6d53da9825604e660337323fa4d31"
PINNED_LEGACY_DEFS = {
    "ReaderMountDenied": "aa4472ddcab6722c3e879ae661829e97b0609c8a1e27ca2fb4c646c9f72d2e25",
    "_public_key": "f9e425625f7d3d07f01a97e18a752688563b917c0203a6380b8cbc097a1b99aa",
    "_regular_root_file": "50c7d013a7b8cfadbf145a5469df8ea0ccacce01e99ec19b1aa1431d4d16358d",
    "_root_parents": "bc7dbbb207ce6eba28a180316da6aeb51c7cc07073aa619fc362515d49b3a891",
    "get_custody_mounts": "e9c1e6c031ec1be40a963fb3147a4a05e8cfb6b61d5de05be8ec8b826ea00c93",
    "get_reader_mounts": "d4d975032a656997dddc57d78e7ee836f8a8dc7f448ec3ba76e641c7ecc0db02",
    "get_worker_issuer_mounts": "86f4148f776e5ea1bdfef2e60774d416410bb4b1cc8f0b46c60f0c6d34236ca0",
    "validate_custody_configuration": "f65058bad4efdc84f4e7f900d1c09d51ba9e98fa967c3f82b4a8f922269415ca",
    "validate_release_environment": "a4023786623a7ac44d3277499af05e56c0ad0f90fc6e8349238e85190c02f0b8",
    "validate_worker_issuer_configuration": "0d18404c37695044bea25170affb8ef0e3d3453a5c6d8bc9766fccc22ecea707",
    "validate_worker_issuer_environment": "43785a602c2be3020d35c1035b64a94ef4f27144823f1f6d4bd52491c971090e",
}
PINNED_LEGACY_CONSTANTS = {
    "CUSTODY_DIR": "94ad61c99038900ce4e1de39af3c9a23aab4c3b4877bd73c1294f986ae336efd",
    "DBA_PROOF": "b3a8592515f99a27724c4873f682998ea91f715bcc29134a69be2d170c0712c6",
    "DEV_PROJECT": "4779c8a9fcb8c586968f4798507d0175e3cc3a3f5fea1c9a9eecf809b47a50e1",
    "READER_DIR": "ea9358f03e7c2838579e32f6ae89b902c9bd7d7404f191364396bf00a24238ad",
    "READER_FILE": "ea342c0ab9ef0eb6a9982526fa6169ee6c9e57e75bc9951327cc45dbef86458a",
    "READER_FLAG": "e19aedc59fc5340d95aea5544baae6ce7acc1efc49f6a2ccc5da1b954b3c5268",
    "READER_ROLE": "9e8cc76bf25ca7dbe82d69d1dd4f9be924bb18295671ceb8fcab140cc669e986",
    "TRUST_CA": "0111c3680a393461ca51513da85d6ec285ad20838f69e24b843a9691b514d657",
    "WORKER_ISSUER_FLAG": "61ee9e4831f958e85cccb762c2a6ca8c958aa85a7cef475b457c401e72966a03",
    "WORKER_KEY_DIR": "5538c2533e5829ba3bf41e69f9a089a914966a71879ccc52a8d9d6fe27d06cf2",
    "WORKER_KEY_FILE": "7672ce4efd15c669672527092e01063877175391d7040dede6059918b3227910",
    "WORKER_PROOF": "28bec531218bb1d55decee336be49548ef635034383b4887a00544a420e8b8ae",
}
CANONICAL_ONLY = {
    "get_canonical_publication_mounts",
    "validate_canonical_publication_configuration",
    "validate_canonical_publication_environment",
}


def digest_ast(node: ast.AST) -> str:
    return sha256(ast.dump(node, include_attributes=False).encode("utf-8")).hexdigest()


class MountGateBackwardCompatibleAstTests(unittest.TestCase):
    def setUp(self):
        self.tree = ast.parse(SOURCE.read_bytes())

    def test_legacy_function_bodies_and_signatures_unchanged(self):
        defined = {
            node.name: digest_ast(node)
            for node in self.tree.body
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))
        }
        self.assertEqual(set(defined), set(PINNED_LEGACY_DEFS) | CANONICAL_ONLY)
        for name, expected in PINNED_LEGACY_DEFS.items():
            with self.subTest(name=name):
                self.assertEqual(defined[name], expected)

    def test_legacy_fixed_paths_flags_and_project_unchanged(self):
        values = {
            node.targets[0].id: digest_ast(node.value)
            for node in self.tree.body
            if isinstance(node, ast.Assign) and len(node.targets) == 1
            and isinstance(node.targets[0], ast.Name)
        }
        self.assertEqual(set(values), set(PINNED_LEGACY_CONSTANTS) | {"CANONICAL_PUBLICATION_FLAG"})
        for name, expected in PINNED_LEGACY_CONSTANTS.items():
            with self.subTest(name=name):
                self.assertEqual(values[name], expected)


if __name__ == "__main__":
    unittest.main()
