"""Download com yt-dlp, qualidade escolhida e ZIP opcional."""

import json
import math
import os
import shutil
import signal
import subprocess
import tempfile
import threading
import time
import uuid
import zipfile
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path

from .naming import DownloadRequest, UserError, output_extension
from .reveal import launch_file_manager

QUALITIES = {
    "best": "bv*+ba/b",
    "1080": "bv*+ba/b",
    "720": "bv*+ba/b",
    "480": "bv*+ba/b",
    "360": "bv*+ba/b",
    "audio": "bestaudio/best",
}
QUALITY_RESOLUTIONS = {
    "1080": 1080,
    "720": 720,
    "480": 480,
    "360": 360,
}
VIDEO_EXTENSIONS = (".mp4", ".webm", ".mkv", ".m4a", ".mp3", ".opus", ".ogg")
AUDIO_EXTENSIONS = (".mp3", ".m4a", ".opus", ".ogg", ".flac", ".wav", ".webm", ".mp4")
IGNORED_EXTENSIONS = {".part", ".ytdl", ".jpg", ".jpeg", ".png", ".webp", ".json"}
PARTIAL_EXTENSIONS = {".mp4", ".mp3", ".m4a", ".webm", ".mkv", ".opus", ".ogg", ".part", ".ts"}
# Reencodar um trecho longo trava o FFmpeg no vídeo inteiro. Cortes curtos continuam precisos.
PRECISE_CUT_SECONDS = 180


class BusyError(Exception):
    """Já existe um download rodando."""


class DownloadCancelled(Exception):
    """A pessoa cancelou."""


def precise_cut(start: float | None, end: float | None) -> bool:
    """Cortes curtos e com fim marcado podem reencodar. O resto copia o fluxo."""
    if end is None:
        return False
    begin = 0.0 if start is None else start
    length = end - begin
    return 0 < length <= PRECISE_CUT_SECONDS


def partial_bytes(directory: Path) -> int | None:
    if not directory.is_dir():
        return None
    total = 0
    found = False
    for path in directory.rglob("*"):
        if path.is_symlink() or not path.is_file():
            continue
        if path.suffix.lower() not in PARTIAL_EXTENSIONS and not path.name.endswith(".part"):
            continue
        try:
            total += path.stat().st_size
        except OSError:
            continue
        found = True
    return total if found else None


class ChildTracker:
    """Lembra processos abertos pelo yt-dlp para o cancelamento poder matá-los."""

    def __init__(self):
        self._lock = threading.Lock()
        self._children: list[subprocess.Popen] = []

    def remember(self, process: subprocess.Popen) -> None:
        with self._lock:
            self._children.append(process)

    def stop(self) -> None:
        with self._lock:
            children = list(self._children)
        for process in children:
            terminate_process(process)


def terminate_process(process: subprocess.Popen) -> None:
    if process.poll() is not None:
        return
    if os.name != "nt":
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError:
            return
        except OSError:
            process.terminate()
    else:
        process.terminate()
    try:
        process.wait(timeout=0.4)
        return
    except subprocess.TimeoutExpired:
        pass
    if os.name != "nt":
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except OSError:
            process.kill()
    else:
        process.kill()


@contextmanager
def track_children(tracker: ChildTracker):
    import subprocess as subprocess_module

    original_sub = subprocess_module.Popen
    ytu = None
    original_yt = None
    try:
        import yt_dlp.utils as ytu
        original_yt = ytu.Popen.__init__
    except ImportError:
        ytu = None

    class Tracked(original_sub):
        def __init__(self, *args, **kwargs):
            if os.name != "nt":
                kwargs["start_new_session"] = True
            super().__init__(*args, **kwargs)
            tracker.remember(self)

    def tracked_yt_init(self, *args, **kwargs):
        if os.name != "nt":
            kwargs["start_new_session"] = True
        original_yt(self, *args, **kwargs)
        tracker.remember(self)

    subprocess_module.Popen = Tracked
    if ytu is not None and original_yt is not None:
        ytu.Popen.__init__ = tracked_yt_init
    try:
        yield
    finally:
        subprocess_module.Popen = original_sub
        if ytu is not None and original_yt is not None:
            ytu.Popen.__init__ = original_yt


def format_selector(quality: str) -> str:
    try:
        return QUALITIES[quality]
    except KeyError as exc:
        raise UserError("Qualidade desconhecida.") from exc


def format_sort(quality: str) -> list[str]:
    if quality not in QUALITIES:
        raise UserError("Qualidade desconhecida.")
    resolution = QUALITY_RESOLUTIONS.get(quality)
    return [f"res:{resolution}"] if resolution else []


def unique_destination(directory: Path, stem: str, extension: str) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    candidate = directory / f"{stem}{extension}"
    index = 2
    while candidate.exists():
        candidate = directory / f"{stem}-{index}{extension}"
        index += 1
    return candidate


def pick_media(directory: Path, quality: str = "best") -> Path:
    files = [
        path for path in directory.rglob("*")
        if path.is_file() and path.suffix.lower() not in IGNORED_EXTENSIONS
    ]
    if not files:
        raise UserError("O download terminou sem arquivo.")
    preferred = AUDIO_EXTENSIONS if quality == "audio" else VIDEO_EXTENSIONS
    for extension in preferred:
        matches = [path for path in files if path.suffix.lower() == extension]
        if matches:
            return max(matches, key=lambda path: path.stat().st_size)
    return max(files, key=lambda path: path.stat().st_size)


def js_runtimes() -> dict:
    for name in ("deno", "node", "bun"):
        found = shutil.which(name)
        if found:
            return {name: {"path": found}}
    return {}


def ytdlp_version() -> str | None:
    try:
        import yt_dlp
    except ImportError:
        return None
    return getattr(yt_dlp.version, "__version__", None)


def default_range_factory(start: float, end: float | None):
    """Intervalo do yt-dlp. Fim ausente vai até o final do vídeo."""
    from yt_dlp.utils import download_range_func

    stop = float("inf") if end is None else end
    return download_range_func(None, [(start, stop)])


def media_facts(info: dict) -> dict:
    if info.get("_type") == "playlist":
        info = next((item for item in info.get("entries") or [] if isinstance(item, dict)), {})
    duration = info.get("duration")
    if isinstance(duration, bool) or not isinstance(duration, (int, float)):
        duration_out = None
    elif not math.isfinite(duration) or duration <= 0:
        duration_out = None
    else:
        duration_out = round(float(duration), 3)
    title = info.get("title")
    return {"duration": duration_out, "title": title if isinstance(title, str) else None}


def probe_media(url: str) -> dict:
    import yt_dlp

    options = {
        "quiet": True,
        "no_warnings": True,
        "no_color": True,
        "noplaylist": True,
        "skip_download": True,
        "socket_timeout": 20,
        "retries": 1,
        "extractor_retries": 1,
    }
    runtimes = js_runtimes()
    if runtimes:
        options["js_runtimes"] = runtimes
        options["remote_components"] = ["ejs:github"]
    with yt_dlp.YoutubeDL(options) as ydl:
        info = ydl.extract_info(url, download=False) or {}
    return media_facts(info)


RETRYABLE_ERROR_SNIPPETS = (
    "http error 403",
    "http error 416",
    "http error 429",
    "http error 500",
    "http error 502",
    "http error 503",
    "http error 504",
    "timed out",
    "connection reset",
    "incompleteread",
    "remotedisconnected",
    "eof occurred in violation of protocol",
    "unable to download video data",
)


def is_retryable_download_error(exc: BaseException) -> bool:
    if isinstance(exc, (DownloadCancelled, UserError)):
        return False
    if exc.__class__.__name__ == "DownloadCancelled":
        return False
    text = str(exc).lower()
    return any(snippet in text for snippet in RETRYABLE_ERROR_SNIPPETS)


def clear_partial_files(directory: Path) -> None:
    if not directory.is_dir():
        return
    for path in list(directory.rglob("*")):
        if path.is_symlink() or not path.is_file():
            continue
        lower = path.name.lower()
        if lower.endswith((".part", ".ytdl")) or "-frag" in lower:
            try:
                path.unlink()
            except OSError:
                continue


def _clone_opts(opts: dict) -> dict:
    cloned = dict(opts)
    if isinstance(cloned.get("paths"), dict):
        cloned["paths"] = dict(cloned["paths"])
    if isinstance(cloned.get("outtmpl"), dict):
        cloned["outtmpl"] = dict(cloned["outtmpl"])
    if isinstance(cloned.get("postprocessors"), list):
        cloned["postprocessors"] = [
            dict(item) if isinstance(item, dict) else item for item in cloned["postprocessors"]
        ]
    return cloned


def _ytdlp_download(url: str, opts: dict) -> None:
    import yt_dlp

    with yt_dlp.YoutubeDL(opts) as ydl:
        ydl.download([url])


def run_with_retries(
    url: str,
    opts: dict,
    downloader=None,
    cancel_event: threading.Event | None = None,
    retry_delay: float = 0.8,
) -> None:
    run = downloader or _ytdlp_download
    home_raw = (opts.get("paths") or {}).get("home")
    home = Path(home_raw) if isinstance(home_raw, (str, Path)) else None
    max_attempts = 3
    for attempt in range(max_attempts):
        if cancel_event is not None and cancel_event.is_set():
            raise DownloadCancelled()
        try:
            run(url, _clone_opts(opts))
            return
        except Exception as exc:
            if cancel_event is not None and cancel_event.is_set():
                raise DownloadCancelled() from exc
            if attempt >= max_attempts - 1 or not is_retryable_download_error(exc):
                raise
            if attempt == 1 and home is not None:
                clear_partial_files(home)
            wait_seconds = retry_delay * (attempt + 1)
            if cancel_event is not None:
                if cancel_event.wait(wait_seconds):
                    raise DownloadCancelled() from exc
            elif wait_seconds > 0:
                time.sleep(wait_seconds)


def default_runner(url: str, opts: dict) -> None:
    run_with_retries(url, opts)


@dataclass
class Job:
    id: str
    state: str = "queued"
    progress: float = 0
    message: str = "Na fila."
    path: str | None = None
    name: str | None = None
    error: str | None = None
    downloaded: int | None = None
    total: int | None = None
    speed: float | None = None
    url: str | None = None
    quality: str | None = None
    filename: str | None = None
    compress: bool = False
    start_time: float | None = None
    end_time: float | None = None
    hooked_at: float | None = None
    cancel_event: threading.Event = field(default_factory=threading.Event)
    lock: threading.Lock = field(default_factory=threading.Lock)

    def snapshot(self) -> dict:
        with self.lock:
            return {
                "id": self.id,
                "state": self.state,
                "progress": round(self.progress, 1),
                "message": self.message,
                "path": self.path,
                "name": self.name,
                "error": self.error,
                "downloaded": self.downloaded,
                "total": self.total,
                "speed": None if self.speed is None else round(float(self.speed), 1),
                "url": self.url,
                "quality": self.quality,
                "filename": self.filename,
                "compress": self.compress,
                "start_time": self.start_time,
                "end_time": self.end_time,
            }

    def update(self, **fields: object) -> None:
        with self.lock:
            if self.state in {"done", "error", "cancelled"}:
                return
            if self.cancel_event.is_set() and fields.get("state") == "running":
                return
            for key, value in fields.items():
                setattr(self, key, value)


class DownloadManager:
    def __init__(
        self,
        downloads_dir: Path,
        runner=None,
        ffmpeg_ok=None,
        range_factory=None,
        on_settled=None,
        on_start=None,
        state_path: Path | None = None,
    ):
        self.downloads_dir = Path(downloads_dir)
        self._runner = runner or default_runner
        self._ffmpeg_ok = ffmpeg_ok if ffmpeg_ok is not None else (lambda: shutil.which("ffmpeg") is not None)
        self._range_factory = range_factory or default_range_factory
        self._on_settled = on_settled
        self._on_start = on_start
        self._state_path = Path(state_path) if state_path is not None else None
        self.opener = launch_file_manager
        self._jobs: dict[str, Job] = {}
        self._last_job_id: str | None = None
        self._lock = threading.Lock()

    def _persist_job(self, job: Job) -> None:
        if self._state_path is None:
            return
        payload = json.dumps(job.snapshot(), ensure_ascii=False).encode("utf-8")
        tmp_path = self._state_path.with_suffix(f"{self._state_path.suffix}.tmp")
        try:
            self._state_path.parent.mkdir(parents=True, exist_ok=True)
            tmp_path.write_bytes(payload)
            os.replace(tmp_path, self._state_path)
        except OSError:
            pass

    def _load_persisted_job(self) -> dict | None:
        if self._state_path is None or not self._state_path.is_file():
            return None
        try:
            data = json.loads(self._state_path.read_text(encoding="utf-8"))
        except (OSError, UnicodeError, json.JSONDecodeError):
            return None
        if not isinstance(data, dict) or not isinstance(data.get("id"), str):
            return None
        job_id = data["id"]
        if data.get("state") in {"queued", "running", "cancelling"} and job_id not in self._jobs:
            message = "O serviço foi encerrado antes de concluir o download."
            data = dict(data)
            data["state"] = "error"
            data["message"] = message
            data["error"] = message
        return data

    def busy(self) -> bool:
        with self._lock:
            return any(job.state in {"queued", "running", "cancelling"} for job in self._jobs.values())

    def reveal(self, name: str | None = None) -> Path:
        directory = self.downloads_dir.expanduser().resolve()
        directory.mkdir(parents=True, exist_ok=True)
        target = directory
        if isinstance(name, str) and name.strip():
            leaf = Path(name).name
            if leaf and leaf not in {".", ".."} and leaf == name.strip():
                candidate = (directory / leaf).resolve()
                if candidate.parent == directory and candidate.is_file():
                    target = candidate
        self.opener(target)
        return target

    def get(self, job_id: str) -> dict | None:
        job = self._jobs.get(job_id)
        if job is not None:
            return job.snapshot()
        persisted = self._load_persisted_job()
        if persisted is not None and persisted.get("id") == job_id:
            return persisted
        return None

    def library(self) -> dict:
        with self._lock:
            active = next(
                (job.snapshot() for job in self._jobs.values() if job.state in {"queued", "running", "cancelling"}),
                None,
            )
            last_job = self._jobs.get(self._last_job_id) if self._last_job_id else None
        recent = None
        if active is None:
            if last_job is not None:
                recent = last_job.snapshot()
            else:
                recent = self._load_persisted_job()
        return {"active": active, "recent": recent, "files": self.finished_files()}

    def finished_files(self) -> list[dict]:
        directory = self.downloads_dir.expanduser().resolve()
        if not directory.is_dir():
            return []
        allowed = {".mp4", ".mp3", ".zip", ".webm", ".mkv", ".m4a"}
        rows = []
        for path in directory.iterdir():
            if path.is_symlink() or not path.is_file() or path.name.startswith("."):
                continue
            if path.suffix.lower() not in allowed:
                continue
            stat = path.stat()
            rows.append({"name": path.name, "size": stat.st_size, "mtime": int(stat.st_mtime)})
        rows.sort(key=lambda row: (row["mtime"], row["name"]), reverse=True)
        return rows[:30]

    def cancel(self, job_id: str) -> bool:
        job = self._jobs.get(job_id)
        if job is None:
            return False
        job.cancel_event.set()
        with job.lock:
            if job.state in {"queued", "running"}:
                job.state = "cancelling"
                job.message = "Cancelando..."
        return True

    def start(self, request: DownloadRequest) -> dict:
        if not self._ffmpeg_ok():
            raise UserError("FFmpeg não está instalado.")
        if self._runner is default_runner and ytdlp_version() is None:
            raise UserError("Instale as dependências com ./run.sh.")
        if request.quality not in QUALITIES:
            raise UserError("Qualidade desconhecida.")
        with self._lock:
            if any(job.state in {"queued", "running", "cancelling"} for job in self._jobs.values()):
                raise BusyError("Já existe um download em andamento.")
            job = Job(
                id=uuid.uuid4().hex[:12],
                url=request.url,
                quality=request.quality,
                filename=request.filename,
                compress=request.compress,
                start_time=request.start_time,
                end_time=request.end_time,
            )
            self._jobs[job.id] = job
            self._last_job_id = job.id
        self._persist_job(job)
        if self._on_start is not None:
            self._on_start()
        threading.Thread(target=self._worker, args=(job, request), daemon=True).start()
        return job.snapshot()

    def _watch_download(self, job: Job, temporary: Path, tracker: ChildTracker, stop: threading.Event) -> None:
        last_size = None
        last_time = time.monotonic()
        while not stop.wait(0.4):
            if job.cancel_event.is_set():
                tracker.stop()
                return
            size = partial_bytes(temporary)
            now = time.monotonic()
            if size is None:
                continue
            if last_size is not None and now > last_time:
                speed = max(0, size - last_size) / (now - last_time)
            else:
                speed = 0
            last_size = size
            last_time = now
            with job.lock:
                if job.state != "running" or job.message == "Processando...":
                    continue
                if job.hooked_at is not None and now - job.hooked_at < 1.5:
                    continue
            job.update(state="running", message="Baixando...", downloaded=size, speed=speed)

    def _worker(self, job: Job, request: DownloadRequest) -> None:
        temporary = Path(tempfile.mkdtemp(prefix="mde-"))
        tracker = ChildTracker()
        stop_watching = threading.Event()
        watcher = threading.Thread(
            target=self._watch_download,
            args=(job, temporary, tracker, stop_watching),
            daemon=True,
        )
        try:
            job.update(state="running", message="Baixando...", progress=0)
            if job.cancel_event.is_set():
                raise DownloadCancelled()
            watcher.start()
            opts = self._options(request, temporary, job)
            with track_children(tracker):
                if self._runner is default_runner:
                    run_with_retries(request.url, opts, cancel_event=job.cancel_event)
                else:
                    self._runner(request.url, opts)
            if job.cancel_event.is_set():
                raise DownloadCancelled()
            produced = pick_media(temporary, request.quality)
            if request.quality == "audio" and produced.suffix.lower() != ".mp3" and self._runner is default_runner:
                job.update(state="running", progress=100, message="Processando...", speed=None)
                with track_children(tracker):
                    produced = self._extract_mp3(produced, temporary)
            if job.cancel_event.is_set():
                raise DownloadCancelled()
            destination = self._store(produced, request)
            job.update(
                state="done",
                progress=100,
                message="Arquivo salvo.",
                path=str(destination),
                name=destination.name,
                error=None,
            )
        except DownloadCancelled:
            job.update(state="cancelled", message="Download cancelado.", error=None)
        except Exception as exc:
            if job.cancel_event.is_set() or exc.__class__.__name__ == "DownloadCancelled":
                job.update(state="cancelled", message="Download cancelado.", error=None)
            else:
                message = str(exc).strip() or "O download falhou."
                for prefix in ("ERROR:", "WARNING:"):
                    message = message.removeprefix(prefix).strip()
                message = message[:400]
                job.update(state="error", message=message, error=message)
        finally:
            stop_watching.set()
            if job.cancel_event.is_set():
                tracker.stop()
            self._persist_job(job)
            shutil.rmtree(temporary, ignore_errors=True)
            if self._on_settled is not None:
                self._on_settled()

    def _extract_mp3(self, source: Path, temporary: Path) -> Path:
        target = temporary / "converted.mp3"
        result = subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-vn",
                "-i",
                str(source),
                "-codec:a",
                "libmp3lame",
                "-b:a",
                "192k",
                str(target),
            ],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            check=False,
        )
        if result.returncode != 0 or not target.is_file():
            raise UserError("Não foi possível converter o áudio para MP3.")
        return target

    def _store(self, produced: Path, request: DownloadRequest) -> Path:
        if request.compress:
            destination = unique_destination(self.downloads_dir, request.filename, ".zip")
            with zipfile.ZipFile(destination, "w", compression=zipfile.ZIP_DEFLATED) as archive:
                archive.write(produced, arcname=f"{request.filename}{produced.suffix.lower()}")
            return destination
        extension = produced.suffix.lower() or output_extension(request.quality, False)
        destination = unique_destination(self.downloads_dir, request.filename, extension)
        shutil.move(produced, destination)
        return destination

    def _options(self, request: DownloadRequest, temporary: Path, job: Job) -> dict:
        def hook(data: dict) -> None:
            if job.cancel_event.is_set():
                raise DownloadCancelled()
            with job.lock:
                job.hooked_at = time.monotonic()
            status = data.get("status")
            if status == "downloading":
                total = data.get("total_bytes") or data.get("total_bytes_estimate") or 0
                done = data.get("downloaded_bytes") or 0
                progress = (done / total * 100) if total else job.progress
                raw_speed = data.get("speed")
                speed = float(raw_speed) if isinstance(raw_speed, (int, float)) and raw_speed >= 0 else None
                job.update(
                    state="running",
                    progress=progress,
                    message="Baixando...",
                    downloaded=int(done),
                    total=int(total) if total else None,
                    speed=speed,
                )
            elif status == "finished":
                job.update(state="running", progress=100, message="Processando...", speed=None)

        options = {
            "quiet": True,
            "noprogress": True,
            "no_warnings": True,
            "no_color": True,
            "noplaylist": True,
            "retries": 5,
            "fragment_retries": 5,
            "extractor_retries": 3,
            "file_access_retries": 3,
            "paths": {"home": str(temporary)},
            "outtmpl": {"default": "media.%(ext)s"},
            "format": format_selector(request.quality),
            "progress_hooks": [hook],
            "concurrent_fragment_downloads": 1,
        }
        sort_order = format_sort(request.quality)
        if sort_order:
            options["format_sort"] = sort_order
        runtimes = js_runtimes()
        if runtimes:
            options["js_runtimes"] = runtimes
            options["remote_components"] = ["ejs:github"]
        if request.quality == "audio":
            options["keepvideo"] = False
            options["postprocessors"] = [{
                "key": "FFmpegExtractAudio",
                "preferredcodec": "mp3",
                "preferredquality": "192",
                "nopostoverwrites": False,
            }]
            options["final_ext"] = "mp3"
        else:
            options["merge_output_format"] = "mp4"
        start = request.start_time
        end = request.end_time
        if end is not None or (start is not None and start > 0):
            options["download_ranges"] = self._range_factory(0.0 if start is None else start, end)
            # Reencodar só um trecho curto. Um início sem fim faria o FFmpeg
            # reprocessar o vídeo inteiro e o cancelamento não o alcançava.
            if precise_cut(start, end):
                options["force_keyframes_at_cuts"] = True
        return options
