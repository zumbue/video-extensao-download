const SERVICE = "http://127.0.0.1:8734";
const CLIENT = "video-extensao-download";
const NATIVE_HOST = "com.videoextensao.download";
const REPO_RELEASES = "https://api.github.com/repos/zumbue/video-extensao-download/releases/latest";
const UPDATE_CACHE_MS = 5 * 60 * 1000;

const form = document.querySelector("#form");
const urlInput = document.querySelector("#url");
const pageNote = document.querySelector("#page-link");
const filenameInput = document.querySelector("#filename");
const compressInput = document.querySelector("#compress");
const networkNode = document.querySelector("#network");
const qualitiesNode = document.querySelector("#qualities");
const extNode = document.querySelector("#ext");
const serviceNode = document.querySelector("#service");
const updateButton = document.querySelector("#update");
const bannerNode = document.querySelector("#banner");
const progressWrap = document.querySelector("#progress-wrap");
const barNode = document.querySelector("#bar");
const progressLabel = document.querySelector("#progress-label");
const downloadButton = document.querySelector("#download");
const openFolderButton = document.querySelector("#open-folder");
const downloadsToggle = document.querySelector("#downloads-toggle");
const downloadsPanel = document.querySelector("#downloads-panel");
const downloadsLive = document.querySelector("#downloads-live");
const downloadsLiveTitle = document.querySelector("#downloads-live-title");
const downloadsLiveMeta = document.querySelector("#downloads-live-meta");
const downloadsLiveBar = document.querySelector("#downloads-live-bar");
const downloadsList = document.querySelector("#downloads-list");
const downloadsEmpty = document.querySelector("#downloads-empty");
const useTabButton = document.querySelector("#use-tab");
const renameButton = document.querySelector("#rename");
const hintNode = document.querySelector("#hint");
const trimSection = document.querySelector("#trim");
const startInput = document.querySelector("#trim-start");
const endInput = document.querySelector("#trim-end");
const trimBar = document.querySelector("#trim-bar");
const trimFill = document.querySelector("#trim-fill");
const startHandle = document.querySelector("#trim-start-handle");
const endHandle = document.querySelector("#trim-end-handle");
const trimMeta = document.querySelector("#trim-meta");
const trimMetaText = document.querySelector("#trim-meta-text");
const trimSpinner = document.querySelector("#trim-spinner");

const browserApi = globalThis.chrome;
const headers = { "X-Mde-Client": CLIENT };

let catalog = null;
let pageLink = "";
let quality = "best";
let qualityChosen = false;
let autoName = true;
let stamp = null;
let jobId = null;
let pollTimer = null;
let health = null;
let duration = null;
let probeState = "idle";
let probeTimer = null;
let probeSerial = 0;
let probedId = null;
let videoId = null;
let drag = null;
let savedName = "";
let downloadsOpen = false;
let completedFiles = [];
let filesStamp = "";
let liveJob = null;
let sessionOpen = false;
let startingDownload = false;
let cancelling = false;
let finishedOnce = false;
let healthTimer = null;
let idleMark = null;
let wakeGeneration = 0;
let healthInFlight = null;
let updateInfo = { state: "idle", latest: null, available: false };

function storage() {
  return browserApi?.storage?.session;
}

function networkOf(url) {
  if (!catalog) {
    return null;
  }
  return globalThis.MDE.detectNetwork(url, catalog);
}

function suggestedName(url) {
  const network = networkOf(url);
  if (!network) {
    return "";
  }
  if (!stamp) {
    stamp = new Date().toISOString();
  }
  return globalThis.MDE.autoFilename(network.id, new Date(stamp));
}

function syncName() {
  if (!autoName) {
    return;
  }
  filenameInput.value = suggestedName(urlInput.value.trim());
}

function setBanner(kind, text) {
  if (!text) {
    bannerNode.hidden = true;
    bannerNode.textContent = "";
    bannerNode.className = "banner";
    return;
  }
  bannerNode.hidden = false;
  bannerNode.textContent = text;
  bannerNode.className = `banner ${kind}`;
}

function setProgress(value, failed) {
  const amount = Math.max(0, Math.min(100, Number(value) || 0));
  progressWrap.hidden = false;
  progressWrap.classList.toggle("bad", Boolean(failed));
  barNode.style.width = `${amount}%`;
  progressLabel.textContent = `${Math.round(amount)}%`;
}

function hideProgress() {
  progressWrap.hidden = true;
  barNode.style.width = "0";
  progressLabel.textContent = "0%";
  progressWrap.classList.remove("bad");
}

function formatBytes(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0) {
    return "";
  }
  const units = ["B", "KB", "MB", "GB"];
  let size = amount;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  const digits = unit === 0 ? 0 : (size >= 10 ? 1 : 2);
  return `${size.toFixed(digits).replace(".", ",")} ${units[unit]}`;
}

function liveMeta(job) {
  const done = formatBytes(job.downloaded);
  const total = formatBytes(job.total);
  const parts = [];
  if (done && total) {
    parts.push(`${done} de ${total}`);
  } else if (done) {
    parts.push(done);
  }
  if (typeof job.speed === "number" && job.speed >= 0) {
    parts.push(`${formatBytes(job.speed)}/s`);
  } else if (job.state === "running" && job.message !== "Processando...") {
    parts.push("medindo a rede…");
  }
  return parts.join(" · ");
}

function trackLive(job) {
  if (job && (job.state === "queued" || job.state === "running" || job.state === "cancelling")) {
    liveJob = job;
    return;
  }
  liveJob = null;
}

function renderDownloads() {
  const active = Boolean(liveJob && (liveJob.state === "queued" || liveJob.state === "running" || liveJob.state === "cancelling"));
  downloadsToggle.classList.toggle("live", active || Boolean(jobId) || startingDownload);
  downloadsToggle.setAttribute("aria-expanded", String(downloadsOpen));
  downloadsPanel.hidden = !downloadsOpen;
  if (!downloadsOpen) {
    return;
  }
  downloadsLive.hidden = !active;
  if (active) {
    if (liveJob.state === "cancelling") {
      downloadsLiveTitle.textContent = "Cancelando...";
    } else if (liveJob.message === "Processando...") {
      downloadsLiveTitle.textContent = "Processando...";
    } else {
      downloadsLiveTitle.textContent = "Baixando";
    }
    downloadsLiveMeta.textContent = liveMeta(liveJob);
    const amount = Math.max(0, Math.min(100, Number(liveJob.progress) || 0));
    downloadsLiveBar.style.width = `${amount}%`;
  }
  const stamp = completedFiles.map((file) => `${file.name}:${file.size}`).join("\n");
  if (stamp !== filesStamp) {
    filesStamp = stamp;
    downloadsList.replaceChildren();
    for (const file of completedFiles) {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "file";
      const name = document.createElement("span");
      name.textContent = file.name;
      const meta = document.createElement("small");
      meta.textContent = formatBytes(file.size);
      button.append(name, meta);
      button.addEventListener("click", () => revealFile(file.name));
      item.append(button);
      downloadsList.append(item);
    }
  }
  downloadsEmpty.hidden = completedFiles.length > 0;
  if (!completedFiles.length && downloadsEmpty.textContent === "") {
    downloadsEmpty.textContent = "Nenhum arquivo ainda.";
  }
}

async function refreshDownloads() {
  const response = await fetch(`${SERVICE}/downloads`, { headers });
  if (!response.ok) {
    throw new Error(await readError(response));
  }
  const payload = await response.json();
  completedFiles = Array.isArray(payload.files) ? payload.files : [];
  filesStamp = "";
  const active = payload.active;
  if (active && (active.state === "queued" || active.state === "running" || active.state === "cancelling")) {
    liveJob = active;
    if (!jobId) {
      applyRequestToForm(active);
      jobId = active.id;
      cancelling = active.state === "cancelling";
      downloadsOpen = true;
      applyJob(active);
      scheduleNextPoll();
    }
  }
  downloadsEmpty.textContent = "Nenhum arquivo ainda.";
  render();
}

async function revealFile(name) {
  openFolderButton.disabled = true;
  try {
    if (!health?.ok || health.resting || health.idle) {
      await wakeService();
    }
    if (!health?.ok) {
      throw new Error("O serviço não iniciou. Abra Instalar de novo.");
    }
    const body = {};
    if (name) {
      body.name = name;
    } else if (savedName) {
      body.name = savedName;
    }
    const response = await fetch(`${SERVICE}/folder`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      throw new Error(await readError(response));
    }
  } catch (error) {
    setBanner("bad", error.message || "Não foi possível abrir a pasta.");
  }
  render();
}

function youtubeVideoId(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  if (host === "youtu.be") {
    return parsed.pathname.split("/").filter(Boolean)[0] || null;
  }
  const youtube = host === "youtube.com" || host.endsWith(".youtube.com")
    || host === "youtube-nocookie.com" || host.endsWith(".youtube-nocookie.com");
  if (!youtube) {
    return null;
  }
  if (parsed.searchParams.get("v")) {
    return parsed.searchParams.get("v");
  }
  const parts = parsed.pathname.split("/").filter(Boolean);
  if (["shorts", "embed", "live", "v"].includes(parts[0]) && parts[1]) {
    return parts[1];
  }
  return null;
}

function readTrim() {
  let start = null;
  let end = null;
  let startError = "";
  let endError = "";
  try {
    start = globalThis.MDE.parseTime(startInput.value);
  } catch (error) {
    startError = error.message;
  }
  try {
    end = globalThis.MDE.parseTime(endInput.value);
  } catch (error) {
    endError = error.message;
  }
  let error = startError || endError;
  if (!error && start !== null && end !== null && end <= start) {
    error = "O fim precisa ser depois do início.";
  }
  if (!error && duration && start !== null && start > duration) {
    error = "O início passa da duração do vídeo.";
  }
  if (!error && duration && end !== null && end > duration + 0.001) {
    error = "O fim passa da duração do vídeo.";
  }
  return { start, end, error, startError, endError };
}

function activeTrim() {
  const network = networkOf(urlInput.value.trim());
  if (!network || network.id !== "youtube") {
    return { start: null, end: null, error: "", startError: "", endError: "" };
  }
  return readTrim();
}

function probeMessage() {
  const whole = quality === "audio" ? "Vazio baixa o áudio inteiro." : "Vazio baixa o vídeo inteiro.";
  if (probeState === "loading") {
    return "Medindo a duração…";
  }
  if (duration) {
    return `Duração ${globalThis.MDE.formatTime(duration)}. ${whole}`;
  }
  if (probeState === "unknown" || probeState === "offline") {
    return `Digite o início e o fim. ${whole}`;
  }
  return whole;
}

function placeHandles(start, end) {
  const max = duration || 1;
  const startRatio = Math.min(1, Math.max(0, start / max));
  const endRatio = Math.min(1, Math.max(startRatio, end / max));
  startHandle.style.left = `${startRatio * 100}%`;
  endHandle.style.left = `${endRatio * 100}%`;
  trimFill.style.left = `${startRatio * 100}%`;
  trimFill.style.width = `${(endRatio - startRatio) * 100}%`;
  for (const [handle, value] of [[startHandle, start], [endHandle, end]]) {
    handle.setAttribute("aria-valuemin", "0");
    handle.setAttribute("aria-valuemax", String(max));
    handle.setAttribute("aria-valuenow", String(value));
    handle.setAttribute("aria-valuetext", globalThis.MDE.formatTime(value));
  }
}

function renderTrim(network, trim) {
  const youtube = Boolean(network && network.id === "youtube");
  trimSection.hidden = !youtube;
  if (!youtube) {
    return;
  }
  const orderError = Boolean(trim.error && !trim.startError && !trim.endError);
  startInput.classList.toggle("bad", Boolean(trim.startError) || orderError);
  endInput.classList.toggle("bad", Boolean(trim.endError) || orderError);
  startInput.setAttribute("aria-invalid", String(Boolean(trim.startError) || orderError));
  endInput.setAttribute("aria-invalid", String(Boolean(trim.endError) || orderError));
  endInput.placeholder = duration ? globalThis.MDE.formatTime(duration) : "fim";
  const showBar = Boolean(duration) && probeState === "ready";
  trimBar.hidden = !showBar;
  if (showBar && !trim.error) {
    placeHandles(trim.start ?? 0, trim.end ?? duration);
  }
  const loading = probeState === "loading" && !trim.error;
  trimSpinner.hidden = !loading;
  trimMetaText.textContent = trim.error || probeMessage();
  trimMeta.classList.toggle("bad", Boolean(trim.error));
}

function render() {
  const url = urlInput.value.trim();
  const network = networkOf(url);
  extNode.textContent = globalThis.MDE.outputExtension(quality, compressInput.checked);

  if (!url) {
    networkNode.textContent = "Aguardando link";
    networkNode.className = "chip";
  } else if (!network) {
    networkNode.textContent = "Link inválido";
    networkNode.className = "chip bad";
  } else if (network.id === "outra") {
    networkNode.textContent = "Outra rede";
    networkNode.className = "chip other";
  } else {
    networkNode.textContent = network.label;
    networkNode.className = "chip known";
  }

  const trim = activeTrim();
  renderTrim(network, trim);
  const nameReady = globalThis.MDE.sanitizeFilename(filenameInput.value) !== "midia" || filenameInput.value.trim() !== "";
  const blocked = Boolean(health?.ok && !health.resting && (!health.ffmpeg || !health.ytdlp));
  const canDownload = Boolean(network && filenameInput.value.trim() && nameReady && !trim.error && !blocked);
  const busyJob = Boolean(jobId) || startingDownload;
  downloadButton.disabled = cancelling || startingDownload || (jobId ? false : !canDownload);
  downloadButton.textContent = startingDownload
    ? "Iniciando..."
    : (cancelling ? "Cancelando..." : (jobId ? "Cancelar" : "Baixar"));
  downloadButton.classList.toggle("danger", Boolean(jobId));
  openFolderButton.disabled = !(health?.ok || health?.resting || savedName);

  for (const field of [urlInput, filenameInput, compressInput, useTabButton, renameButton, startInput, endInput, startHandle, endHandle]) {
    field.disabled = busyJob;
  }
  for (const button of qualitiesNode.querySelectorAll("button")) {
    button.disabled = busyJob;
    button.setAttribute("aria-pressed", String(button.dataset.quality === quality));
  }

  if (health?.resting) {
    serviceNode.textContent = "encerrado";
    serviceNode.className = "service";
    hintNode.textContent = "Serviço encerrado. Cole outro link para baixar de novo.";
  } else if (health?.idle) {
    serviceNode.textContent = "em espera";
    serviceNode.className = "service";
    hintNode.textContent = "Cole um link para iniciar. O serviço encerra depois do download.";
  } else if (!health) {
    serviceNode.textContent = sessionOpen ? "iniciando" : "em espera";
    serviceNode.className = "service";
    hintNode.textContent = sessionOpen ? "Iniciando o serviço local." : "Cole um link para iniciar. O serviço encerra depois do download.";
  } else if (!health.ok) {
    serviceNode.textContent = "offline";
    serviceNode.className = "service off";
    hintNode.textContent = "Serviço desligado. Abra Instalar de novo.";
  } else if (!health.ffmpeg) {
    serviceNode.textContent = "sem ffmpeg";
    serviceNode.className = "service off";
    hintNode.textContent = "Instale o FFmpeg para converter o vídeo.";
  } else if (!health.ytdlp) {
    serviceNode.textContent = "sem yt-dlp";
    serviceNode.className = "service off";
    hintNode.textContent = "Abra Instalar de novo para instalar o yt-dlp.";
  } else {
    serviceNode.textContent = "no ar";
    serviceNode.className = "service on";
    const runtime = health.js_runtime ? `Runtime ${health.js_runtime}.` : "Sem Node ou Deno: o YouTube pode falhar.";
    const dest = onWindows() ? "Downloads\\Mídia baixada" : "~/Downloads/Mídia baixada";
    hintNode.textContent = `Salva em ${dest}. ${runtime}`;
  }
  renderUpdate();
  renderDownloads();
}

function knownQuality(value) {
  return Boolean(catalog?.qualities?.some((item) => item.id === value));
}

function applyAutoQuality(url) {
  if (qualityChosen) {
    return;
  }
  quality = globalThis.MDE.isAudioUrl(url) ? "audio" : "best";
}

function selectQuality(next) {
  if (!knownQuality(next)) {
    return;
  }
  quality = next;
  qualityChosen = true;
  const session = storage();
  if (session) {
    session.set({ pendingQuality: { quality: next, at: Date.now() } }).catch(() => {});
  }
  render();
  saveDraft();
}

function buildQualities() {
  qualitiesNode.replaceChildren();
  for (const item of catalog.qualities) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "choice";
    button.dataset.quality = item.id;
    button.textContent = item.label;
    button.setAttribute("aria-pressed", String(item.id === quality));
    button.addEventListener("click", () => selectQuality(item.id));
    qualitiesNode.append(button);
  }
}

function saveDraft() {
  // O link e o vídeo anterior ficam só enquanto este popup está aberto.
}

function markPageLink(url) {
  pageLink = url;
  pageNote.hidden = urlInput.value.trim() !== url;
}

function fillUrl(url) {
  urlInput.value = url;
  stamp = new Date().toISOString();
  autoName = true;
  applyAutoQuality(url);
  startInput.value = "";
  endInput.value = "";
  const hinted = globalThis.MDE.youtubeStart(url);
  if (hinted) {
    startInput.value = globalThis.MDE.formatTime(hinted);
  }
}

function isKnownVideo(url) {
  const network = networkOf(url);
  return Boolean(network && network.id !== "outra");
}

async function currentPageUrl() {
  if (!browserApi?.tabs) {
    return "";
  }
  const [tab] = await browserApi.tabs.query({ active: true, currentWindow: true });
  const url = tab?.url || "";
  return /^https?:/i.test(url) ? url : "";
}

async function loadInitialUrl() {
  const session = storage();
  const stored = session ? await session.get(["pendingUrl", "pendingQuality"]) : {};
  if (session) {
    await session.remove(["draft", "pendingUrl"]);
  }
  const savedQuality = stored.pendingQuality;
  if (savedQuality && knownQuality(savedQuality.quality) && Date.now() - Number(savedQuality.at || 0) < 5 * 60 * 1000) {
    quality = savedQuality.quality;
    qualityChosen = true;
  }
  if (stored.pendingUrl && /^https?:/i.test(stored.pendingUrl)) {
    fillUrl(stored.pendingUrl);
    return "pending";
  }
  const params = new URLSearchParams(location.search);
  if (params.get("url")) {
    urlInput.value = params.get("url");
    if (knownQuality(params.get("quality"))) {
      quality = params.get("quality");
      qualityChosen = true;
    } else {
      applyAutoQuality(urlInput.value);
    }
    compressInput.checked = params.get("compress") === "1";
    if (params.get("start")) {
      startInput.value = params.get("start");
    } else {
      const hinted = globalThis.MDE.youtubeStart(urlInput.value.trim());
      if (hinted) {
        startInput.value = globalThis.MDE.formatTime(hinted);
      }
    }
    if (params.get("end")) {
      endInput.value = params.get("end");
    }
    return "query";
  }
  const pageUrl = await currentPageUrl();
  if (pageUrl && isKnownVideo(pageUrl)) {
    fillUrl(pageUrl);
    markPageLink(pageUrl);
    return "tab";
  }
  return "empty";
}

function isExtension() {
  return Boolean(browserApi?.runtime?.id);
}

function onWindows() {
  return /Windows/i.test(navigator.userAgent || "");
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nativeRuntime() {
  if (browserApi?.runtime?.sendNativeMessage) {
    return browserApi.runtime;
  }
  if (globalThis.browser?.runtime?.sendNativeMessage) {
    return globalThis.browser.runtime;
  }
  return null;
}

async function askWindowsToStart() {
  const runtime = nativeRuntime();
  if (!onWindows() || !runtime) {
    return false;
  }
  try {
    const reply = await runtime.sendNativeMessage(NATIVE_HOST, { start: true });
    return reply?.ok !== false;
  } catch {
    return false;
  }
}

function stopHealthLoop() {
  if (healthTimer) {
    clearInterval(healthTimer);
    healthTimer = null;
  }
}

function armLocalIdle(seconds) {
  clearTimeout(idleMark);
  if (!seconds || jobId || startingDownload) {
    return;
  }
  const generation = wakeGeneration;
  idleMark = setTimeout(() => {
    if (generation !== wakeGeneration || jobId || startingDownload) {
      return;
    }
    stopHealthLoop();
    sessionOpen = false;
    health = finishedOnce
      ? { resting: true, ok: true, ffmpeg: true, ytdlp: true }
      : { idle: true };
    render();
  }, Math.max(1, seconds - 1) * 1000);
}

function wakeService() {
  wakeGeneration += 1;
  sessionOpen = true;
  if (!health?.ok || health.idle || health.resting) {
    health = null;
    serviceNode.textContent = "iniciando";
    serviceNode.className = "service";
    hintNode.textContent = "Iniciando o serviço local.";
  }
  if (!healthInFlight) {
    healthInFlight = checkHealth().finally(() => {
      healthInFlight = null;
      if (health?.ok && !health.idle_exit && !healthTimer) {
        healthTimer = setInterval(checkHealth, 3000);
      }
    });
  }
  return healthInFlight;
}

async function checkHealth() {
  const wakeWindows = onWindows() && !health?.ok;
  let attempts = wakeWindows ? 81 : 1;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(`${SERVICE}/health`, {
        headers,
        signal: AbortSignal.timeout(wakeWindows ? 2000 : 20000),
      });
      health = response.ok ? await response.json() : { ok: false };
    } catch {
      health = { ok: false };
    }
    if (health?.ok) {
      break;
    }
    if (wakeWindows && attempt === 0) {
      const asked = await askWindowsToStart();
      if (!asked) {
        attempts = attempt + 3;
      }
    }
    if (attempt === attempts - 1) {
      break;
    }
    await delay(250);
  }
  if (health?.idle_exit && !jobId && !startingDownload) {
    armLocalIdle(health.idle_seconds);
  }
  if (health?.ok && health.ffmpeg && health.ytdlp && probeState === "offline") {
    scheduleProbe();
  }
  syncUpdateAvailability();
  render();
}

function localVersion() {
  const rawManifest = browserApi?.runtime?.getManifest?.()?.version
    || globalThis.browser?.runtime?.getManifest?.()?.version;
  const manifestVer = globalThis.MDE.normalizeVersion(rawManifest);
  const hostVer = globalThis.MDE.normalizeVersion(health?.version);
  if (manifestVer && hostVer) {
    return globalThis.MDE.isNewerVersion(manifestVer, hostVer) ? hostVer : manifestVer;
  }
  return manifestVer || hostVer || null;
}

function syncUpdateAvailability() {
  const current = localVersion();
  updateInfo.available = Boolean(
    updateInfo.latest && current && globalThis.MDE.isNewerVersion(updateInfo.latest, current),
  );
}

function renderUpdate() {
  if (!updateButton) {
    return;
  }
  const current = localVersion();
  const busy = Boolean(jobId) || startingDownload || updateInfo.state === "checking" || updateInfo.state === "updating";
  updateButton.disabled = busy;
  updateButton.classList.toggle("available", Boolean(updateInfo.available));
  if (updateInfo.state === "updating") {
    updateButton.textContent = "atualizando…";
    updateButton.title = "Baixando e aplicando a nova versão…";
  } else if (updateInfo.state === "checking") {
    updateButton.textContent = "verificando…";
    updateButton.title = "Consultando o repositório no GitHub…";
  } else if (updateInfo.available && updateInfo.latest) {
    updateButton.textContent = "atualizar";
    updateButton.title = `Nova versão ${updateInfo.latest} disponível — clique para atualizar`;
  } else {
    updateButton.textContent = "atualizar";
    updateButton.title = current
      ? `Atualizado (v${current}) — clique para verificar`
      : "Verificar atualizações no GitHub";
  }
}

function reloadExtension() {
  if (browserApi?.runtime?.reload) {
    browserApi.runtime.reload();
    return;
  }
  if (globalThis.browser?.runtime?.reload) {
    globalThis.browser.runtime.reload();
    return;
  }
  if (!isExtension()) {
    location.reload();
  }
}

async function checkRemoteUpdate(force = false) {
  const session = storage();
  if (!force && session) {
    try {
      const stored = await session.get(["updateCache"]);
      const cached = stored?.updateCache;
      if (cached?.latest && Date.now() - Number(cached.checkedAt || 0) < UPDATE_CACHE_MS) {
        updateInfo.latest = cached.latest;
        syncUpdateAvailability();
        render();
        return;
      }
    } catch {
    }
  }
  let latest = null;
  try {
    const response = await fetch(REPO_RELEASES, {
      headers: { Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(8000),
    });
    if (response.ok) {
      const data = await response.json();
      latest = globalThis.MDE.normalizeVersion(data?.tag_name);
    }
  } catch {
  }
  if (!latest && health?.ok && !health.idle && !health.resting) {
    try {
      const response = await fetch(`${SERVICE}/update`, {
        headers,
        signal: AbortSignal.timeout(8000),
      });
      if (response.ok) {
        const data = await response.json();
        latest = globalThis.MDE.normalizeVersion(data?.latest);
      }
    } catch {
    }
  }
  if (latest) {
    updateInfo.latest = latest;
    if (session) {
      session.set({ updateCache: { latest, checkedAt: Date.now() } }).catch(() => {});
    }
  }
  syncUpdateAvailability();
  render();
}

async function performUpdate() {
  updateInfo.state = "updating";
  setBanner("", "");
  render();
  try {
    if (!health?.ok || health.resting || health.idle) {
      await wakeService();
    }
    if (!health?.ok) {
      throw new Error("O serviço local não iniciou. Abra o Instalar uma vez para ativar.");
    }
    clearTimeout(idleMark);
    const response = await fetch(`${SERVICE}/update`, {
      method: "POST",
      headers,
    });
    if (!response.ok) {
      throw new Error(await readError(response));
    }
    const result = await response.json();
    const nextVersion = globalThis.MDE.normalizeVersion(result.version || result.latest) || updateInfo.latest;
    updateInfo.state = "idle";
    updateInfo.latest = nextVersion;
    updateInfo.available = false;
    const session = storage();
    if (session && nextVersion) {
      session.set({ updateCache: { latest: nextVersion, checkedAt: Date.now() } }).catch(() => {});
    }
    render();
    if (result.updated) {
      setBanner("ok", `Atualizado para a versão ${result.version}! Recarregando…`);
      await delay(550);
      health = null;
      await checkHealth();
      await delay(550);
      reloadExtension();
    } else {
      setBanner("ok", `Já está na versão mais recente (${result.version}).`);
    }
  } catch (error) {
    updateInfo.state = "idle";
    syncUpdateAvailability();
    setBanner("bad", error.message || "Não foi possível atualizar.");
    render();
  }
}

async function onUpdateClick() {
  if (jobId || startingDownload || updateInfo.state === "updating" || updateInfo.state === "checking") {
    return;
  }
  if (!updateInfo.available) {
    updateInfo.state = "checking";
    setBanner("", "");
    render();
    await checkRemoteUpdate(true);
    updateInfo.state = "idle";
    render();
    if (!updateInfo.available) {
      const current = localVersion();
      setBanner("ok", current ? `Já está atualizado na versão ${current}.` : "Já está atualizado.");
      return;
    }
  }
  await performUpdate();
}

async function readError(response) {
  try {
    const payload = await response.json();
    return payload.error || "O serviço recusou o pedido.";
  } catch {
    return "O serviço recusou o pedido.";
  }
}

function ackBackgroundDownload(ackJobId = null) {
  if (!isExtension() || !browserApi?.runtime?.sendMessage) {
    return;
  }
  try {
    const p = browserApi.runtime.sendMessage({ type: "mde:ack-download", jobId: ackJobId });
    if (p?.catch) {
      p.catch(() => {});
    }
  } catch {
  }
}

function resumeBackgroundMonitor(targetJobId, req = null) {
  if (!isExtension() || !browserApi?.runtime?.sendMessage || !targetJobId) {
    return;
  }
  try {
    const p = browserApi.runtime.sendMessage({
      type: "mde:resume-monitor",
      jobId: targetJobId,
      request: req,
    });
    if (p?.catch) {
      p.catch(() => {});
    }
  } catch {
  }
}

function applyRequestToForm(req) {
  if (!req || typeof req !== "object") {
    return;
  }
  if (typeof req.url === "string" && req.url.trim()) {
    urlInput.value = req.url.trim();
    videoId = youtubeVideoId(urlInput.value);
    pageNote.hidden = !pageLink || urlInput.value !== pageLink;
  }
  if (req.quality && knownQuality(req.quality)) {
    quality = req.quality;
    qualityChosen = true;
  }
  if (typeof req.filename === "string" && req.filename.trim()) {
    filenameInput.value = req.filename.trim();
    autoName = false;
  }
  if (typeof req.compress === "boolean") {
    compressInput.checked = req.compress;
  }
  startInput.value = typeof req.start_time === "number" ? globalThis.MDE.formatTime(req.start_time) : "";
  endInput.value = typeof req.end_time === "number" ? globalThis.MDE.formatTime(req.end_time) : "";
}

function noteFinished() {
  finishedOnce = true;
  clearTimeout(idleMark);
  if (health?.idle_exit) {
    stopHealthLoop();
    armLocalIdle(health.settled_seconds || 30);
  }
}

function applyJob(job) {
  trackLive(job);
  if (job.state === "cancelling" || (cancelling && (job.state === "queued" || job.state === "running"))) {
    cancelling = true;
    clearTimeout(idleMark);
    setBanner("bad", "Cancelando...");
    setProgress(job.progress || 8, false);
    progressLabel.textContent = "Cancelando...";
    render();
    return;
  }
  if (job.state === "done") {
    startingDownload = false;
    cancelling = false;
    jobId = null;
    hideProgress();
    savedName = job.name || savedName;
    setBanner("ok", `Salvo: ${job.name}`);
    ackBackgroundDownload(job.id);
    noteFinished();
    render();
    saveDraft();
    if (downloadsOpen) {
      refreshDownloads().catch(() => {});
    }
    return;
  }
  if (job.state === "error") {
    startingDownload = false;
    cancelling = false;
    jobId = null;
    setProgress(job.progress || 0, true);
    setBanner("bad", job.error || "O download falhou.");
    ackBackgroundDownload(job.id);
    noteFinished();
    render();
    saveDraft();
    return;
  }
  if (job.state === "cancelled") {
    startingDownload = false;
    cancelling = false;
    jobId = null;
    hideProgress();
    setBanner("bad", "Download cancelado.");
    ackBackgroundDownload(job.id);
    noteFinished();
    render();
    saveDraft();
    return;
  }
  startingDownload = false;
  clearTimeout(idleMark);
  setBanner("", "");
  const amount = job.progress || (job.state === "running" ? 8 : 0);
  setProgress(amount, false);
  progressLabel.textContent = job.progress ? `${Math.round(job.progress)}%` : "...";
  render();
}

function scheduleNextPoll() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(poll, 400);
}

async function poll() {
  clearTimeout(pollTimer);
  if (!jobId) {
    return;
  }
  try {
    const response = await fetch(`${SERVICE}/jobs/${jobId}`, { headers });
    if (response.status === 404) {
      throw new Error("O serviço já encerrou este download. Se o arquivo foi salvo, use Abrir pasta.");
    }
    if (!response.ok) {
      throw new Error(await readError(response));
    }
    const job = await response.json();
    applyJob(job);
    if (job.state === "queued" || job.state === "running" || job.state === "cancelling") {
      scheduleNextPoll();
    }
  } catch (error) {
    cancelling = false;
    setBanner("bad", error.message || "Sem resposta do serviço.");
    jobId = null;
    render();
    saveDraft();
  }
}

async function startDownload() {
  if (startingDownload || jobId) {
    return;
  }
  setBanner("", "");
  const url = urlInput.value.trim();
  const network = networkOf(url);
  if (!network) {
    setBanner("bad", "Cole um link http ou https.");
    return;
  }
  const trim = activeTrim();
  if (trim.error) {
    setBanner("bad", trim.error);
    render();
    return;
  }
  if (/\.(mp3|m4a|opus|ogg)$/i.test(filenameInput.value.trim())) {
    quality = "audio";
    qualityChosen = true;
  }
  const filename = globalThis.MDE.sanitizeFilename(filenameInput.value);
  filenameInput.value = filename;
  const requestPayload = {
    url,
    quality,
    filename,
    compress: compressInput.checked,
    start_time: network.id === "youtube" ? trim.start : null,
    end_time: network.id === "youtube" ? trim.end : null,
  };

  if (isExtension() && browserApi?.runtime?.sendMessage) {
    clearTimeout(idleMark);
    clearTimeout(probeTimer);
    sessionOpen = true;
    startingDownload = true;
    setProgress(4, false);
    progressLabel.textContent = "Iniciando...";
    render();
    try {
      const reply = await browserApi.runtime.sendMessage({
        type: "mde:start-download",
        request: requestPayload,
      });
      startingDownload = false;
      if (reply?.health) {
        health = reply.health;
      }
      if (!reply?.ok || !reply?.job) {
        hideProgress();
        ackBackgroundDownload(null);
        setBanner("bad", reply?.error || "Não foi possível começar o download.");
        render();
        return;
      }
      jobId = reply.job.id;
      downloadsOpen = true;
      applyJob(reply.job);
      scheduleNextPoll();
      refreshDownloads().catch(() => {});
    } catch (error) {
      startingDownload = false;
      hideProgress();
      setBanner("bad", error.message || "Não foi possível começar o download.");
      render();
    }
    return;
  }

  if (!health?.ok || health.resting || health.idle) {
    serviceNode.textContent = "iniciando";
    serviceNode.className = "service";
    hintNode.textContent = "Iniciando o serviço local.";
    await wakeService();
    if (!health?.ok) {
      setBanner("bad", "O serviço não iniciou. Abra Instalar de novo.");
      render();
      return;
    }
  }
  if (!health.ffmpeg) {
    setBanner("bad", "Instale o FFmpeg para converter o vídeo.");
    render();
    return;
  }
  if (!health.ytdlp) {
    setBanner("bad", "Abra Instalar de novo para instalar o yt-dlp.");
    render();
    return;
  }
  clearTimeout(idleMark);
  downloadButton.disabled = true;
  try {
    const response = await fetch(`${SERVICE}/download`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(requestPayload),
      keepalive: true,
    });
    if (!response.ok) {
      throw new Error(await readError(response));
    }
    const job = await response.json();
    const session = storage();
    if (session) {
      session.remove(["pendingQuality"]).catch(() => {});
    }
    jobId = job.id;
    downloadsOpen = true;
    await saveDraft();
    applyJob(job);
    scheduleNextPoll();
    refreshDownloads().catch(() => {});
  } catch (error) {
    setBanner("bad", error.message || "Não foi possível começar o download.");
    render();
  }
}

async function cancelDownload() {
  if (!jobId || cancelling) {
    return;
  }
  cancelling = true;
  setBanner("bad", "Cancelando...");
  progressLabel.textContent = "Cancelando...";
  render();
  try {
    if (isExtension() && browserApi?.runtime?.sendMessage) {
      const reply = await browserApi.runtime.sendMessage({
        type: "mde:cancel-download",
        jobId,
      });
      if (!reply?.ok) {
        throw new Error(reply?.error || "Não foi possível cancelar.");
      }
      if (reply.job) {
        applyJob(reply.job);
      }
      return;
    }
    const response = await fetch(`${SERVICE}/jobs/${jobId}/cancel`, {
      method: "POST",
      headers,
      keepalive: true,
    });
    if (!response.ok) {
      throw new Error(await readError(response));
    }
    applyJob(await response.json());
  } catch (error) {
    cancelling = false;
    setBanner("bad", error.message || "Não foi possível cancelar.");
    render();
  }
}

openFolderButton.addEventListener("click", () => revealFile(""));

downloadsToggle.addEventListener("click", async () => {
  downloadsOpen = !downloadsOpen;
  renderDownloads();
  if (!downloadsOpen) {
    return;
  }
  try {
    if (!health?.ok || health.resting || health.idle) {
      await wakeService();
    }
    if (!health?.ok) {
      throw new Error("O serviço não iniciou. Abra Instalar de novo.");
    }
    downloadsEmpty.textContent = "Nenhum arquivo ainda.";
    await refreshDownloads();
  } catch (error) {
    downloadsEmpty.hidden = false;
    downloadsEmpty.textContent = error.message || "Não foi possível ler os downloads.";
  }
});

form.addEventListener("submit", (event) => {
  event.preventDefault();
  if (startingDownload) {
    return;
  }
  if (jobId) {
    cancelDownload();
    return;
  }
  startDownload();
});

urlInput.addEventListener("input", () => {
  const trimmedUrl = urlInput.value.trim();
  if (!networkOf(trimmedUrl)) {
    stamp = null;
  }
  applyAutoQuality(trimmedUrl);
  noteUrlChange();
  syncName();
  pageNote.hidden = !pageLink || trimmedUrl !== pageLink;
  setBanner("", "");
  if (/^https?:\/\//i.test(trimmedUrl)) {
    wakeService();
  }
  scheduleProbe();
  render();
  saveDraft();
});

filenameInput.addEventListener("input", () => {
  const typed = filenameInput.value.trim();
  autoName = typed === suggestedName(urlInput.value.trim());
  if (/\.(mp3|m4a|opus|ogg)$/i.test(typed)) {
    quality = "audio";
    qualityChosen = true;
  }
  setBanner("", "");
  render();
  saveDraft();
});

compressInput.addEventListener("change", () => {
  render();
  saveDraft();
});

renameButton.addEventListener("click", () => {
  stamp = new Date().toISOString();
  autoName = true;
  syncName();
  render();
  saveDraft();
});

useTabButton.addEventListener("click", async () => {
  if (!browserApi?.tabs) {
    return;
  }
  const [tab] = await browserApi.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url || !/^https?:/i.test(tab.url)) {
    setBanner("bad", "A aba atual não tem um link http ou https.");
    return;
  }
  urlInput.value = tab.url;
  stamp = new Date().toISOString();
  autoName = true;
  applyAutoQuality(tab.url);
  markPageLink(tab.url);
  noteUrlChange();
  syncName();
  setBanner("", "");
  wakeService();
  scheduleProbe();
  render();
  saveDraft();
});

if (!browserApi?.tabs) {
  useTabButton.hidden = true;
}

if (!browserApi?.runtime?.id) {
  document.body.classList.add("page");
}

function noteUrlChange() {
  const next = youtubeVideoId(urlInput.value.trim());
  if (!next || next === videoId) {
    if (next) {
      videoId = next;
    }
    return;
  }
  videoId = next;
  startInput.value = "";
  endInput.value = "";
  const hinted = globalThis.MDE.youtubeStart(urlInput.value.trim());
  if (hinted) {
    startInput.value = globalThis.MDE.formatTime(hinted);
  }
}

function scheduleProbe() {
  if (jobId || startingDownload) {
    clearTimeout(probeTimer);
    probeSerial += 1;
    probeState = "idle";
    return;
  }
  const url = urlInput.value.trim();
  const network = networkOf(url);
  const id = youtubeVideoId(url);
  if (!network || network.id !== "youtube") {
    clearTimeout(probeTimer);
    probeSerial += 1;
    duration = null;
    probeState = "idle";
    probedId = null;
    return;
  }
  if (id && id === probedId && (probeState === "ready" || probeState === "unknown")) {
    return;
  }
  if (!sessionOpen) {
    clearTimeout(probeTimer);
    probeSerial += 1;
    probeState = "idle";
    return;
  }
  clearTimeout(probeTimer);
  probeState = "loading";
  duration = null;
  const serial = ++probeSerial;
  probeTimer = setTimeout(() => requestProbe(url, id, serial), 500);
}

async function requestProbe(url, id, serial) {
  try {
    const response = await fetch(`${SERVICE}/probe`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    if (serial !== probeSerial) {
      return;
    }
    if (!response.ok) {
      duration = null;
      probeState = "offline";
    } else {
      const payload = await response.json();
      if (serial !== probeSerial) {
        return;
      }
      duration = typeof payload.duration === "number" && payload.duration > 0 ? payload.duration : null;
      probeState = duration ? "ready" : "unknown";
      probedId = id;
    }
  } catch {
    if (serial !== probeSerial) {
      return;
    }
    duration = null;
    probeState = "offline";
  }
  render();
}

function onTrimBlur(input) {
  try {
    const parsed = globalThis.MDE.parseTime(input.value);
    if (parsed !== null) {
      input.value = globalThis.MDE.formatTime(parsed);
    }
  } catch {
    // O texto inválido fica na tela para ser corrigido.
  }
  render();
  saveDraft();
}

function snapTime(value) {
  return Math.round(value * 100) / 100;
}

function pointerTime(event) {
  const rect = trimBar.getBoundingClientRect();
  const ratio = rect.width ? (event.clientX - rect.left) / rect.width : 0;
  return snapTime(Math.min(1, Math.max(0, ratio)) * duration);
}

function edgeTime(kind) {
  const read = readTrim();
  if (read.error) {
    return kind === "start" ? 0 : duration;
  }
  if (kind === "start") {
    return read.start ?? 0;
  }
  return read.end ?? duration;
}

function moveHandle(which, value) {
  if (!duration || jobId) {
    return;
  }
  const gap = duration > 0.02 ? 0.01 : duration / 2;
  let start = edgeTime("start");
  let end = edgeTime("end");
  if (which === "start") {
    start = Math.min(Math.max(0, value), end - gap);
  } else {
    end = Math.max(Math.min(duration, value), start + gap);
  }
  start = snapTime(Math.max(0, start));
  end = snapTime(Math.min(duration, end));
  if (end < start + gap) {
    if (which === "start") {
      start = snapTime(Math.max(0, end - gap));
    } else {
      end = snapTime(Math.min(duration, start + gap));
    }
  }
  if (which === "start") {
    startInput.value = start <= 0 ? "" : globalThis.MDE.formatTime(start);
  } else {
    endInput.value = end >= duration - 0.001 ? "" : globalThis.MDE.formatTime(end);
  }
  render();
}

function beginDrag(which, event) {
  if (!duration || jobId) {
    return;
  }
  event.preventDefault();
  drag = which;
  startHandle.classList.toggle("active", which === "start");
  endHandle.classList.toggle("active", which === "end");
  (which === "start" ? startHandle : endHandle).focus();
  moveHandle(which, pointerTime(event));
  try {
    trimBar.setPointerCapture(event.pointerId);
  } catch {
    drag = null;
  }
}

function endDrag(event) {
  if (!drag) {
    return;
  }
  if (event?.pointerId !== undefined && trimBar.hasPointerCapture(event.pointerId)) {
    trimBar.releasePointerCapture(event.pointerId);
  }
  drag = null;
  startHandle.classList.remove("active");
  endHandle.classList.remove("active");
  saveDraft();
}

function onHandleKey(which, event) {
  if (!duration || jobId) {
    return;
  }
  const read = readTrim();
  const current = which === "start" ? (read.start ?? 0) : (read.end ?? duration);
  let next = null;
  if (event.key === "Home") {
    next = which === "start" ? 0 : 0.01;
  } else if (event.key === "End") {
    next = which === "start" ? Math.max(0, duration - 0.01) : duration;
  } else if (event.key === "PageDown") {
    next = current - 10;
  } else if (event.key === "PageUp") {
    next = current + 10;
  } else if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
    next = current - (event.shiftKey ? 1 : 0.01);
  } else if (event.key === "ArrowRight" || event.key === "ArrowUp") {
    next = current + (event.shiftKey ? 1 : 0.01);
  } else {
    return;
  }
  event.preventDefault();
  moveHandle(which, next);
  saveDraft();
}

trimBar.addEventListener("pointerdown", (event) => {
  if (!duration || jobId) {
    return;
  }
  let which;
  if (event.target === startHandle) {
    which = "start";
  } else if (event.target === endHandle) {
    which = "end";
  } else {
    const value = pointerTime(event);
    which = Math.abs(value - edgeTime("start")) <= Math.abs(value - edgeTime("end")) ? "start" : "end";
  }
  beginDrag(which, event);
});
trimBar.addEventListener("pointermove", (event) => {
  if (!drag || !trimBar.hasPointerCapture(event.pointerId)) {
    return;
  }
  moveHandle(drag, pointerTime(event));
});
trimBar.addEventListener("pointerup", endDrag);
trimBar.addEventListener("pointercancel", endDrag);
startHandle.addEventListener("keydown", (event) => onHandleKey("start", event));
endHandle.addEventListener("keydown", (event) => onHandleKey("end", event));

function onTrimEdit() {
  setBanner("", "");
  render();
  saveDraft();
}

startInput.addEventListener("input", onTrimEdit);
endInput.addEventListener("input", onTrimEdit);
startInput.addEventListener("blur", () => onTrimBlur(startInput));
endInput.addEventListener("blur", () => onTrimBlur(endInput));
if (updateButton) {
  updateButton.addEventListener("click", onUpdateClick);
}

if (browserApi?.storage?.onChanged) {
  browserApi.storage.onChanged.addListener((changes, area) => {
    if (area !== "session" || !changes.activeDownload) {
      return;
    }
    const next = changes.activeDownload.newValue;
    if (!next) {
      return;
    }
    if (startingDownload && next.jobId && next.job) {
      startingDownload = false;
      jobId = next.jobId;
      downloadsOpen = true;
      applyJob(next.job);
      if (next.job.state === "queued" || next.job.state === "running" || next.job.state === "cancelling") {
        scheduleNextPoll();
      }
      refreshDownloads().catch(() => {});
      return;
    }
    if (startingDownload && next.state === "error" && !next.jobId) {
      startingDownload = false;
      hideProgress();
      setBanner("bad", next.error || "Não foi possível começar o download.");
      ackBackgroundDownload(null);
      render();
    }
  });
}

async function restoreBackgroundDownload(source) {
  const session = storage();
  if (!session) {
    return null;
  }
  try {
    const stored = await session.get(["activeDownload"]);
    const saved = stored?.activeDownload || null;
    if (!saved || typeof saved !== "object") {
      return null;
    }
    const active = saved.state === "starting"
      || saved.state === "queued"
      || saved.state === "running"
      || saved.state === "cancelling";
    if (active) {
      if (saved.state === "starting" && Date.now() - Number(saved.updatedAt || 0) >= 30000) {
        ackBackgroundDownload(null);
        return null;
      }
      sessionOpen = true;
      applyRequestToForm(saved.request || saved.job);
      if (saved.state === "starting") {
        startingDownload = true;
        setProgress(4, false);
        progressLabel.textContent = "Iniciando...";
      }
      return saved;
    }
    if (!saved.seen) {
      if (saved.state === "error" && (source === "empty" || urlInput.value.trim() === saved.request?.url)) {
        applyRequestToForm(saved.request || saved.job);
        if (urlInput.value.trim()) {
          sessionOpen = true;
        }
      }
      return saved;
    }
  } catch {
  }
  return null;
}

async function reconcileSavedDownload(saved, source) {
  if (!saved) {
    return;
  }
  if (saved.state === "starting") {
    const session = storage();
    const fresh = session ? (await session.get(["activeDownload"]))?.activeDownload : null;
    if (fresh && fresh.state !== "starting") {
      startingDownload = false;
      await reconcileSavedDownload(fresh, source);
    }
    return;
  }
  const wasActive = saved.state === "queued" || saved.state === "running" || saved.state === "cancelling";
  if (wasActive && saved.jobId) {
    if (!health?.ok) {
      await wakeService();
    }
    if (health?.ok) {
      try {
        const response = await fetch(`${SERVICE}/jobs/${saved.jobId}`, { headers });
        if (response.ok) {
          const job = await response.json();
          const stillActive = job.state === "queued" || job.state === "running" || job.state === "cancelling";
          if (stillActive) {
            applyRequestToForm(job.url ? job : saved.request);
            jobId = job.id;
            cancelling = job.state === "cancelling";
            downloadsOpen = true;
            applyJob(job);
            resumeBackgroundMonitor(job.id, saved.request || null);
            scheduleNextPoll();
            refreshDownloads().catch(() => {});
            return;
          }
          if (job.state === "error" && (source === "empty" || urlInput.value.trim() === (job.url || saved.request?.url))) {
            applyRequestToForm(job.url ? job : saved.request);
          }
          applyJob(job);
          return;
        }
      } catch {
      }
    }
    setBanner("bad", "O serviço encerrou antes de concluir o download.");
    ackBackgroundDownload(saved.jobId);
    render();
    return;
  }
  if (!saved.seen) {
    if (saved.state === "done") {
      savedName = saved.job?.name || savedName;
      setBanner("ok", savedName ? `Salvo: ${savedName}` : "Arquivo salvo.");
    } else if (saved.state === "error") {
      setProgress(saved.job?.progress || 0, true);
      setBanner("bad", saved.error || saved.job?.error || "O download falhou.");
    } else if (saved.state === "cancelled") {
      setBanner("bad", "Download cancelado.");
    }
    ackBackgroundDownload(saved.jobId || null);
    render();
  }
}

async function boot() {
  const response = await fetch("networks.json");
  catalog = await response.json();
  const source = await loadInitialUrl();
  videoId = youtubeVideoId(urlInput.value.trim());
  buildQualities();
  syncName();
  const extension = isExtension();
  if (!extension || source === "pending" || source === "query" || source === "tab") {
    sessionOpen = true;
  }
  const savedDownload = await restoreBackgroundDownload(source);
  render();
  checkRemoteUpdate(false).catch(() => {});
  if (sessionOpen) {
    await wakeService();
  } else {
    health = { idle: true };
    render();
  }
  if (savedDownload) {
    await reconcileSavedDownload(savedDownload, source);
  }
  if (health?.ok && !health.idle && !health.resting && !jobId && !startingDownload) {
    await refreshDownloads().catch(() => {});
  }
  if (!jobId && !startingDownload) {
    scheduleProbe();
    render();
  }
}

boot().catch((error) => {
  setBanner("bad", error.message || "A extensão não abriu por completo.");
});
