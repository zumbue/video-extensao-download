const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const root = path.resolve(__dirname, "..");
const source = fs.readFileSync(path.join(root, "extension", "background.js"), "utf8");

async function runTests() {
  const storeData = {};
  const badges = [];
  let messageListener = null;
  const jobs = {};

  const fakeChrome = {
    contextMenus: {
      create() {},
      removeAll(cb) {
        if (cb) cb();
      },
      onClicked: { addListener() {} },
    },
    runtime: {
      onInstalled: { addListener() {} },
      onMessage: {
        addListener(fn) {
          messageListener = fn;
        },
      },
    },
    storage: {
      session: {
        async get(keys) {
          const out = {};
          for (const key of keys) {
            if (key in storeData) out[key] = storeData[key];
          }
          return out;
        },
        async set(obj) {
          Object.assign(storeData, obj);
        },
        async remove(keys) {
          for (const key of keys) delete storeData[key];
        },
      },
    },
    action: {
      async setBadgeText({ text }) {
        badges.push(text);
      },
      async setBadgeBackgroundColor() {},
    },
  };

  async function fakeFetch(url, options = {}) {
    if (url.endsWith("/health")) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { ok: true, ffmpeg: true, ytdlp: "2026.12.12" };
        },
      };
    }
    if (url.endsWith("/download") && options.method === "POST") {
      const body = JSON.parse(options.body);
      const job = {
        id: "job123",
        state: "running",
        progress: 45,
        url: body.url,
        quality: body.quality,
        filename: body.filename,
        compress: body.compress,
      };
      jobs[job.id] = job;
      return {
        ok: true,
        status: 202,
        async json() {
          return { ...job };
        },
      };
    }
    if (url.includes("/jobs/job123/cancel")) {
      jobs.job123 = { ...jobs.job123, state: "cancelled", message: "Download cancelado." };
      return {
        ok: true,
        status: 200,
        async json() {
          return { ...jobs.job123 };
        },
      };
    }
    if (url.includes("/jobs/job123")) {
      const snap = { ...jobs.job123 };
      if (snap.state === "running") {
        jobs.job123 = { ...snap, state: "done", progress: 100, name: "video.mp4" };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return snap;
        },
      };
    }
    throw new Error(`Unexpected URL: ${url}`);
  }

  const sandbox = {
    chrome: fakeChrome,
    fetch: fakeFetch,
    navigator: { userAgent: "Mozilla/5.0 (X11; Linux x86_64)" },
    AbortSignal: { timeout: () => undefined },
    setTimeout: (fn) => setImmediate(fn),
    clearTimeout,
    Date,
    Number,
    Math,
    JSON,
    Object,
    Set,
    Promise,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);

  assert(typeof messageListener === "function", "onMessage listener registrado");

  // Simula iniciar download pelo popup e o popup fechar imediatamente:
  // o monitor em background continua acompanhando até concluir.
  const startReply = await new Promise((resolve) => {
    const asyncReply = messageListener(
      {
        type: "mde:start-download",
        request: {
          url: "https://www.youtube.com/watch?v=abc",
          quality: "720",
          filename: "meu_video",
          compress: false,
          start_time: null,
          end_time: null,
        },
      },
      {},
      resolve,
    );
    assert.strictEqual(asyncReply, true);
  });

  assert.strictEqual(startReply.ok, true);
  assert.strictEqual(startReply.job.id, "job123");

  // Aguarda ticks do monitor em background concluir o job.
  for (let i = 0; i < 20 && storeData.activeDownload?.state !== "done"; i += 1) {
    await new Promise((r) => setImmediate(r));
  }

  assert.strictEqual(storeData.activeDownload.state, "done");
  assert.strictEqual(storeData.activeDownload.job.name, "video.mp4");
  assert.strictEqual(storeData.activeDownload.seen, false);
  assert(badges.includes("45%"), `badge de progresso esperado em ${JSON.stringify(badges)}`);
  assert.strictEqual(badges[badges.length - 1], "");

  // Quando o usuário reabre o popup, o ack marca seen=true.
  await new Promise((resolve) => {
    messageListener({ type: "mde:ack-download", jobId: "job123" }, {}, resolve);
  });
  assert.strictEqual(storeData.activeDownload.seen, true);

  console.log("background.js ok");
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
