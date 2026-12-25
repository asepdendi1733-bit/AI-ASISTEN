import express from "express";
import fs from "fs/promises";
import path from "path";

const router = express.Router();
const QUEUE_FILE = path.resolve("./data/bot_queue.json");
const PR_SOCIAL_BASE = "https://api.pr.social/api/v1"; // sesuai screenshot[span_1](start_span)[span_1](end_span)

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

// Helper panggil API PR Social (sesuaikan endpoint & header token aslimu)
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

// 1. TOMBOL "Ambil dari Server PR Social" -> klaim batch & simpan ke daftar bot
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

// 2. TOMBOL "Ambil Tugas dari Bot Saya" -> ambil 1 tugas terdepan dari daftar bot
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

// 3. Eksekusi 1 tugas -> cek link rusak, kalau rusak balikin broken_link biar UI lanjut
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

  // Di sini taruh aksi utama tugas (misal lapor/submit ke PR Social)
  return res.json({
    ok: true,
    id,
    status: "completed",
    broken: false,
  });
});

export default router;
