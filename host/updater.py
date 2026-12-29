"""Verificação e aplicação de novas versões a partir do GitHub Releases."""

import io
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.error
import urllib.request
import zipfile
from pathlib import Path
from urllib.parse import urlparse

from .naming import UserError

REPO = "zumbue/video-extensao-download"
REPO_URL = f"https://github.com/{REPO}"
LATEST_RELEASE_URL = f"https://api.github.com/repos/{REPO}/releases/latest"
ASSET_NAME = "video-extensao-download.zip"
OLD_DOWNLOADS_NAME = "Video Extensao Download"
DOWNLOADS_FOLDER_NAME = "Mídia baixada"
ALLOWED_HOSTS = {
    "github.com",
    "api.github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
    "codeload.github.com",
}
MAX_ARCHIVE_BYTES = 50 * 1024 * 1024
SKIP_TOP_DIRS = {".git", ".venv", "__pycache__", ".pytest_cache", "dist"}
CRLF_SUFFIXES = {".bat", ".cmd", ".ps1"}
EXECUTABLE_NAMES = {"Instalar.desktop", "run.sh"}


def normalize_version(raw: object) -> str | None:
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip().lstrip("vV").strip()
    if not re.fullmatch(r"\d+(?:\.\d+){0,3}", cleaned):
        return None
    return cleaned


def parse_version(raw: object) -> tuple[int, ...] | None:
    cleaned = normalize_version(raw)
    if cleaned is None:
        return None
    parts = [int(piece) for piece in cleaned.split(".")]
    while len(parts) < 3:
        parts.append(0)
    return tuple(parts)


def is_newer_version(candidate: object, current: object) -> bool:
    cand = parse_version(candidate)
    curr = parse_version(current)
    if cand is None or curr is None:
        return False
    width = max(len(cand), len(curr))
    cand_padded = cand + (0,) * (width - len(cand))
    curr_padded = curr + (0,) * (width - len(curr))
    return cand_padded > curr_padded


def _allowed_url(url: str) -> bool:
    parsed = urlparse(str(url or "").strip())
    if parsed.scheme.lower() != "https" or not parsed.hostname:
        return False
    host = parsed.hostname.lower()
    return host in ALLOWED_HOSTS or any(host.endswith(f".{item}") for item in ALLOWED_HOSTS)


def _default_fetch(url: str, accept: str, max_bytes: int) -> bytes:
    if not _allowed_url(url):
        raise UserError("Endereço de atualização recusado.")
    request = urllib.request.Request(
        url,
        headers={
            "Accept": accept,
            "User-Agent": "video-extensao-download-updater",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=25) as response:
            final_url = response.geturl()
            if final_url and not _allowed_url(final_url):
                raise UserError("Redirecionamento de atualização recusado.")
            data = response.read(max_bytes + 1)
    except UserError:
        raise
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            raise UserError("Nenhuma versão publicada ainda no GitHub.") from exc
        if exc.code == 403:
            raise UserError("Limite de consultas do GitHub atingido. Tente daqui a pouco.") from exc
        raise UserError("Não foi possível consultar o repositório no GitHub.") from exc
    except OSError as exc:
        raise UserError("Sem conexão com o GitHub para buscar atualizações.") from exc
    if len(data) > max_bytes:
        raise UserError("O pacote de atualização excede o tamanho permitido.")
    return data


def fetch_latest_release(fetcher=None) -> dict:
    read = fetcher or _default_fetch
    raw = read(LATEST_RELEASE_URL, "application/vnd.github+json", 2 * 1024 * 1024)
    try:
        payload = json.loads(raw.decode("utf-8"))
    except (UnicodeError, json.JSONDecodeError) as exc:
        raise UserError("Resposta inválida do GitHub Releases.") from exc
    if not isinstance(payload, dict):
        raise UserError("Resposta inválida do GitHub Releases.")
    version = normalize_version(payload.get("tag_name"))
    if version is None:
        raise UserError("A versão publicada no GitHub é inválida.")
    download_url = None
    assets = payload.get("assets")
    if isinstance(assets, list):
        for asset in assets:
            if isinstance(asset, dict) and asset.get("name") == ASSET_NAME:
                url = asset.get("browser_download_url")
                if isinstance(url, str) and _allowed_url(url):
                    download_url = url
                    break
    if download_url is None:
        fallback = payload.get("zipball_url")
        if isinstance(fallback, str) and _allowed_url(fallback):
            download_url = fallback
    if download_url is None:
        raise UserError("A versão no GitHub não contém um pacote ZIP válido.")
    html_url = payload.get("html_url")
    return {
        "version": version,
        "download_url": download_url,
        "html_url": html_url if isinstance(html_url, str) and _allowed_url(html_url) else REPO_URL,
    }


def installed_version(root: Path, fallback: str) -> str:
    candidates = [fallback]
    manifest_path = root / "extension" / "manifest.json"
    if manifest_path.is_file():
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            if isinstance(manifest.get("version"), str):
                candidates.append(manifest["version"])
        except (OSError, json.JSONDecodeError):
            pass
    valid = [v for v in (normalize_version(item) for item in candidates) if v is not None]
    if not valid:
        return fallback
    return min(valid, key=lambda item: parse_version(item) or (0, 0, 0))


def check_for_update(root: Path, current_version: str, fetcher=None) -> dict:
    local = installed_version(root, current_version)
    release = fetch_latest_release(fetcher=fetcher)
    latest = release["version"]
    return {
        "ok": True,
        "current": local,
        "latest": latest,
        "available": is_newer_version(latest, local),
        "repo_url": REPO_URL,
        "release_url": release["html_url"],
    }


def _archive_entries(archive: zipfile.ZipFile) -> list[tuple[zipfile.ZipInfo, Path]]:
    file_infos = [info for info in archive.infolist() if not info.is_dir()]
    if not file_infos:
        raise UserError("O pacote de atualização está vazio.")
    split_paths: list[tuple[zipfile.ZipInfo, tuple[str, ...]]] = []
    for info in file_infos:
        mode = (info.external_attr >> 16) & 0o170000
        if mode == 0o120000:
            raise UserError("O pacote de atualização contém links simbólicos não permitidos.")
        normalized = info.filename.replace("\\", "/").strip("/")
        parts = tuple(part for part in normalized.split("/") if part and part != ".")
        if not parts or any(part == ".." or ":" in part for part in parts):
            raise UserError("Caminho inválido dentro do pacote de atualização.")
        split_paths.append((info, parts))

    first_segments = {parts[0] for _, parts in split_paths if len(parts) > 1}
    strip_prefix = len(first_segments) == 1 and all(len(parts) > 1 for _, parts in split_paths)

    entries: list[tuple[zipfile.ZipInfo, Path]] = []
    for info, parts in split_paths:
        rel_parts = parts[1:] if strip_prefix else parts
        if not rel_parts:
            continue
        if rel_parts[0] in SKIP_TOP_DIRS or any(part in SKIP_TOP_DIRS for part in rel_parts):
            continue
        entries.append((info, Path(*rel_parts)))
    rel_set = {rel.as_posix() for _, rel in entries}
    if "extension/manifest.json" not in rel_set or "host/__init__.py" not in rel_set:
        raise UserError("O pacote baixado não tem a estrutura esperada do projeto.")
    return entries


def stamp_local_version(root: Path, version: str) -> None:
    clean = normalize_version(version)
    if clean is None:
        return
    manifest_path = root / "extension" / "manifest.json"
    if manifest_path.is_file():
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            if manifest.get("version") != clean:
                manifest["version"] = clean
                manifest_path.write_text(
                    json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
                    encoding="utf-8",
                )
        except (OSError, json.JSONDecodeError):
            pass
    init_path = root / "host" / "__init__.py"
    if init_path.is_file():
        try:
            content = init_path.read_text(encoding="utf-8")
            updated = re.sub(
                r'__version__\s*=\s*"[^"]*"',
                f'__version__ = "{clean}"',
                content,
                count=1,
            )
            if updated != content:
                init_path.write_text(updated, encoding="utf-8")
        except OSError:
            pass


def _unique_entry(directory: Path, name: str) -> Path:
    candidate = directory / name
    if not candidate.exists():
        return candidate
    item = Path(name)
    stem = item.stem or name
    suffix = item.suffix
    index = 2
    while candidate.exists():
        candidate = directory / f"{stem}-{index}{suffix}"
        index += 1
    return candidate


def migrate_downloads_folder(base_dir: Path | None = None) -> Path:
    parent = Path(base_dir) if base_dir is not None else (Path.home() / "Downloads")
    new_dir = parent / DOWNLOADS_FOLDER_NAME
    old_dir = parent / OLD_DOWNLOADS_NAME
    if not old_dir.exists() or old_dir.is_symlink() or not old_dir.is_dir():
        return new_dir
    if not new_dir.exists():
        try:
            old_dir.rename(new_dir)
            return new_dir
        except OSError:
            try:
                shutil.move(str(old_dir), str(new_dir))
                return new_dir
            except OSError:
                return new_dir
    if new_dir.is_dir() and not new_dir.is_symlink():
        for entry in list(old_dir.iterdir()):
            target = _unique_entry(new_dir, entry.name)
            try:
                shutil.move(str(entry), target)
            except OSError:
                continue
        try:
            old_dir.rmdir()
        except OSError:
            pass
    return new_dir


def apply_update(
    root: Path,
    current_version: str,
    fetcher=None,
    run_pip: bool = True,
    downloads_parent: Path | None = None,
) -> dict:
    root = Path(root).resolve()
    local = installed_version(root, current_version)
    release = fetch_latest_release(fetcher=fetcher)
    latest = release["version"]
    if not is_newer_version(latest, local):
        return {
            "ok": True,
            "updated": False,
            "previous": local,
            "version": local,
            "latest": latest,
            "repo_url": REPO_URL,
        }

    read = fetcher or _default_fetch
    archive_bytes = read(release["download_url"], "application/octet-stream", MAX_ARCHIVE_BYTES)
    req_path = root / "host" / "requirements.txt"

    try:
        with zipfile.ZipFile(io.BytesIO(archive_bytes)) as archive:
            entries = _archive_entries(archive)
            for info, rel_path in entries:
                destination = (root / rel_path).resolve()
                if root not in destination.parents:
                    raise UserError("Caminho fora da pasta do projeto recusado.")
                data = archive.read(info)
                if destination.suffix.lower() in CRLF_SUFFIXES:
                    data = data.replace(b"\r\n", b"\n").replace(b"\r", b"\n").replace(b"\n", b"\r\n")
                destination.parent.mkdir(parents=True, exist_ok=True)
                destination.write_bytes(data)
                if os.name != "nt" and (
                    destination.suffix.lower() == ".sh" or destination.name in EXECUTABLE_NAMES
                ):
                    try:
                        destination.chmod(0o755)
                    except OSError:
                        pass
    except zipfile.BadZipFile as exc:
        raise UserError("O arquivo ZIP da atualização veio corrompido.") from exc

    stamp_local_version(root, latest)

    if downloads_parent is not None:
        migrate_downloads_folder(downloads_parent)
    elif run_pip and not os.environ.get("MDE_DOWNLOADS"):
        migrate_downloads_folder()

    new_reqs = req_path.read_bytes() if req_path.is_file() else b""
    if run_pip and new_reqs:
        try:
            subprocess.run(
                [
                    sys.executable,
                    "-m",
                    "pip",
                    "install",
                    "--upgrade",
                    "--disable-pip-version-check",
                    "-q",
                    "-r",
                    str(req_path),
                ],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=60,
                check=False,
            )
        except OSError:
            pass

    if run_pip:
        try:
            subprocess.run(
                [sys.executable, "-m", "host.updater", "--post-update"],
                cwd=root,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=15,
                check=False,
            )
        except OSError:
            pass

    return {
        "ok": True,
        "updated": True,
        "previous": local,
        "version": latest,
        "latest": latest,
        "repo_url": REPO_URL,
    }


def main() -> None:
    if "--post-update" in sys.argv[1:] and not os.environ.get("MDE_DOWNLOADS"):
        migrate_downloads_folder()


if __name__ == "__main__":
    main()
