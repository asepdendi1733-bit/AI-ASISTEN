const express = require("express");
const fs = require("fs/promises");
const path = require("path");

const app = express();
const router = express.Router();

const PORT = process.env.PORT || 3000;
const QUEUE_FILE = path.resolve("./data/bot_queue.json");
const PR_SOCIAL_BASE = process.env.PR_SOCIAL_BASE || "https://api.pr.social/api/v1";

app.use(express.json());
app.use(express.static(path.resolve("./public")));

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

async function fetchBatchFromPrSocial(limit = 5) {
  const token = process.env.PR_SOCIAL_TOKEN;
  const res = await fetch(`${PR_SOCIAL_BASE}/tasks/claim`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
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

router.get("/api/status", async (req, res) => {
  const store = await readStore();
  res.json({
    ok: true,
    tokenStatus: process.env.PR_SOCIAL_TOKEN ? "OK" : "MISSING",
    tokenLabel: process.env.PR_SOCIAL_TOKEN ? "Token: tersambung" : "Token: belum diatur",
    queueCount: store.queue.length,
    message: "Status OK: server aktif.",
  });
});

router.post("/api/tasks/fetch-server", async (req, res) => {
  try {
    const requested = Number(req.body?.limit ?? req.body?.batch_size ?? 5);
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

    res.json({
      ok: true,
      claimedCount: claimed.length,
      added: result.added,
      totalQueue: result.totalQueue,
    });
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message });
  }
});

router.post("/api/tasks/next-local", async (req, res) => {
  try {
    const out = await withLock(async () => {
      const store = await readStore();
      const task = store.queue.shift() || null;
      await writeStore(store);
      return { task, remainingQueue: store.queue.length };
    });

    res.json({ ok: true, task: out.task, remainingQueue: out.remainingQueue });
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message });
  }
});

router.post("/api/tasks/:id/execute", async (req, res) => {
  const { id } = req.params;
  const taskUrl = req.body?.task?.url || req.body?.url || "";

  const alive = await checkLinkAlive(taskUrl);
  if (!alive) {
    return res.json({
      ok: false,
      id,
      status: "broken_link",
      broken: true,
      message: "Link rusak atau tidak dapat diakses",
    });
  }

  return res.json({
    ok: true,
    id,
    status: "completed",
    broken: false,
  });
});

app.use(router);

app.listen(PORT, () => {
  console.log(`Server berjalan di port ${PORT}`);
});
