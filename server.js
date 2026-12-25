const http = require("http");
const fs = require("fs/promises");
const path = require("path");

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.resolve("./public");
const QUEUE_FILE = path.resolve("./data/bot_queue.json");
const PR_SOCIAL_BASE = process.env.PR_SOCIAL_BASE || "https://api.pr.social/api/v1";

let fileLock = Promise.resolve();
function withLock(fn) {
  const next = fileLock.then(fn, fn);
  fileLock = next.catch(() => {});
  return next;
}

async function readStore() {
  try {
    const raw = await fs.readFile(QUEUE_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return {
      queue: Array.isArray(parsed.queue) ? parsed.queue : [],
      seenIds: Array.isArray(parsed.seenIds) ? parsed.seenIds : [],
    };
  } catch {
    return { queue: [], seenIds: [] };
  }
}

async function writeStore(store) {
  await fs.mkdir(path.dirname(QUEUE_FILE), { recursive: true });
  await fs.writeFile(QUEUE_FILE, JSON.stringify(store, null, 2), "utf8");
}

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        resolve({});
      }
    });
  });
}

async function fetchBatchFromPrSocial(limit = 5) {
  const token = process.env.PR_SOCIAL_TOKEN;
  const res = await fetch(`${PR_SOCIAL_BASE}/tasks/claim`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ limit }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.message || `PR Social HTTP ${res.status}`);
  }

  const list = data.tasks || data.data || data.items || [];
  return Array.isArray(list) ? list : [];
}

async function checkLinkAlive(url) {
  if (!url) return false;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    const res = await fetch(url, {
      method: "HEAD",
      signal: controller.signal,
      redirect: "follow",
    });
    clearTimeout(timer);
    if (res.status === 405) {
      const getRes = await fetch(url, {
        method: "GET",
        signal: controller.signal,
        redirect: "follow",
      });
      return getRes.ok;
    }
    return res.ok;
  } catch {
    return false;
  }
}

const FALLBACK_HTML = `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Server Aktif - PR Social Bot</title>
  <style>
    body{margin:0;padding:16px;font-family:system-ui,sans-serif;background:#0b101b;color:#e2e8f0}
    .wrap{max-width:480px;margin:0 auto}
    .card{background:#131b2e;border:1px solid #253352;border-radius:16px;padding:16px}
    .title{margin:0;font-size:18px;font-weight:700}
    .sub{margin:4px 0 14px;font-size:13px;color:#94a3b8}
    .btns{display:grid;grid-template-columns:1fr 1fr;gap:8px}
    #btn-cek{grid-column:1/-1}
    button{padding:12px 10px;border:0;border-radius:10px;font-weight:600;font-size:13px;color:#fff;cursor:pointer}
    .s{background:#2b3446}.p{background:#2563eb}.g{background:#10b981}
    button:disabled{opacity:.55;cursor:not-allowed}
    .box{margin-top:12px;background:#19233a;border:1px solid #253352;border-radius:12px;padding:12px;font-size:13px;color:#cbd5e1}
    .bar{margin-top:10px;display:flex;justify-content:space-between;font-size:12px;color:#94a3b8}
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <h1 class="title">Server aktif</h1>
      <p class="sub" id="token-label">Token: mengecek...</p>
      <div class="btns">
        <button id="btn-cek" class="s" type="button">Cek Status</button>
        <button id="btn-server" class="p" type="button">Ambil dari Server PR Social</button>
        <button id="btn-bot" class="g" type="button">Ambil Tugas dari Bot Saya</button>
      </div>
      <div class="box" id="status">Belum ada tugas aktif.</div>
      <div class="bar">
        <span>Antrean bot: <strong id="q-count">0</strong></span>
        <span>Rusak/skip: <strong id="b-count">0</strong></span>
      </div>
    </div>
  </div>
  <script>
    const $ = (id) => document.getElementById(id);
    let running = false, broken = 0;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const setStatus = (m) => { $("status").textContent = m; };
    const setQueue = (n) => { $("q-count").textContent = String(Math.max(0, n || 0)); };

    async function cekStatus() {
      $("btn-cek").disabled = true;
      try {
        const r = await fetch("/api/status");
        const d = await r.json();
        $("token-label").textContent = d.tokenLabel || "Token: -";
        setQueue(d.queueCount);
        setStatus(d.message || "Status OK.");
      } catch (e) { setStatus("Gagal cek status: " + e.message); }
      finally { $("btn-cek").disabled = false; }
    }

    $("btn-cek").addEventListener("click", cekStatus);

    $("btn-server").addEventListener("click", async () => {
      $("btn-server").disabled = true;
      setStatus("Mengambil batch tugas dari server PR Social...");
      try {
        const r = await fetch("/api/tasks/fetch-server", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ limit: 5 })
        });
        const d = await r.json();
        if (!r.ok || !d.ok) throw new Error(d.message || "Gagal ambil server");
        setQueue(d.totalQueue);
        setStatus(\`Berhasil ambil \${d.added} tugas. Total di daftar bot: \${d.totalQueue}.\`);
      } catch (e) { setStatus("Error ambil server: " + e.message); }
      finally { $("btn-server").disabled = false; }
    });

    $("btn-bot").addEventListener("click", async () => {
      if (running) return;
      running = true;
      $("btn-bot").disabled = true;
      $("btn-server").disabled = true;
      try {
        while (true) {
          const r = await fetch("/api/tasks/next-local", { method: "POST" });
          const d = await r.json();
          setQueue(d.remainingQueue);
          const task = d.task;
          if (!task || !task.id) {
            setStatus("Semua tugas di daftar bot sudah selesai / antrean kosong.");
            break;
          }
          setStatus(\`Mengerjakan tugas #\${task.id}...\`);
          const er = await fetch(\`/api/tasks/\${encodeURIComponent(task.id)}/execute\`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ task })
          });
          const ed = await er.json();
          if (ed.broken || ed.status === "broken_link") {
            broken += 1;
            $("b-count").textContent = String(broken);
            setStatus(\`Tugas #\${task.id} link rusak, lanjut ke berikutnya...\`);
          } else {
            setStatus(\`Tugas #\${task.id} selesai, lanjut ke berikutnya...\`);
          }
          await sleep(1500);
        }
      } catch (e) { setStatus("Proses terhenti: " + e.message); }
      finally { running = false; $("btn-bot").disabled = false; $("btn-server").disabled = false; }
    });

    cekStatus();
  </script>
</body>
</html>`;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
};

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = urlObj.pathname;

  if (req.method === "GET" && pathname === "/api/status") {
    const store = await readStore();
    return sendJson(res, 200, {
      ok: true,
      tokenStatus: process.env.PR_SOCIAL_TOKEN ? "OK" : "MISSING",
      tokenLabel: process.env.PR_SOCIAL_TOKEN ? "Token: tersambung" : "Token: belum diatur",
      queueCount: store.queue.length,
      message: "Status OK: server aktif.",
    });
  }

  if (req.method === "POST" && pathname === "/api/tasks/fetch-server") {
    try {
      const body = await readJsonBody(req);
      const requested = Number(body?.limit ?? body?.batch_size ?? 5);
      const limit = Math.min(Math.max(Number.isFinite(requested) ? requested : 5, 1), 20);
      const claimed = await fetchBatchFromPrSocial(limit);

      const result = await withLock(async () => {
        const store = await readStore();
        const seen = new Set(store.seenIds.map(String));
        let added = 0;

        for (const item of claimed) {
          const id = item?.id ?? item?.task_id;
          if (id == null) continue;
          const key = String(id);
          if (!seen.has(key)) {
            seen.add(key);
            store.queue.push({
              id: key,
              url: item.url || item.link || "",
              raw: item,
              addedAt: new Date().toISOString(),
            });
            added += 1;
          }
        }

        store.seenIds = Array.from(seen).slice(-5000);
        await writeStore(store);
        return { added, totalQueue: store.queue.length };
      });

      return sendJson(res, 200, {
        ok: true,
        claimedCount: claimed.length,
        added: result.added,
        totalQueue: result.totalQueue,
      });
    } catch (err) {
      return sendJson(res, 500, { ok: false, message: err.message });
    }
  }

  if (req.method === "POST" && pathname === "/api/tasks/next-local") {
    try {
      const out = await withLock(async () => {
        const store = await readStore();
        const task = store.queue.shift() || null;
        await writeStore(store);
        return { task, remainingQueue: store.queue.length };
      });
      return sendJson(res, 200, {
        ok: true,
        task: out.task,
        remainingQueue: out.remainingQueue,
      });
    } catch (err) {
      return sendJson(res, 500, { ok: false, message: err.message });
    }
  }

  const execMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/execute$/);
  if (req.method === "POST" && execMatch) {
    const id = decodeURIComponent(execMatch[1]);
    const body = await readJsonBody(req);
    const taskUrl = body?.task?.url || body?.url || "";

    const alive = await checkLinkAlive(taskUrl);
    if (!alive) {
      return sendJson(res, 200, {
        ok: false,
        id,
        status: "broken_link",
        broken: true,
        message: "Link rusak atau tidak dapat diakses",
      });
    }

    return sendJson(res, 200, {
      ok: true,
      id,
      status: "completed",
      broken: false,
    });
  }

  const targetFile = pathname === "/" ? "index.html" : pathname;
  const filePath = path.join(PUBLIC_DIR, targetFile);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }

  try {
    const data = await fs.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
    return res.end(data);
  } catch {
    if (pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(FALLBACK_HTML);
    }
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Not Found");
  }
});

server.listen(PORT, () => {
  console.log(`Server berjalan di port ${PORT}`);
});
