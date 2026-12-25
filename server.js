const http = require("http");
const fs = require("fs/promises");
const path = require("path");

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.resolve("./public");
const QUEUE_FILE = path.resolve("./data/bot_queue.json");
const PR_SOCIAL_BASE = (process.env.PR_SOCIAL_BASE || "https://api.pr.social/api/v1").replace(/\/+$/, "");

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
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1_000_000) req.destroy();
    });
    req.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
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
  ".ico": "image/x-icon",
};

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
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
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Forbidden");
  }

  try {
    const data = await fs.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=300",
    });
    return res.end(data);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Not Found");
  }
});

server.listen(PORT, () => {
  console.log(`Server berjalan di port ${PORT}`);
});
