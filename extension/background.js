const SERVICE = "http://127.0.0.1:8734";
const CLIENT = "video-extensao-download";
const NATIVE_HOST = "com.videoextensao.download";
const HEADERS = { "X-Mde-Client": CLIENT };

const MENUS = [
  { id: "mde-page", title: "Baixar mídia desta página", contexts: ["page"] },
  { id: "mde-link", title: "Baixar mídia deste link", contexts: ["link"] },
];

let startingInFlight = false;
let monitoringJobId = null;
const acknowledgedJobs = new Set();

function createMenus() {
  for (const menu of MENUS) {
    chrome.contextMenus.create({
      id: menu.id,
      title: menu.title,
      contexts: menu.contexts,
    });
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function onWindows() {
  return /Windows/i.test(globalThis.navigator?.userAgent || "");
}

function sessionStore() {
  return chrome.storage?.session;
}

function setBadge(text, color = "#2563eb") {
  if (!chrome.action?.setBadgeText) {
    return;
  }
  try {
    const p = chrome.action.setBadgeText({ text: text || "" });
    if (p?.catch) {
      p.catch(() => {});
    }
    if (text && color && chrome.action.setBadgeBackgroundColor) {
      const c = chrome.action.setBadgeBackgroundColor({ color });
      if (c?.catch) {
        c.catch(() => {});
      }
    }
  } catch {
  }
}

function badgeForJob(job, seen = false) {
  if (!job) {
    setBadge("");
    return;
  }
  if (job.state === "queued" || job.state === "cancelling") {
    setBadge("…", "#2563eb");
    return;
  }
  if (job.state === "running") {
    const pct = Math.round(Number(job.progress) || 0);
    setBadge(pct > 0 ? `${Math.min(99, pct)}%` : "…", "#2563eb");
    return;
  }
  if (job.state === "error" && !seen) {
    setBadge("!", "#dc2626");
    return;
  }
  setBadge("");
}

async function readActiveDownload() {
  const store = sessionStore();
  if (!store) {
    return null;
  }
  try {
    const stored = await store.get(["activeDownload"]);
    return stored?.activeDownload || null;
  } catch {
    return null;
  }
}

async function writeActiveDownload(entry) {
  const store = sessionStore();
  if (!store) {
    return;
  }
  try {
    await store.set({ activeDownload: entry });
  } catch {
  }
}

function mergeRequest(job, fallback) {
  const base = fallback && typeof fallback === "object" ? { ...fallback } : {};
  if (!job || typeof job !== "object") {
    return base;
  }
  if (typeof job.url === "string" && job.url) {
    base.url = job.url;
  }
  if (typeof job.quality === "string" && job.quality) {
    base.quality = job.quality;
  }
  if (typeof job.filename === "string" && job.filename) {
    base.filename = job.filename;
  }
  if (typeof job.compress === "boolean") {
    base.compress = job.compress;
  }
  if (job.start_time !== undefined) {
    base.start_time = job.start_time;
  }
  if (job.end_time !== undefined) {
    base.end_time = job.end_time;
  }
  return base;
}

async function readError(response) {
  try {
    const payload = await response.json();
    return payload.error || "O serviço recusou o pedido.";
  } catch {
    return "O serviço recusou o pedido.";
  }
}

async function askWindowsToStart() {
  if (!onWindows() || !chrome.runtime?.sendNativeMessage) {
    return false;
  }
  try {
    const reply = await chrome.runtime.sendNativeMessage(NATIVE_HOST, { start: true });
    return reply?.ok !== false;
  } catch {
    return false;
  }
}

async function ensureServiceHealth() {
  const wakeWindows = onWindows();
  let attempts = wakeWindows ? 81 : 3;
  let health = { ok: false };
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(`${SERVICE}/health`, {
        headers: HEADERS,
        signal: AbortSignal.timeout(wakeWindows ? 2000 : 15000),
      });
      health = response.ok ? await response.json() : { ok: false };
    } catch {
      health = { ok: false };
    }
    if (health?.ok) {
      return health;
    }
    if (wakeWindows && attempt === 0) {
      const asked = await askWindowsToStart();
      if (!asked) {
        attempts = attempt + 3;
      }
    }
    if (attempt < attempts - 1) {
      await delay(250);
    }
  }
  return health;
}

async function monitorJob(targetJobId, fallbackRequest = null) {
  if (!targetJobId || monitoringJobId === targetJobId) {
    return;
  }
  monitoringJobId = targetJobId;
  let failures = 0;
  try {
    while (monitoringJobId === targetJobId) {
      let response;
      try {
        response = await fetch(`${SERVICE}/jobs/${targetJobId}`, {
          headers: HEADERS,
          signal: AbortSignal.timeout(8000),
        });
      } catch {
        failures += 1;
        if (failures < 4) {
          await delay(800);
          continue;
        }
        const current = await readActiveDownload();
        if (!current || (current.jobId && current.jobId !== targetJobId)) {
          break;
        }
        const message = "Sem resposta do serviço local durante o download.";
        await writeActiveDownload({
          state: "error",
          jobId: targetJobId,
          job: current.job || null,
          request: mergeRequest(current.job, fallbackRequest || current.request),
          error: message,
          seen: false,
          updatedAt: Date.now(),
        });
        setBadge("!", "#dc2626");
        break;
      }

      if (response.status === 404) {
        const current = await readActiveDownload();
        if (current && (!current.jobId || current.jobId === targetJobId)) {
          const message = "O serviço encerrou antes de concluir o download.";
          await writeActiveDownload({
            state: "error",
            jobId: targetJobId,
            job: current.job || null,
            request: mergeRequest(current.job, fallbackRequest || current.request),
            error: message,
            seen: false,
            updatedAt: Date.now(),
          });
          setBadge("!", "#dc2626");
        }
        break;
      }

      if (!response.ok) {
        failures += 1;
        if (failures < 4) {
          await delay(800);
          continue;
        }
        break;
      }

      failures = 0;
      const job = await response.json();
      const current = await readActiveDownload();
      if (current?.jobId && current.jobId !== targetJobId) {
        break;
      }
      const active = job.state === "queued" || job.state === "running" || job.state === "cancelling";
      const alreadySeen = !active && (
        acknowledgedJobs.has(targetJobId)
        || Boolean(current?.jobId === targetJobId && current?.seen)
      );
      await writeActiveDownload({
        state: job.state,
        jobId: job.id,
        job,
        request: mergeRequest(job, fallbackRequest || current?.request),
        error: job.error || null,
        seen: alreadySeen,
        updatedAt: Date.now(),
      });
      badgeForJob(job, alreadySeen);
      if (!active) {
        break;
      }
      await delay(700);
    }
  } finally {
    if (monitoringJobId === targetJobId) {
      monitoringJobId = null;
    }
  }
}

async function startDownloadInBackground(request) {
  if (startingInFlight) {
    return { ok: false, error: "Já existe um download iniciando." };
  }
  startingInFlight = true;
  try {
    await writeActiveDownload({
      state: "starting",
      jobId: null,
      job: null,
      request,
      error: null,
      seen: false,
      updatedAt: Date.now(),
    });
    setBadge("…", "#2563eb");

    const health = await ensureServiceHealth();
    if (!health?.ok) {
      const error = "O serviço não iniciou. Abra Instalar de novo.";
      await writeActiveDownload({
        state: "error",
        jobId: null,
        job: null,
        request,
        error,
        seen: false,
        updatedAt: Date.now(),
      });
      setBadge("!", "#dc2626");
      return { ok: false, error, health };
    }
    if (!health.ffmpeg) {
      const error = "Instale o FFmpeg para converter o vídeo.";
      await writeActiveDownload({
        state: "error",
        jobId: null,
        job: null,
        request,
        error,
        seen: false,
        updatedAt: Date.now(),
      });
      setBadge("!", "#dc2626");
      return { ok: false, error, health };
    }
    if (!health.ytdlp) {
      const error = "Abra Instalar de novo para instalar o yt-dlp.";
      await writeActiveDownload({
        state: "error",
        jobId: null,
        job: null,
        request,
        error,
        seen: false,
        updatedAt: Date.now(),
      });
      setBadge("!", "#dc2626");
      return { ok: false, error, health };
    }

    const response = await fetch(`${SERVICE}/download`, {
      method: "POST",
      headers: { ...HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify(request),
      keepalive: true,
    });
    if (!response.ok) {
      const error = await readError(response);
      await writeActiveDownload({
        state: "error",
        jobId: null,
        job: null,
        request,
        error,
        seen: false,
        updatedAt: Date.now(),
      });
      setBadge("!", "#dc2626");
      return { ok: false, error, health };
    }

    const job = await response.json();
    const store = sessionStore();
    if (store) {
      store.remove(["pendingQuality"]).catch(() => {});
    }
    const merged = mergeRequest(job, request);
    await writeActiveDownload({
      state: job.state,
      jobId: job.id,
      job,
      request: merged,
      error: null,
      seen: false,
      updatedAt: Date.now(),
    });
    badgeForJob(job, false);
    monitorJob(job.id, merged);
    return { ok: true, job, health };
  } catch (err) {
    const error = err?.message || "Não foi possível começar o download.";
    await writeActiveDownload({
      state: "error",
      jobId: null,
      job: null,
      request,
      error,
      seen: false,
      updatedAt: Date.now(),
    });
    setBadge("!", "#dc2626");
    return { ok: false, error };
  } finally {
    startingInFlight = false;
  }
}

async function cancelDownloadInBackground(targetJobId) {
  if (!targetJobId) {
    return { ok: false, error: "Download não encontrado." };
  }
  try {
    const response = await fetch(`${SERVICE}/jobs/${targetJobId}/cancel`, {
      method: "POST",
      headers: HEADERS,
      keepalive: true,
    });
    if (!response.ok) {
      return { ok: false, error: await readError(response) };
    }
    const job = await response.json();
    const current = await readActiveDownload();
    const merged = mergeRequest(job, current?.request);
    const active = job.state === "queued" || job.state === "running" || job.state === "cancelling";
    await writeActiveDownload({
      state: job.state,
      jobId: job.id,
      job,
      request: merged,
      error: job.error || null,
      seen: false,
      updatedAt: Date.now(),
    });
    badgeForJob(job, false);
    if (active) {
      monitorJob(job.id, merged);
    }
    return { ok: true, job };
  } catch (err) {
    return { ok: false, error: err?.message || "Não foi possível cancelar." };
  }
}

async function acknowledgeDownload(targetJobId) {
  if (targetJobId) {
    acknowledgedJobs.add(targetJobId);
  }
  const current = await readActiveDownload();
  if (!current) {
    setBadge("");
    return { ok: true };
  }
  if (targetJobId && current.jobId && current.jobId !== targetJobId) {
    return { ok: true };
  }
  await writeActiveDownload({ ...current, seen: true, updatedAt: Date.now() });
  const active = current.state === "starting"
    || current.state === "queued"
    || current.state === "running"
    || current.state === "cancelling";
  if (!active || targetJobId) {
    setBadge("");
  }
  return { ok: true };
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => createMenus());
});

chrome.contextMenus.onClicked.addListener(async (info) => {
  const url = info.linkUrl || info.pageUrl;
  if (!url || !/^https?:/i.test(url)) {
    return;
  }
  await chrome.storage.session.set({ pendingUrl: url });
  try {
    await chrome.action.openPopup();
  } catch {
    // O popup abre no próximo clique no ícone e usa o link guardado.
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.type !== "string") {
    return false;
  }
  if (message.type === "mde:start-download") {
    startDownloadInBackground(message.request).then(sendResponse);
    return true;
  }
  if (message.type === "mde:cancel-download") {
    cancelDownloadInBackground(message.jobId).then(sendResponse);
    return true;
  }
  if (message.type === "mde:resume-monitor") {
    monitorJob(message.jobId, message.request || null);
    sendResponse({ ok: true });
    return false;
  }
  if (message.type === "mde:ack-download") {
    acknowledgeDownload(message.jobId || null).then(sendResponse);
    return true;
  }
  return false;
});
