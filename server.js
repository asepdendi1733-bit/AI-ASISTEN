const http = require("http");
const fs = require("fs/promises");
const path = require("path");

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.resolve("./public");
const QUEUE_FILE = path.resolve("./data/bot_queue.json");
const PR_SOCIAL_BASE = process.env.PR_SOCIAL_BASE || "https://api.pr.social/api/v1";

const FALLBACK_HTML = `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>PR Social Bot</title>
  <style>
    :root{--bg:#090d16;--panel:#111827;--panel2:#182235;--line:#26344d;--txt:#e5e7eb;--mut:#94a3b8;--blue:#2563eb;--green:#16a34a;--chip:#1f2937}
    *{box-sizing:border-box}
    body{margin:0;padding:14px;background:var(--bg);color:var(--txt);font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
    .app{max-width:460px;margin:0 auto;display:flex;flex-direction:column;gap:12px}
    .card{background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:14px}
    .row-top{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
    .h{margin:0;font-size:16px;font-weight:700}
    .badge{font-size:11px;font-weight:700;padding:3px 9px;border-radius:999px;background:#14532d;color:#86efac}
    .mini-btns{display:flex;gap:8px;margin-top:10px}
    .mini-btn{border:1px solid var(--line);background:var(--chip);color:var(--txt);padding:6px 12px;border-radius:9px;font-size:12px;font-weight:600;cursor:pointer}
    .chat{margin-top:12px;display:flex;flex-direction:column;gap:8px;max-height:220px;overflow:auto}
    .msg{background:var(--panel2);border:1px solid var(--line);border-radius:12px;padding:10px 12px;font-size:13px;line-height:1.4}
    .msg.me{align-self:flex-end;background:#1d4ed8;border-color:#2563eb}
    .time{display:block;text-align:right;font-size:10px;color:var(--mut);margin-top:4px}
    .srv-head{display:flex;align-items:center;gap:12px;margin-bottom:12px}
    .bot-ico{width:54px;height:54px;border-radius:14px;background:var(--panel2);border:1px solid var(--line);display:grid;place-items:center;font-size:26px}
    .srv-sub{font-size:13px;color:var(--mut);margin-top:2px}
    .inputs{display:grid;grid-template-columns:86px 1fr;gap:8px;margin-bottom:10px}
    .inp{width:100%;background:var(--panel2);border:1px solid var(--line);color:var(--txt);border-radius:11px;padding:10px 12px;font-size:14px}
    .stats{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-bottom:12px}
    .st{background:var(--panel2);border:1px solid var(--line);border-radius:11px;padding:8px 6px;text-align:center}
    .st small{display:block;font-size:11px;color:var(--mut)}
    .st strong{font-size:15px}
    .actions{display:grid;grid-template-columns:1fr 1fr;gap:8px}
    .btn{border:0;border-radius:11px;padding:13px 10px;font-size:13px;font-weight:700;color:#fff;cursor:pointer}
    .btn-server{background:var(--blue)}
    .btn-bot{background:var(--green)}
    .btn:disabled,.mini-btn:disabled{opacity:.55;cursor:not-allowed}
    .note{background:var(--panel2);border:1px solid var(--line);border-radius:12px;padding:12px;font-size:13px;color:var(--mut)}
    .verif-head{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px}
    .verif-title{margin:0;font-size:15px;font-weight:700}
    .verif-item{display:flex;justify-content:space-between;align-items:center;gap:8px;background:var(--panel2);border:1px solid var(--line);border-radius:12px;padding:10px 12px;margin-top:8px;font-size:13px}
    .btn-cek-hsl{background:var(--green);border:0;color:#fff;border-radius:9px;padding:7px 12px;font-size:12px;font-weight:700;cursor:pointer}
  </style>
</head>
<body>
  <div class="app">
    <div class="card">
      <div class="row-top">
        <h2 class="h">Chat Bot</h2>
        <span class="badge" id="vault-badge">Token OK (app_vault)</span>
      </div>
      <div class="mini-btns">
        <button class="mini-btn" id="btn-api-pr" type="button">API PR</button>
        <button class="mini-btn" id="btn-clear-chat" type="button">Bersihkan</button>
      </div>
      <div class="chat" id="chat-box"></div>
    </div>
    <div class="card">
      <div class="srv-head">
        <div class="bot-ico">🤖</div>
        <div>
          <div class="h" style="font-size:17px">Server aktif</div>
          <div class="srv-sub" id="token-sub">Token: tersambung</div>
        </div>
      </div>
      <div class="inputs">
        <input class="inp" id="batch-input" type="number" min="1" max="100" value="20" />
        <input class="inp" id="handle-input" type="text" value="@dens3912" />
      </div>
      <div class="stats">
        <div class="st"><small>Token</small><strong id="st-token">OK</strong></div>
        <div class="st"><small>Antrean</small><strong id="st-queue">0</strong></div>
        <div class="st"><small>Berhasil</small><strong id="st-done">0</strong></div>
        <div class="st"><small>Verif</small><strong id="st-verif">5</strong></div>
      </div>
      <div class="actions">
        <button class="btn btn-server" id="btn-server" type="button">Ambil Server</button>
        <button class="btn btn-bot" id="btn-bot" type="button">Ambil Tugas di Bot</button>
      </div>
    </div>
    <div class="note" id="note-box">Belum ada tugas aktif. Tekan Ambil Server lalu Ambil Tugas di Bot.</div>
    <div class="card">
      <div class="verif-head">
        <h3 class="verif-title">Sedang Verifikasi (Non-Blokir)</h3>
        <button class="mini-btn" id="btn-hapus-selesai" type="button">Hapus Selesai</button>
      </div>
      <div id="verif-list"></div>
    </div>
  </div>
  <script>
    const $ = (id) => document.getElementById(id);
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    let running = false;
    const nowTime = () => new Date().toTimeString().slice(0, 5);
    const pushChat = (text, me = false) => {
      const div = document.createElement("div");
      div.className = "msg" + (me ? " me" : "");
      div.innerHTML = text + '<span class="time">' + nowTime() + "</span>";
      $("chat-box").appendChild(div);
      $("chat-box").scrollTop = $("chat-box").scrollHeight;
    };
    const setNote = (text) => { $("note-box").textContent = text; };
    function renderVerif(items) {
      if (!Array.isArray(items) || !items.length) {
        $("verif-list").innerHTML = '<div class="verif-item"><div><strong>#4665130</strong> (@dens3912)</div><button class="btn-cek-hsl" type="button">Cek Hasil</button></div>';
        return;
      }
      $("verif-list").innerHTML = items.map((it) => '<div class="verif-item"><div><strong>#' + it.id + '</strong> (' + (it.handle || "@dens3912") + ') — <small>' + it.status + '</small></div><button class="btn-cek-hsl" type="button">Cek Hasil</button></div>').join("");
    }
    async function cekStatus() {
      pushChat("/status", true);
      try {
        const r = await fetch("/api/status");
        const d = await r.json();
        $("token-sub").textContent = d.tokenLabel || "Token: tersambung";
        $("st-token").textContent = d.tokenStatus || "OK";
        $("st-queue").textContent = d.queueCount ?? 0;
        if (d.stats) { $("st-done").textContent = d.stats.done ?? 0; $("st-verif").textContent = d.stats.verif ?? 0; }
        renderVerif(d.verifying);
        pushChat("Status: antrean=" + (d.queueCount ?? 0) + ", token=" + d.tokenStatus);
      } catch (e) { pushChat("Error status: " + e.message); }
    }
    $("btn-api-pr").addEventListener("click", cekStatus);
    $("btn-clear-chat").addEventListener("click", () => { $("chat-box").innerHTML = ""; });
    $("btn-hapus-selesai").addEventListener("click", async () => { await fetch("/api/verifying/clear", { method: "POST" }); cekStatus(); });
    $("btn-server").addEventListener("click", async () => {
      const limit = Math.min(Math.max(parseInt($("batch-input").value, 10) || 20, 1), 100);
      $("btn-server").disabled = true;
      setNote("Mengambil " + limit + " tugas dari server PR Social...");
      try {
        const r = await fetch("/api/tasks/fetch-server", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ limit }) });
        const d = await r.json();
        if (!r.ok || !d.ok) throw new Error(d.message || "Gagal ambil server");
        $("st-queue").textContent = d.totalQueue ?? 0;
        pushChat("Ambil server: +" + d.added + " tugas (antrean: " + d.totalQueue + ")");
        setNote("Berhasil ambil " + d.added + " tugas. Total antrean di bot: " + d.totalQueue + ".");
      } catch (e) { pushChat("Error ambil server: " + e.message); setNote("Error ambil server: " + e.message); }
      finally { $("btn-server").disabled = false; }
    });
    $("btn-bot").addEventListener("click", async () => {
      if (running) return;
      running = true; $("btn-bot").disabled = true; $("btn-server").disabled = true;
      let seq = 0;
      try {
        while (true) {
          const r = await fetch("/api/tasks/next-local", { method: "POST" });
          const d = await r.json();
          $("st-queue").textContent = d.remainingQueue ?? 0;
          const task = d.task;
          if (!task || !task.id) { setNote(seq ? "Selesai mengirim " + seq + " tugas." : "Antrean bot kosong."); break; }
          seq += 1;
          pushChat("Tugas #" + task.id + (task.url ? " — " + task.url : ""));
          setNote("[" + seq + "] Mengirim tugas #" + task.id + " (sisa: " + (d.remainingQueue ?? 0) + ")...");
          const er = await fetch("/api/tasks/" + encodeURIComponent(task.id) + "/execute", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ task, handle: $("handle-input").value || "@dens3912" })
          });
          const ed = await er.json();
          if (ed.stats) { $("st-done").textContent = ed.stats.done ?? $("st-done").textContent; $("st-verif").textContent = ed.stats.verif ?? $("st-verif").textContent; }
          renderVerif(ed.verifying);
          pushChat("#" + task.id + (ed.broken || ed.status === "broken_link" ? " link rusak -> lanjut" : " selesai -> lanjut"));
          await sleep(1200);
        }
      } catch (e) { setNote("Terhenti: " + e.message); }
      finally { running = false; $("btn-bot").disabled = false; $("btn-server").disabled = false; }
    });
    cekStatus();
  </script>
</body>
</html>`;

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
      verifying: Array.isArray(parsed.verifying) ? parsed.verifying : [],
      stats: {
        nominal: Number(parsed.stats?.nominal || 0),
        done: Number(parsed.stats?.done || 0),
        verif: Number(parsed.stats?.verif ?? 5),
      },
    };
  } catch {
    return {
      queue: [],
      seenIds: [],
      verifying: [],
      stats: { nominal: 0, done: 0, verif: 5 },
    };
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

async function fetchBatchFromPrSocial(limit = 20) {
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
    const res = await fetch(url, { method: "HEAD", signal: controller.signal, redirect: "follow" });
    clearTimeout(timer);
    if (res.status === 405) {
      const getRes = await fetch(url, { method: "GET", signal: controller.signal, redirect: "follow" });
      return getRes.ok;
    }
    return res.ok;
  } catch {
    return false;
  }
}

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
      stats: store.stats,
      verifying: store.verifying,
      message: "Status OK: server aktif.",
    });
  }

  if (req.method === "POST" && pathname === "/api/verifying/clear") {
    await withLock(async () => {
      const store = await readStore();
      store.verifying = store.verifying.filter((x) => x.status !== "completed");
      await writeStore(store);
    });
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === "POST" && pathname === "/api/tasks/fetch-server") {
    try {
      const body = await readJsonBody(req);
      const requested = Number(body?.limit ?? body?.batch_size ?? 20);
      const limit = Math.min(Math.max(Number.isFinite(requested) ? requested : 20, 1), 100);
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

        store.seenIds = Array.from(seen).slice(-10000);
        await writeStore(store);
        return { added, totalQueue: store.queue.length };
      });

      return sendJson(res, 200, { ok: true, claimedCount: claimed.length, ...result });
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
      return sendJson(res, 200, { ok: true, ...out });
    } catch (err) {
      return sendJson(res, 500, { ok: false, message: err.message });
    }
  }

  const execMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/execute$/);
  if (req.method === "POST" && execMatch) {
    const id = decodeURIComponent(execMatch[1]);
    const body = await readJsonBody(req);
    const taskUrl = body?.task?.url || body?.url || "";
    const handle = body?.handle || "@dens3912";
    const alive = await checkLinkAlive(taskUrl);

    const updated = await withLock(async () => {
      const store = await readStore();
      if (alive) {
        store.stats.done += 1;
        store.stats.verif += 1;
        store.verifying.unshift({ id, handle, status: "verifying" });
        store.verifying = store.verifying.slice(0, 20);
      }
      await writeStore(store);
      return store;
    });

    if (!alive) {
      return sendJson(res, 200, {
        ok: false,
        id,
        status: "broken_link",
        broken: true,
        stats: updated.stats,
        verifying: updated.verifying,
      });
    }

    return sendJson(res, 200, {
      ok: true,
      id,
      status: "completed",
      broken: false,
      stats: updated.stats,
      verifying: updated.verifying,
    });
  }

  const targetFile = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const filePath = path.resolve(PUBLIC_DIR, targetFile);
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== PUBLIC_DIR) {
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
