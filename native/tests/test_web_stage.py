"""The web worker must be staged as one version without replacing sibling runtimes."""
import hashlib
import io
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest


class WebStage(unittest.TestCase):
    def setUp(self):
        tree = tempfile.TemporaryDirectory()
        self.addCleanup(tree.cleanup)
        self.root = Path(tree.name)
        self.native = self.root / "native"
        self.worker = self.root / "engine-web/dist/worker"
        self.script = self.native / "scripts/stage.py"
        self.script.parent.mkdir(parents=True)
        shutil.copyfile(Path(__file__).resolve().parents[1] / "scripts/stage.py", self.script)
        (self.root / "engine-kmp").mkdir()
        (self.root / "engine-kmp/NOTICE-fonts.md").write_bytes(b"fixture notice")
        (self.native / "fonts").mkdir()
        (self.native / "fonts/default.ttf").write_bytes(b"fixture font")
        (self.native / "bootstrap.json").write_text(json.dumps({
            "libass-1.0.0-1-android-x86_64.tar.gz": "unused",
            "libass-1.0.0-1-wasm.tar.gz": "unused",
        }))
        self.archive = self.native / "build/dist/libass-1.0.0-2-wasm.tar.gz"
        self.archive.parent.mkdir(parents=True)
        self.worker.mkdir(parents=True)
        (self.worker / "renderer.js").write_bytes(b"built separately")

    def build(self, data=b"fixture fontfixture notice", module=b"module"):
        with tarfile.open(self.archive, "w:gz") as payload:
            for ext, body in {"js": b"glue", "wasm": module, "data": data}.items():
                entry = tarfile.TarInfo("./nomercy-libass-worker." + ext)
                entry.size = len(body)
                payload.addfile(entry, io.BytesIO(body))

    def stage(self, *args):
        return subprocess.run([sys.executable, str(self.script), "--wasm-only", "--version", "1.0.0-2", *args],
                              text=True, capture_output=True)

    def test_artifact_verifier_rejects_bad_module_and_hashes_valid_worker(self):
        verifier = Path(__file__).resolve().parents[1] / "scripts/verify-artifact.sh"
        command = ["bash", verifier.as_posix(), "wasm", self.archive.as_posix()]
        checksum = self.archive.with_name(self.archive.name + ".sha256")
        self.build()
        self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)
        self.assertFalse(checksum.exists())
        self.build(module=b"\0asm\x01\0\0\0")
        run = subprocess.run(command, capture_output=True)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertTrue(checksum.is_file())
        checked = self.stage("--verify-checksums")
        self.assertEqual(checked.returncode, 0, checked.stderr)

    def test_artifact_verifier_rejects_system_font_imports(self):
        verifier = Path(__file__).resolve().parents[1] / "scripts/verify-artifact.sh"
        for namespace, field in ((b"env", b"FcInit"), (b"CoreText", b"f"), (b"env", b"DWriteCreateFactory")):
            with self.subTest(namespace=namespace, field=field):
                # A valid module with one imported () -> () function.
                entry = bytes([1, len(namespace)]) + namespace + bytes([len(field)]) + field + b"\0\0"
                self.build(module=b"\0asm\x01\0\0\0\x01\x04\x01\x60\0\0\x02" + bytes([len(entry)]) + entry)
                run = subprocess.run(["bash", verifier.as_posix(), "wasm", self.archive.as_posix()],
                                     capture_output=True)
                self.assertNotEqual(run.returncode, 0)
                self.assertIn(b"native/no-system-provider-built-in", run.stderr)
                self.assertFalse(self.archive.with_name(self.archive.name + ".sha256").exists())

    def test_release_checks_bytes_and_filename_before_staging(self):
        self.build()
        checksum = self.archive.with_name(self.archive.name + ".sha256")
        digest = hashlib.sha256(self.archive.read_bytes()).hexdigest()
        self.assertNotEqual(self.stage("--verify-checksums").returncode, 0)
        for record in (f"{digest}  other.tar.gz", f"{'0' * 64}  {self.archive.name}"):
            checksum.write_text(record + "\n")
            run = self.stage("--verify-checksums")
            self.assertNotEqual(run.returncode, 0)
            self.assertIn("Digest or filename mismatch", run.stderr)
        self.assertEqual(list(self.worker.iterdir()), [self.worker / "renderer.js"])
        for separator in ("  ", " *"):
            checksum.write_text(digest + separator + self.archive.name + "\n")
            run = self.stage("--verify-checksums")
            self.assertEqual(run.returncode, 0, run.stderr)

    def stage_android(self, files):
        self.build()
        with tarfile.open(self.archive.with_name("libass-1.0.0-2-android-x86_64.tar.gz"), "w:gz") as payload:
            for name, body in files.items():
                entry = tarfile.TarInfo("./" + name)
                entry.size = len(body)
                payload.addfile(entry, io.BytesIO(body))
        return subprocess.run([sys.executable, str(self.script), "--version", "1.0.0-2"],
                              text=True, capture_output=True)

    def test_android_stages_both_libraries_and_hashes_libass(self):
        files = {"libnm_ass_surface.so": b"surface", "libass.so": b"renderer"}
        run = self.stage_android(files)
        self.assertEqual(run.returncode, 0, run.stderr)
        folder = self.root / "engine-kmp/src/androidMain/jniLibs/x86_64"
        self.assertEqual({f.name: f.read_bytes() for f in folder.iterdir()}, files)
        manifest = self.native / "build/runtime/android.sha256"
        self.assertEqual(manifest.read_text(), hashlib.sha256(b"renderer").hexdigest() + "  x86_64\n")

    def test_partial_android_archive_rejected_before_staging(self):
        for name in ("libass.so", "libnm_ass_surface.so"):
            with self.subTest(only=name):
                run = self.stage_android({name: b"incomplete"})
                self.assertNotEqual(run.returncode, 0)
                self.assertIn("Incomplete android-x86_64", run.stderr)
                self.assertFalse((self.root / "engine-kmp/src").exists())
                self.assertEqual(list(self.worker.iterdir()), [self.worker / "renderer.js"])

    def test_isolated_worker(self):
        self.build()
        run = self.stage()
        self.assertEqual(run.returncode, 0, run.stderr)
        meta = json.loads((self.worker / "payload.json").read_text())
        self.assertEqual(meta["version"], "1.0.0-2")
        self.assertEqual(meta["targets"], ["wasm"])
        expected = {"nomercy-libass-worker." + ext for ext in ("wasm", "js", "data")} | {"default.ttf"}
        self.assertEqual(meta["sha256"], {name: hashlib.sha256((self.worker / name).read_bytes()).hexdigest()
                                         for name in expected})
        self.assertFalse((self.native / "build/runtime").exists())
        self.assertEqual((self.worker / "renderer.js").read_bytes(), b"built separately")

    def test_a_pinned_release_without_a_build_suffix_is_staged(self):
        (self.native / "bootstrap.json").write_text(json.dumps({
            "libass-0.18.0-android-x86_64.tar.gz": "unused",
            "libass-0.18.0-wasm.tar.gz": "unused",
        }))
        self.build()
        run = self.stage()
        self.assertEqual(run.returncode, 0, run.stderr)
        meta = json.loads((self.worker / "payload.json").read_text())
        self.assertEqual(meta["version"], "1.0.0-2")
        self.assertEqual(meta["targets"], ["wasm"])

    def test_rejects_font_only_archive_that_bundlers_merge_with_the_font(self):
        self.build(b"fixture font")
        self.assertNotEqual(self.stage().returncode, 0)
        self.assertEqual(list(self.worker.iterdir()), [self.worker / "renderer.js"])

    def test_rejects_another_font_before_staging(self):
        self.build(b"an older font")
        self.assertNotEqual(self.stage().returncode, 0)
        self.assertEqual(list(self.worker.iterdir()), [self.worker / "renderer.js"])


if __name__ == "__main__":
    unittest.main()
