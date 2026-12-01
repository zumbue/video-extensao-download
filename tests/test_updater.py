import io
import json
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from host.naming import UserError
from host.updater import (
    DOWNLOADS_FOLDER_NAME,
    LATEST_RELEASE_URL,
    OLD_DOWNLOADS_NAME,
    apply_update,
    check_for_update,
    is_newer_version,
    migrate_downloads_folder,
    normalize_version,
    stamp_local_version,
)

ROOT = Path(__file__).resolve().parents[1]
CASES = json.loads((ROOT / "tests" / "cases.json").read_text(encoding="utf-8"))


def make_release_zip(entries: dict[str, bytes]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name, data in entries.items():
            archive.writestr(name, data)
    return buf.getvalue()


class UpdaterTests(unittest.TestCase):
    def test_version_comparisons_match_shared_cases(self):
        for case in CASES["versions"]:
            self.assertEqual(
                is_newer_version(case["candidate"], case["current"]),
                case["newer"],
                f"{case['candidate']} vs {case['current']}",
            )
        self.assertEqual(normalize_version(" v1.2.3 "), "1.2.3")
        self.assertIsNone(normalize_version("v1.2.3-beta"))

    def test_check_and_apply_update_from_release_archive(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp)
            (project / "extension").mkdir()
            (project / "host").mkdir()
            (project / ".venv").mkdir()
            (project / ".venv" / "keep.txt").write_text("preservado", encoding="utf-8")
            (project / "extension" / "manifest.json").write_text(
                json.dumps({"name": "Video Extensão Download", "version": "1.0.5"}),
                encoding="utf-8",
            )
            (project / "host" / "__init__.py").write_text('__version__ = "1.0.5"\n', encoding="utf-8")
            (project / "host" / "requirements.txt").write_text("yt-dlp\n", encoding="utf-8")

            zip_bytes = make_release_zip({
                "video-extensao-download/extension/manifest.json": json.dumps(
                    {"name": "Video Extensão Download", "version": "1.0.5"}
                ).encode("utf-8"),
                "video-extensao-download/extension/popup.js": b"// novo popup\n",
                "video-extensao-download/host/__init__.py": b'__version__ = "1.0.5"\n',
                "video-extensao-download/host/requirements.txt": b"yt-dlp\n",
                "video-extensao-download/Instalar.bat": b"@echo off\necho ok\n",
                "video-extensao-download/.venv/nao_deve_entrar.txt": b"ignorado",
            })
            release_json = json.dumps({
                "tag_name": "v1.0.6",
                "html_url": "https://github.com/zumbue/video-extensao-download/releases/tag/v1.0.6",
                "assets": [{
                    "name": "video-extensao-download.zip",
                    "browser_download_url": "https://github.com/zumbue/video-extensao-download/releases/download/v1.0.6/video-extensao-download.zip",
                }],
            }).encode("utf-8")

            def fake_fetch(url, accept, max_bytes):
                if url == LATEST_RELEASE_URL:
                    return release_json
                return zip_bytes

            status = check_for_update(project, "1.0.5", fetcher=fake_fetch)
            self.assertTrue(status["available"])
            self.assertEqual(status["current"], "1.0.5")
            self.assertEqual(status["latest"], "1.0.6")

            downloads_base = project / "Downloads"
            legacy_folder = downloads_base / OLD_DOWNLOADS_NAME
            legacy_folder.mkdir(parents=True)
            (legacy_folder / "video_antigo.mp4").write_bytes(b"conteudo")

            applied = apply_update(
                project,
                "1.0.5",
                fetcher=fake_fetch,
                run_pip=False,
                downloads_parent=downloads_base,
            )
            self.assertTrue(applied["updated"])
            self.assertEqual(applied["previous"], "1.0.5")
            self.assertEqual(applied["version"], "1.0.6")
            self.assertFalse(legacy_folder.exists())
            self.assertEqual(
                (downloads_base / DOWNLOADS_FOLDER_NAME / "video_antigo.mp4").read_bytes(),
                b"conteudo",
            )
            self.assertEqual((project / "extension" / "popup.js").read_bytes(), b"// novo popup\n")
            self.assertEqual((project / "Instalar.bat").read_bytes(), b"@echo off\r\necho ok\r\n")
            self.assertEqual((project / ".venv" / "keep.txt").read_text(encoding="utf-8"), "preservado")
            self.assertFalse((project / ".venv" / "nao_deve_entrar.txt").exists())

            manifest = json.loads((project / "extension" / "manifest.json").read_text(encoding="utf-8"))
            self.assertEqual(manifest["version"], "1.0.6")
            self.assertIn('__version__ = "1.0.6"', (project / "host" / "__init__.py").read_text(encoding="utf-8"))

            second = apply_update(project, "1.0.6", fetcher=fake_fetch, run_pip=False)
            self.assertFalse(second["updated"])

    def test_rejects_traversal_and_untrusted_download_host(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp)
            (project / "extension").mkdir()
            (project / "host").mkdir()
            (project / "extension" / "manifest.json").write_text('{"version": "1.0.5"}', encoding="utf-8")
            (project / "host" / "__init__.py").write_text('__version__ = "1.0.5"\n', encoding="utf-8")

            bad_host_json = json.dumps({
                "tag_name": "v1.0.6",
                "assets": [{
                    "name": "video-extensao-download.zip",
                    "browser_download_url": "https://evil.example/payload.zip",
                }],
            }).encode("utf-8")
            with self.assertRaises(UserError):
                check_for_update(project, "1.0.5", fetcher=lambda u, a, m: bad_host_json)

            traversal_zip = make_release_zip({
                "video-extensao-download/../fora.txt": b"x",
                "video-extensao-download/extension/manifest.json": b"{}",
                "video-extensao-download/host/__init__.py": b"",
            })
            ok_json = json.dumps({
                "tag_name": "v1.0.6",
                "assets": [{
                    "name": "video-extensao-download.zip",
                    "browser_download_url": "https://github.com/zumbue/video-extensao-download/releases/download/v1.0.6/video-extensao-download.zip",
                }],
            }).encode("utf-8")
            with self.assertRaises(UserError):
                apply_update(
                    project,
                    "1.0.5",
                    fetcher=lambda u, a, m: ok_json if u == LATEST_RELEASE_URL else traversal_zip,
                    run_pip=False,
                )

    def test_stamp_local_version_updates_manifest_and_init(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp)
            (project / "extension").mkdir()
            (project / "host").mkdir()
            (project / "extension" / "manifest.json").write_text('{"version": "1.0.5"}', encoding="utf-8")
            (project / "host" / "__init__.py").write_text('__version__ = "1.0.5"\n', encoding="utf-8")
            stamp_local_version(project, "v1.0.8")
            self.assertIn('"1.0.8"', (project / "extension" / "manifest.json").read_text(encoding="utf-8"))
            self.assertIn('"1.0.8"', (project / "host" / "__init__.py").read_text(encoding="utf-8"))

    def test_migrate_downloads_folder_merges_when_both_folders_exist(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            old_dir = base / OLD_DOWNLOADS_NAME
            new_dir = base / DOWNLOADS_FOLDER_NAME
            old_dir.mkdir()
            new_dir.mkdir()
            (old_dir / "mesmo.mp4").write_bytes(b"antigo")
            (old_dir / "unico.mp3").write_bytes(b"musica")
            (new_dir / "mesmo.mp4").write_bytes(b"novo")

            resolved = migrate_downloads_folder(base)
            self.assertEqual(resolved, new_dir)
            self.assertFalse(old_dir.exists())
            self.assertEqual((new_dir / "mesmo.mp4").read_bytes(), b"novo")
            self.assertEqual((new_dir / "mesmo-2.mp4").read_bytes(), b"antigo")
            self.assertEqual((new_dir / "unico.mp3").read_bytes(), b"musica")


if __name__ == "__main__":
    unittest.main()
