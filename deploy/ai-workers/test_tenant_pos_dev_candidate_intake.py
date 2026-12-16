import io
import tarfile
import unittest
import zipfile
from dataclasses import replace

import tenant_pos_dev_candidate_intake as intake


def fixture(extra=(), missing=None, marker=None, manifest=None):
    buffer = io.BytesIO()
    names = sorted(intake.ENTRYPOINTS - ({missing} if missing else set()))
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        for name in names:
            member = tarfile.TarInfo(name)
            member.size = 1
            archive.addfile(member, io.BytesIO(b"x"))
        for member in extra:
            archive.addfile(member)
    payload = buffer.getvalue()
    pin = replace(intake.PIN, tar_sha256=intake.sha256(payload))
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w") as archive:
        archive.writestr(intake.ARCHIVE, payload)
        archive.writestr("source-commit.txt", marker or ("commit=" + pin.commit + "\n"))
        archive.writestr("SHA256SUMS", manifest or (pin.tar_sha256 + "  " + intake.ARCHIVE + "\n"))
    data = output.getvalue()
    return data, replace(pin, zip_sha256=intake.sha256(data))


class TestReadOnlyIntake(unittest.TestCase):
    def test_valid_never_authorizes(self):
        data, pin = fixture()
        result = intake._validate(data, pin)
        self.assertEqual(result["stage"], "ARTIFACT_VALIDATED")
        self.assertEqual(result["environment"], "DEV")
        for field in ("releaseAuthorized", "executorAccepted", "runtimeActivated", "prodAuthorized"):
            self.assertIs(result[field], False)

    def test_wrong_outer_digest(self):
        data, _ = fixture()
        with self.assertRaisesRegex(intake.IntakeError, "ZIP_DIGEST_MISMATCH"):
            intake._validate(data, intake.PIN)

    def test_wrong_commit(self):
        data, pin = fixture(marker="commit=" + "0"*40 + "\n")
        with self.assertRaisesRegex(intake.IntakeError, "COMMIT_MISMATCH"):
            intake._validate(data, pin)

    def test_wrong_tar_manifest(self):
        data, pin = fixture(manifest="bad")
        with self.assertRaisesRegex(intake.IntakeError, "TAR_MANIFEST_MISMATCH"):
            intake._validate(data, pin)

    def test_missing_entrypoint(self):
        data, pin = fixture(missing="dist/index.mjs")
        with self.assertRaisesRegex(intake.IntakeError, "ENTRYPOINTS_MISSING"):
            intake._validate(data, pin)

    def test_unconfined_paths(self):
        for name in ("/outside", "dist/../escape", "other/file", "dist\\escape"):
            entry = tarfile.TarInfo(name)
            data, pin = fixture(extra=(entry,))
            with self.subTest(name=name), self.assertRaisesRegex(intake.IntakeError, "TAR_PATH_REJECTED"):
                intake._validate(data, pin)

    def test_links_and_device_types(self):
        for kind in (tarfile.SYMTYPE, tarfile.LNKTYPE, tarfile.CHRTYPE):
            entry = tarfile.TarInfo("dist/unsupported")
            entry.type = kind
            entry.linkname = "dist/index.mjs"
            data, pin = fixture(extra=(entry,))
            with self.subTest(kind=kind), self.assertRaisesRegex(intake.IntakeError, "TAR_TYPE_REJECTED"):
                intake._validate(data, pin)

    def test_duplicate_member(self):
        entry = tarfile.TarInfo("dist/index.mjs")
        data, pin = fixture(extra=(entry,))
        with self.assertRaisesRegex(intake.IntakeError, "TAR_DUPLICATE"):
            intake._validate(data, pin)

    def test_special_mode(self):
        entry = tarfile.TarInfo("dist/special")
        entry.mode = 0o4755
        data, pin = fixture(extra=(entry,))
        with self.assertRaisesRegex(intake.IntakeError, "TAR_SPECIAL_MODE"):
            intake._validate(data, pin)

    def test_wrong_zip_members(self):
        output = io.BytesIO()
        with zipfile.ZipFile(output, "w") as archive:
            archive.writestr("unexpected", "x")
        data = output.getvalue()
        with self.assertRaisesRegex(intake.IntakeError, "ZIP_MEMBERS"):
            intake._validate(data, replace(intake.PIN, zip_sha256=intake.sha256(data)))


if __name__ == "__main__":
    unittest.main()
