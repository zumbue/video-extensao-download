"""Programa que o navegador abre no Windows só para subir o serviço."""

import json
import os
import socket
import struct
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HOST = "127.0.0.1"
NATIVE_NAME = "com.videoextensao.download"
MAX_MESSAGE = 1024 * 1024


def port_open(host: str, port: int) -> bool:
    sock = socket.socket()
    sock.settimeout(0.2)
    try:
        return sock.connect_ex((host, port)) == 0
    finally:
        sock.close()


def server_command() -> list[str]:
    scripts = ROOT / ".venv" / "Scripts"
    pythonw = scripts / "pythonw.exe"
    python = scripts / "python.exe"
    launcher = pythonw if pythonw.is_file() else python
    if not launcher.is_file():
        launcher = Path(sys.executable)
    return [str(launcher), "-m", "host"]


def _spawn(command: list[str], env: dict) -> None:
    # O navegador encerra este programa ao responder. O serviço precisa
    # continuar depois disso e se fechar sozinho quando o download acabar.
    kwargs = {
        "cwd": ROOT,
        "env": env,
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
    }
    if sys.platform != "win32":
        subprocess.Popen(command, start_new_session=True, **kwargs)
        return
    flags = (
        subprocess.DETACHED_PROCESS
        | subprocess.CREATE_NEW_PROCESS_GROUP
        | subprocess.CREATE_NO_WINDOW
        | subprocess.CREATE_BREAKAWAY_FROM_JOB
    )
    try:
        subprocess.Popen(command, creationflags=flags, **kwargs)
    except OSError:
        subprocess.Popen(
            command,
            creationflags=flags & ~subprocess.CREATE_BREAKAWAY_FROM_JOB,
            **kwargs,
        )


def _windows_path(current: str) -> str:
    if sys.platform != "win32":
        return current
    parts: list[str] = []
    try:
        import winreg

        roots = (
            (winreg.HKEY_LOCAL_MACHINE, r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment"),
            (winreg.HKEY_CURRENT_USER, r"Environment"),
        )
        for hive, subkey in roots:
            try:
                with winreg.OpenKey(hive, subkey) as key:
                    raw, _ = winreg.QueryValueEx(key, "Path")
                if isinstance(raw, str):
                    parts.extend(os.path.expandvars(raw).split(";"))
            except OSError:
                continue
    except ImportError:
        pass
    parts.extend(current.split(";"))
    local_app = os.environ.get("LOCALAPPDATA", "")
    prog_files = os.environ.get("ProgramFiles", "")
    if local_app:
        parts.append(str(Path(local_app) / "Microsoft" / "WinGet" / "Links"))
        pkgs = Path(local_app) / "Microsoft" / "WinGet" / "Packages"
        if pkgs.is_dir():
            for exe in ("ffmpeg.exe", "node.exe", "deno.exe"):
                for match in pkgs.rglob(exe):
                    parts.append(str(match.parent))
    if prog_files:
        parts.append(str(Path(prog_files) / "nodejs"))
    seen: set[str] = set()
    ordered: list[str] = []
    for entry in parts:
        cleaned = entry.strip()
        if not cleaned:
            continue
        key = cleaned.lower()
        if key not in seen:
            seen.add(key)
            ordered.append(cleaned)
    return ";".join(ordered)


def start_server(port: int | None = None) -> bool:
    chosen = int(os.environ.get("MDE_PORT", "8734")) if port is None else port
    if port_open(HOST, chosen):
        return False
    env = os.environ.copy()
    env["PATH"] = _windows_path(env.get("PATH", ""))
    env["MDE_IDLE_EXIT"] = "1"
    env["PYTHONUTF8"] = "1"
    env["PYTHONUNBUFFERED"] = "1"
    _spawn(server_command(), env)
    return True


def _read_exact(stream, size: int) -> bytes:
    chunks = []
    remaining = size
    while remaining > 0:
        piece = stream.read(remaining)
        if not piece:
            return b""
        chunks.append(piece)
        remaining -= len(piece)
    return b"".join(chunks)


def read_message(stream) -> dict:
    raw = _read_exact(stream, 4)
    if len(raw) < 4:
        return {}
    length = struct.unpack("<I", raw)[0]
    if length <= 0 or length > MAX_MESSAGE:
        return {}
    data = _read_exact(stream, length)
    if len(data) < length:
        return {}
    try:
        payload = json.loads(data.decode("utf-8"))
    except (UnicodeError, json.JSONDecodeError):
        return {}
    return payload if isinstance(payload, dict) else {}


def write_message(stream, payload: dict) -> None:
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    stream.write(struct.pack("<I", len(body)))
    stream.write(body)
    stream.flush()


def main() -> None:
    ok = True
    started = False
    try:
        started = start_server()
    except Exception:
        ok = False
    try:
        read_message(sys.stdin.buffer)
    except Exception:
        pass
    try:
        write_message(sys.stdout.buffer, {"ok": ok, "started": started})
    except Exception:
        pass


if __name__ == "__main__":
    main()
