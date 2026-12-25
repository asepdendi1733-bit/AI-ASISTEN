const http = require("http");
const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.PORT || 8080);
const PUBLIC_DIR = path.resolve("./public");
const DATA_DIR = path.resolve("./data");
const VAULT_FILE = path.join(DATA_DIR, "app_vault.json");
const STORE_FILE = path.join(DATA_DIR, "bot_store.json");

const DEFAULT_BASE_URL = (process.env.PR_SOCIAL_BASE || "https://api.pr.social/api/v1").replace(/\/+$/, "");

let lockChain = Promise.resolve();
function withLock(fn) {
  const next = lockChain.then(fn, fn);
  lockChain = next.catch(() => {});
  return next;
}

function maskToken(tok) {
  const s = String(tok || "").trim();
  if (!s) return "-";
  if (s.length <= 10) return s.slice(0, 3) + "***";
  return s.slice(0, 6) + "..." + s.slice(-4);
}

async function readJsonSafe(filePath, fallback) {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return { ...fallback, ...JSON.parse(raw) };
  } catch {
    return structuredClone(fallback);
  }
}

async function writeJsonSafe(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), "utf8");
  await fs.rename(tmp, filePath);
}

async function readVault() {
  return readJsonSafe(VAULT_FILE, {
    api_token: "",
    base_url: DEFAULT_BASE_URL,
    program_header: ""
  });
}

async function readStore() {
  const s = await readJsonSafe(STORE_FILE, {
    queue: [],
    seenIds: [],
    verifying: [],
    stats: { done: 0, verif: 0, earned_total: 0 }
  });
  return {
    queue: Array.isArray(s.queue) ? s.queue : [],
    seenIds: Array.isArray(s.seenIds) ? s.seenIds : [],
    verifying: Array.isArray(s.verifying) ? s.verifying : [],
    stats: {
      done: Number(s.stats?.done || 0),
      verif: Number(s.stats?.verif || 0),
      earned_total: Number(s.stats?.earned_total || 0)
    }
  };
}

function getActiveToken(vault) {
  if (vault?.api_token && String(vault.api_token).trim()) {
    return { token: String(vault.api_token).trim(), source: "app_vault" };
  }
  if (process.env.PR_SOCIAL_TOKEN && String(process.env.PR_SOCIAL_TOKEN).trim()) {
    return { token: String(process.env.PR_SOCIAL_TOKEN).trim(), source: "env" };
  }
  return { token: "", source: "none" };
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store, no-cache, must-revalidate"
  });
  res.end(JSON.stringify(payload));
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1_500_000) req.destroy();
    });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
  });
}

async function callPrSocial(pathname, { method = "GET", query = null, body = null } = {}) {
  const vault = await readVault();
  const { token } = getActiveToken(vault);
  const baseUrl = String(vault.base_url || DEFAULT_BASE_URL).replace(/\/+$/, "");

  const url = new URL(`${baseUrl}${pathname}`);
  if (query && typeof query === "object") {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    }
  }

  const headers = {
    Accept: "application/json",
    ...(token ? { Authorization: `Bearer ${token}`, "X-API-Key": token } : {}),
    ...(vault.program_header ? { "X-PR-Program": vault.program_header } : {})
  };
  if (body !== null) headers["Content-Type"] = "application/json";

  const res = await fetch(url.toString(), {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined
  });

  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

async function callLlmChat({ message, history = [], context = {} }) {
  const geminiKey = (process.env.GEMINI_API_KEY || "").trim();
  const openaiKey = (process.env.OPENAI_API_KEY || "").trim();

  const systemPrompt = [
    "Kamu adalah asisten AI pintar di aplikasi AI-ASISTEN.",
    "Jawab dalam bahasa Indonesia yang ringkas, jelas, dan praktis.",
    "Konteks bot saat ini:",
    `- Token PR Sosial OK: ${Boolean(context.token_configured)}`,
    `- Antrean bot: ${Number(context.queue_count || 0)}`,
    `- Tugas aktif: ${context.active_order_id ? "#" + context.active_order_id : "tidak ada"}`,
    `- Selesai: ${Number(context.done || 0)}, Verif: ${Number(context.verif_pending || 0)}`,
    "Jika user ingin aksi bot, arahkan ke perintah /status, /antrean, /batch, /ambil, /cek, atau /rusak tanpa mengarang hasil API."
  ].join("\n");

  const recent = Array.isArray(history) ? history.slice(-8) : [];

  if (geminiKey) {
    const model = process.env.GEMINI_MODEL || "gemini-2.5-flash";
    const contents = [
      ...recent.map((m) => ({
        role: m.from === "me" ? "user" : "model",
        parts: [{ text: String(m.text || "").slice(0, 1200) }]
      })),
      { role: "user", parts: [{ text: String(message).slice(0, 2000) }] }
    ];

    const r = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(geminiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          system_instruction: { parts: [{ text: systemPrompt }] },
          contents,
          generationConfig: { temperature: 0.4, maxOutputTokens: 400 }
        })
      }
    );
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error?.message || `gemini_http_${r.status}`);
    const text = d.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("").trim();
    return text || "Siap, ada yang bisa kubantu?";
  }

  if (openaiKey) {
    const model = process.env.OPENAI_MODEL || "gpt-4o-mini";
    const messages = [
      { role: "system", content: systemPrompt },
      ...recent.map((m) => ({
        role: m.from === "me" ? "user" : "assistant",
        content: String(m.text || "").slice(0, 1200)
      })),
      { role: "user", content: String(message).slice(0, 2000) }
    ];

    const r = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${openaiKey}`
      },
      body: JSON.stringify({ model, temperature: 0.4, messages })
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error?.message || `openai_http_${r.status}`);
    return d.choices?.[0]?.message?.content?.trim() || "Siap, ada yang bisa kubantu?";
  }

  return null;
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon"
};

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const pathname = urlObj.pathname;

  if (req.method === "GET" && pathname === "/health") {
    return sendJson(res, 200, { ok: true, status: "healthy" });
  }

  if (req.method === "GET" && pathname === "/api/meta") {
    const vault = await readVault();
    const { token, source } = getActiveToken(vault);
    const store = await readStore();
    return sendJson(res, 200, {
      ok: true,
      token_configured: Boolean(token),
      token_source: source,
      token_masked: token ? maskToken(token) : "-",
      base_url: vault.base_url || DEFAULT_BASE_URL,
      program_header: vault.program_header || "",
      queue_count: store.queue.length,
      stats: {
        totalTrafficEarnedUsd: store.stats.earned_total,
        done: store.stats.done,
        verif: store.stats.verif
      }
    });
  }

  if (req.method === "POST" && pathname === "/api/settings/token") {
    const body = await readBody(req);
    const updated = await withLock(async () => {
      const cur = await readVault();
      const next = {
        api_token: body.api_token !== undefined ? String(body.api_token || "").trim() : cur.api_token,
        base_url: body.base_url ? String(body.base_url).trim().replace(/\/+$/, "") : cur.base_url,
        program_header: body.program_header !== undefined ? String(body.program_header || "").trim() : cur.program_header
      };
      await writeJsonSafe(VAULT_FILE, next);
      return next;
    });
    const { token } = getActiveToken(updated);
    return sendJson(res, 200, {
      ok: true,
      token_configured: Boolean(token),
      token_masked: token ? maskToken(token) : "-"
    });
  }

  if (req.method === "DELETE" && pathname === "/api/settings/token") {
    await withLock(async () => {
      const cur = await readVault();
      await writeJsonSafe(VAULT_FILE, { ...cur, api_token: "" });
    });
    return sendJson(res, 200, { ok: true, token_configured: false, token_masked: "-" });
  }

  if (req.method === "POST" && pathname === "/api/tasks/fetch-server") {
    const body = await readBody(req);
    const limit = Math.min(200, Math.max(1, Number(body.limit || 30)));
    const serviceId = Number(body.service_id || 2);
    const account = String(body.account_identity || "dens3912").trim();

    const claimed = [];
    for (let i = 0; i < limit; i++) {
      const r = await callPrSocial("/getOrder", {
        query: { service_id: serviceId, account_identity: account }
      });
      const t = r.data?.response || r.data?.order || r.data;
      const orderId = t?.id ?? t?.order_id;
      if (!r.ok || !orderId) break;
      claimed.push({
        id: String(orderId),
        url: t.url || t.link || "",
        reward: t.reward ?? null,
        account
      });
    }

    const result = await withLock(async () => {
      const store = await readStore();
      const seen = new Set(store.seenIds.map(String));
      let added = 0;
      for (const item of claimed) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        store.queue.push(item);
        added += 1;
      }
      store.seenIds = Array.from(seen).slice(-10000);
      await writeJsonSafe(STORE_FILE, store);
      return { added, totalQueue: store.queue.length };
    });

    return sendJson(res, 200, {
      ok: true,
      claimedCount: claimed.length,
      tasks: claimed,
      ...result
    });
  }

  if (req.method === "GET" && pathname === "/api/getOrder") {
    const serviceId = urlObj.searchParams.get("service_id") || "2";
    const account = urlObj.searchParams.get("account_identity") || "dens3912";
    const r = await callPrSocial("/getOrder", { query: { service_id: serviceId, account_identity: account } });
    return sendJson(res, r.ok ? 200 : r.status || 400, r.data);
  }

  if (req.method === "POST" && pathname === "/api/submit") {
    const body = await readBody(req);
    const r = await callPrSocial("/submit", { method: "POST", body });
    return sendJson(res, r.ok ? 200 : 200, { ok: r.ok, ...r.data });
  }

  if (req.method === "GET" && pathname === "/api/check") {
    const orderId = urlObj.searchParams.get("order_id") || "";
    const account = urlObj.searchParams.get("account_identity") || "dens3912";
    const r = await callPrSocial("/check", { query: { order_id: orderId, account_identity: account } });
    return sendJson(res, r.ok ? 200 : 200, { ok: r.ok, ...r.data });
  }

  if (req.method === "GET" && pathname === "/api/cancel") {
    const orderId = urlObj.searchParams.get("order_id") || "";
    const account = urlObj.searchParams.get("account_identity") || "dens3912";
    const r = await callPrSocial("/cancel", { query: { order_id: orderId, account_identity: account } });
    return sendJson(res, r.ok ? 200 : 200, { ok: r.ok, ...r.data });
  }

  if (req.method === "GET" && pathname === "/api/ignore") {
    const orderId = urlObj.searchParams.get("order_id") || "";
    const account = urlObj.searchParams.get("account_identity") || "dens3912";
    const r = await callPrSocial("/ignore", { query: { order_id: orderId, account_identity: account } });
    return sendJson(res, r.ok ? 200 : 200, { ok: r.ok, ...r.data });
  }

  if (req.method === "POST" && pathname === "/api/chat") {
    const body = await readBody(req);
    const message = String(body.message || "").trim();
    if (!message) return sendJson(res, 400, { ok: false, error: "empty_message" });

    try {
      const reply = await callLlmChat({
        message,
        history: body.history || [],
        context: body.context || {}
      });
      if (!reply) {
        return sendJson(res, 200, {
          ok: true,
          fallback: true,
          reply: "Key AI belum diset di Railway (GEMINI_API_KEY atau OPENAI_API_KEY). Tetap bisa pakai /status, /antrean, /batch, /ambil, /cek, atau /rusak."
        });
      }
      return sendJson(res, 200, { ok: true, reply });
    } catch (e) {
      return sendJson(res, 200, {
        ok: true,
        fallback: true,
        reply: `AI sedang bermasalah (${e.message}). Pakai /status, /antrean, /batch, /ambil, /cek, atau /rusak.`
      });
    }
  }

  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const filePath = path.resolve(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Forbidden");
  }

  try {
    const data = await fs.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Cache-Control": ext === ".html" ? "no-store, no-cache, must-revalidate" : "public, max-age=300"
    });
    return res.end(data);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Not Found");
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`AI-ASISTEN running on http://0.0.0.0:${PORT}`);
});
