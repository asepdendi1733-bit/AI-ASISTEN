'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');

const app = express();
const PORT = Number(process.env.PORT || 8080);
const DATA_DIR = path.join(__dirname, 'data');
const VAULT_FILE = path.join(DATA_DIR, 'app_vault.json');

app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

fs.mkdirSync(DATA_DIR, { recursive: true });

const DEFAULT_VAULT = {
  token: '',
  baseUrl: 'https://api.pr.social/api/v1',
  program: '',
  queue: [],
  activeTask: null,
  botQueue: [],
  history: [],
  stats: {
    fetched: 0,
    submitted: 0,
    verified: 0,
    ignored: 0,
    canceled: 0,
    nominal: 0
  }
};

function cloneDefaultVault() {
  return JSON.parse(JSON.stringify(DEFAULT_VAULT));
}

function readVault() {
  try {
    if (!fs.existsSync(VAULT_FILE)) {
      const fresh = cloneDefaultVault();
      writeVault(fresh);
      return fresh;
    }
    const raw = JSON.parse(fs.readFileSync(VAULT_FILE, 'utf8'));
    const fresh = cloneDefaultVault();
    return {
      ...fresh,
      ...raw,
      queue: Array.isArray(raw.queue) ? raw.queue : [],
      botQueue: Array.isArray(raw.botQueue) ? raw.botQueue : [],
      history: Array.isArray(raw.history) ? raw.history : [],
      stats: { ...fresh.stats, ...(raw.stats || {}) }
    };
  } catch {
    return cloneDefaultVault();
  }
}

function writeVault(data) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmpFile = `${VAULT_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2));
  fs.renameSync(tmpFile, VAULT_FILE);
}

function getEffectiveToken(vault) {
  return String(vault.token || process.env.PR_SOCIAL_TOKEN || '').trim();
}

function maskToken(token) {
  const t = String(token || '').trim();
  if (!t) return '';
  if (t.length <= 10) return `${t.slice(0, 3)}***`;
  return `${t.slice(0, 7)}...${t.slice(-4)}`;
}

function normalizeAccount(raw) {
  return String(raw || '').trim().replace(/^@+/, '').replace(/\s+/g, '');
}

function normalizeGeminiModel(rawModel) {
  const cleaned = String(rawModel || 'gemini-3.5-flash-lite')
    .trim()
    .replace(/^models\//i, '');
  return cleaned || 'gemini-3.5-flash-lite';
}

function buildPrHeaders(vault, includeJson = false) {
  const headers = { Accept: 'application/json' };
  if (includeJson) headers['Content-Type'] = 'application/json';
  const program = String(vault.program || process.env.PR_SOCIAL_PROGRAM || '').trim();
  if (program) headers['X-PR-Program'] = program;
  return headers;
}

async function callPrApi(vault, endpoint, { method = 'GET', query = {}, body = null } = {}) {
  const token = getEffectiveToken(vault);
  if (!token) {
    const err = new Error('Token PR Sosial belum diatur.');
    err.status = 400;
    throw err;
  }

  const baseUrl = String(
    vault.baseUrl || process.env.PR_SOCIAL_BASE_URL || 'https://api.pr.social/api/v1'
  ).replace(/\/+$/, '');
  const cleanEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  const url = new URL(`${baseUrl}${cleanEndpoint}`);
  url.searchParams.set('api_token', token);

  for (const [k, v] of Object.entries(query || {})) {
    if (v !== undefined && v !== null && String(v) !== '') {
      url.searchParams.set(k, String(v));
    }
  }

  const resp = await fetch(url.toString(), {
    method,
    headers: buildPrHeaders(vault, Boolean(body)),
    body: body ? JSON.stringify(body) : undefined
  });

  const rawText = await resp.text();
  let data = null;
  try {
    data = rawText ? JSON.parse(rawText) : null;
  } catch {
    data = { raw: rawText };
  }

  if (!resp.ok) {
    const err = new Error(data?.error || data?.message || `PR.SOCIAL HTTP ${resp.status}`);
    err.status = resp.status;
    err.retryAfter = data?.retry_after;
    err.data = data;
    throw err;
  }

  if (data && typeof data === 'object' && data.error) {
    const err = new Error(String(data.error));
    err.status = 400;
    err.retryAfter = data.retry_after;
    err.data = data;
    throw err;
  }

  return data;
}

function collectTextDeep(node, parts, seen) {
  if (!node || typeof node !== 'object') return;
  if (seen.has(node)) return;
  seen.add(node);
  if (node.type === 'thought') return;

  if (typeof node.text === 'string' && node.text.trim()) parts.push(node.text.trim());
  if (typeof node.output_text === 'string' && node.output_text.trim()) {
    parts.push(node.output_text.trim());
  }

  if (Array.isArray(node)) {
    for (const item of node) collectTextDeep(item, parts, seen);
    return;
  }
  for (const key of ['outputs', 'content', 'parts', 'candidates', 'message']) {
    if (node[key] !== undefined) collectTextDeep(node[key], parts, seen);
  }
}

function extractInteractionText(data) {
  if (!data || typeof data !== 'object') return '';
  if (typeof data.output_text === 'string' && data.output_text.trim()) {
    return data.output_text.trim();
  }
  const outputs = Array.isArray(data.outputs) ? data.outputs : [];
  const parts = [];
  for (const item of outputs) {
    if (!item || typeof item !== 'object' || item.type === 'thought') continue;
    if (typeof item.text === 'string' && item.text.trim()) parts.push(item.text.trim());
    if (Array.isArray(item.content)) {
      for (const c of item.content) {
        if (!c || typeof c !== 'object' || c.type === 'thought') continue;
        if (typeof c.text === 'string' && c.text.trim()) parts.push(c.text.trim());
      }
    }
  }
  if (parts.length > 0) return [...new Set(parts)].join('\n').trim();

  const deep = [];
  collectTextDeep(data, deep, new WeakSet());
  return [...new Set(deep)].join('\n').trim();
}

function extractGenerateContentText(data) {
  const candidates = Array.isArray(data?.candidates) ? data.candidates : [];
  const parts = [];
  for (const cand of candidates) {
    const contentParts = cand?.content?.parts;
    if (Array.isArray(contentParts)) {
      for (const p of contentParts) {
        if (typeof p?.text === 'string' && p.text.trim()) parts.push(p.text.trim());
      }
    }
  }
  return parts.join('\n').trim();
}

async function callGeminiChat(messages, systemPrompt) {
  const apiKey = String(process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return null;

  const model = normalizeGeminiModel(process.env.GEMINI_MODEL);
  const useInteractions =
    String(process.env.GEMINI_USE_INTERACTIONS || 'true').toLowerCase() === 'true';
  const transcript = messages
    .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`)
    .join('\n');

  let lastInteractionError = '';

  if (useInteractions) {
    const resp = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({ model, system_instruction: systemPrompt, input: transcript })
    });
    const rawText = await resp.text();
    let data = null;
    try {
      data = rawText ? JSON.parse(rawText) : null;
    } catch {
      data = null;
    }

    if (resp.ok) {
      const text = extractInteractionText(data);
      if (text) return { text, provider: 'gemini-interactions', model };
      lastInteractionError = 'Respon Gemini selesai tapi teks kosong';
    } else {
      lastInteractionError = data?.error?.message || `Gemini HTTP ${resp.status}`;
      if (resp.status !== 404 && resp.status !== 400) throw new Error(lastInteractionError);
    }
  }

  const contents = messages.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: String(m.content || '') }]
  }));

  const resp = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents
      })
    }
  );
  const rawText = await resp.text();
  let data = null;
  try {
    data = rawText ? JSON.parse(rawText) : null;
  } catch {
    data = null;
  }

  if (!resp.ok) {
    const msg = data?.error?.message || `Gemini HTTP ${resp.status}`;
    throw new Error(lastInteractionError ? `${lastInteractionError}; fallback: ${msg}` : msg);
  }
  const text = extractGenerateContentText(data);
  if (!text) throw new Error(lastInteractionError || 'Respon Gemini kosong.');
  return { text, provider: 'gemini-generateContent', model };
}

async function callOpenAiChat(messages, systemPrompt) {
  const apiKey = String(process.env.OPENAI_API_KEY || '').trim();
  if (!apiKey) return null;

  const model = String(process.env.OPENAI_MODEL || 'gpt-4o-mini').trim();
  const resp = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      messages: [{ role: 'system', content: systemPrompt }, ...messages]
    })
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data?.error?.message || `OpenAI HTTP ${resp.status}`);
  const text = data?.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error('Respon OpenAI kosong.');
  return { text, provider: 'openai', model };
}

async function callLlmChat(messages, systemPrompt) {
  const hasGemini = Boolean(String(process.env.GEMINI_API_KEY || '').trim());
  const hasOpenAi = Boolean(String(process.env.OPENAI_API_KEY || '').trim());
  if (!hasGemini && !hasOpenAi) {
    return {
      fallback: true,
      reply: 'Key AI belum diset. Tetap bisa pakai /status, /antrean, /batch, /ambil, /cek, atau /rusak.'
    };
  }
  if (hasGemini) {
    try {
      const res = await callGeminiChat(messages, systemPrompt);
      if (res) return { fallback: false, reply: res.text, meta: res };
    } catch (err) {
      if (!hasOpenAi) {
        return { fallback: true, reply: `AI sedang bermasalah (${err.message}).` };
      }
    }
  }
  try {
    const res = await callOpenAiChat(messages, systemPrompt);
    if (res) return { fallback: false, reply: res.text, meta: res };
  } catch (err) {
    return { fallback: true, reply: `AI sedang bermasalah (${err.message}).` };
  }
  return { fallback: true, reply: 'AI tidak mengembalikan balasan.' };
}

// --- Token & Meta ---
function handleGetTokenStatus(req, res) {
  const vault = readVault();
  const effective = getEffectiveToken(vault);
  const source = vault.token ? 'vault' : process.env.PR_SOCIAL_TOKEN ? 'env' : 'none';
  return res.json({
    ok: true,
    hasToken: Boolean(effective),
    source,
    maskedToken: maskToken(effective),
    baseUrl: vault.baseUrl,
    program: vault.program || String(process.env.PR_SOCIAL_PROGRAM || '').trim()
  });
}

function handleSaveToken(req, res) {
  try {
    const vault = readVault();
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const rawToken = body.token ?? body.prToken ?? body.apiKey ?? body.value ?? '';
    const token = String(rawToken || '').trim();
    const envToken = String(process.env.PR_SOCIAL_TOKEN || '').trim();

    if (!token && !envToken) {
      return res.status(400).json({ ok: false, error: 'Token PR Sosial tidak boleh kosong.' });
    }

    if (token) vault.token = token;
    if (body.baseUrl && String(body.baseUrl).trim()) vault.baseUrl = String(body.baseUrl).trim();
    if (body.program !== undefined) vault.program = String(body.program).trim();
    writeVault(vault);

    const effective = getEffectiveToken(vault);
    return res.json({
      ok: true,
      hasToken: Boolean(effective),
      source: vault.token ? 'vault' : 'env',
      maskedToken: maskToken(effective),
      baseUrl: vault.baseUrl,
      program: vault.program
    });
  } catch (err) {
    console.error('SAVE_TOKEN_ERROR:', err);
    return res.status(500).json({ ok: false, error: err.message || 'Gagal menyimpan token.' });
  }
}

function handleDeleteToken(req, res) {
  try {
    const vault = readVault();
    vault.token = '';
    writeVault(vault);
    const envToken = String(process.env.PR_SOCIAL_TOKEN || '').trim();
    return res.json({
      ok: true,
      hasToken: Boolean(envToken),
      source: envToken ? 'env' : 'none',
      maskedToken: maskToken(envToken)
    });
  } catch (err) {
    console.error('DELETE_TOKEN_ERROR:', err);
    return res.status(500).json({ ok: false, error: err.message || 'Gagal menghapus token.' });
  }
}

app.get('/api/meta', (req, res) => {
  const vault = readVault();
  const effective = getEffectiveToken(vault);
  res.json({
    ok: true,
    hasToken: Boolean(effective),
    tokenSource: vault.token ? 'vault' : process.env.PR_SOCIAL_TOKEN ? 'env' : 'none',
    maskedToken: maskToken(effective),
    geminiConfigured: Boolean(String(process.env.GEMINI_API_KEY || '').trim()),
    openaiConfigured: Boolean(String(process.env.OPENAI_API_KEY || '').trim()),
    geminiModel: normalizeGeminiModel(process.env.GEMINI_MODEL),
    baseUrl: vault.baseUrl,
    program: vault.program || String(process.env.PR_SOCIAL_PROGRAM || '').trim(),
    stats: vault.stats,
    queueCount: vault.queue.length,
    activeTask: vault.activeTask || null
  });
});

app.get('/api/vault/token', handleGetTokenStatus);
app.get('/api/token', handleGetTokenStatus);
app.get('/api/pr/token', handleGetTokenStatus);

app.post('/api/vault/token', handleSaveToken);
app.post('/api/vault/save', handleSaveToken);
app.post('/api/token', handleSaveToken);
app.post('/api/pr/token', handleSaveToken);

app.delete('/api/vault/token', handleDeleteToken);
app.delete('/api/token', handleDeleteToken);
app.delete('/api/pr/token', handleDeleteToken);

// --- PR.SOCIAL Services & Accounts ---
async function fetchActiveServices(vault) {
  const data = await callPrApi(vault, '/services', { method: 'GET' });
  const list = Array.isArray(data?.services) ? data.services : [];
  return list.filter((s) => {
    const sid = Number(s?.service_id);
    const active = s?.active === undefined ? true : Boolean(s.active);
    const avail = s?.available === undefined ? 1 : Number(s.available);
    return Number.isFinite(sid) && sid > 0 && active && avail > 0;
  });
}

app.get('/api/pr/services', async (req, res) => {
  const vault = readVault();
  try {
    const services = await fetchActiveServices(vault);
    res.json({ ok: true, services });
  } catch (err) {
    res.status(err.status || 500).json({ ok: false, error: err.message, retry_after: err.retryAfter });
  }
});

app.get('/api/pr/accounts', async (req, res) => {
  const vault = readVault();
  try {
    const data = await callPrApi(vault, '/accounts', {
      method: 'GET',
      query: { platform: req.query.platform, status: req.query.status || 'active', limit: 200 }
    });
    res.json({ ok: true, ...data });
  } catch (err) {
    res.status(err.status || 500).json({ ok: false, error: err.message, retry_after: err.retryAfter });
  }
});

async function resolveAccountInfo(vault, requestedAccount) {
  const clean = normalizeAccount(requestedAccount);
  if (!clean) return { account: '', matched: false, platform: '', candidates: [] };
  try {
    const data = await callPrApi(vault, '/accounts', {
      method: 'GET',
      query: { status: 'active', limit: 200 }
    });
    const list = Array.isArray(data?.accounts)
      ? data.accounts
      : Array.isArray(data?.data)
        ? data.data
        : [];
    const found = list.find((a) =>
      [a?.account, a?.username, a?.identity, a?.account_identity, a?.name]
        .filter(Boolean)
        .some((v) => normalizeAccount(v).toLowerCase() === clean.toLowerCase())
    );
    if (found) {
      return {
        account: clean,
        matched: true,
        platform: String(found.platform || '').toLowerCase(),
        candidates: list
      };
    }
    return { account: clean, matched: false, platform: '', candidates: list };
  } catch {
    return { account: clean, matched: false, platform: '', candidates: [] };
  }
}

// --- Batch Pull dari PR.SOCIAL (/getOrders) ---
async function handleBatchFetch(req, res) {
  const vault = readVault();
  const rawServiceId = req.body?.service_id ?? req.body?.serviceId;
  const scanAll =
    rawServiceId === undefined ||
    rawServiceId === null ||
    String(rawServiceId).trim() === '' ||
    String(rawServiceId).trim().toLowerCase() === 'all' ||
    Number(rawServiceId) === 0;
  const count = Math.min(200, Math.max(1, Number(req.body?.count ?? 50)));
  const requestedAccount = normalizeAccount(req.body?.account);

  try {
    const accInfo = await resolveAccountInfo(vault, requestedAccount);
    const activeServices = await fetchActiveServices(vault);
    const activeMap = new Map(activeServices.map((s) => [Number(s.service_id), s]));

    let candidateIds = [];
    if (!scanAll) {
      const sid = Number(rawServiceId);
      if (!Number.isFinite(sid) || sid <= 0) {
        return res.status(400).json({ ok: false, error: 'service_id wajib diisi (angka atau all).' });
      }
      if (activeMap.size > 0 && !activeMap.has(sid)) {
        return res.status(400).json({
          ok: false,
          error: `service_id_invalid: layanan #${sid} tidak aktif atau tidak ada di /services.`
        });
      }
      candidateIds = [sid];
    } else {
      const filtered = accInfo.platform
        ? activeServices.filter((s) => String(s?.platform || '').toLowerCase() === accInfo.platform)
        : activeServices;
      candidateIds = (filtered.length ? filtered : activeServices)
        .map((s) => Number(s.service_id))
        .slice(0, 8);
    }

    if (!candidateIds.length) {
      return res.status(400).json({ ok: false, error: 'Tidak ada layanan aktif di /services.' });
    }

    const seenKeys = new Set(vault.queue.map((t) => `${t.order_id}:${t.account}`));
    if (vault.activeTask) {
      seenKeys.add(`${vault.activeTask.order_id}:${vault.activeTask.account}`);
    }

    const added = [];
    const errors = [];
    let lastMeta = {};

    for (const sid of candidateIds) {
      const remaining = count - added.length;
      if (remaining <= 0) break;

      try {
        const body = { service_id: sid, count: remaining };
        if (accInfo.account) {
          body.account = accInfo.account;
          body.account_identity = accInfo.account;
        }

        const data = await callPrApi(vault, '/getOrders', { method: 'POST', body });
        lastMeta = data || {};
        const orders = Array.isArray(data?.orders) ? data.orders : [];

        for (const o of orders) {
          const orderAccount = normalizeAccount(o.account);
          const finalAccount = accInfo.account || orderAccount;
          const key = `${o.order_id}:${finalAccount}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            vault.queue.push({
              uid: crypto.randomUUID(),
              order_id: o.order_id,
              url: o.url,
              account: finalAccount,
              source_account: orderAccount,
              reward: Number(o.reward || 0),
              hold_days: o.hold_days ?? null,
              service_id: data.service_id || sid,
              platform: data.platform || '',
              action: data.action || '',
              ttl: Number(data.ttl || 600),
              claimedAt: null,
              fetchedAt: new Date().toISOString()
            });
            added.push(o);
          }
        }
      } catch (err) {
        errors.push({ service_id: sid, error: err.message, retry_after: err.retryAfter });
        if (!scanAll) break;
        if (err.message === 'account_not_confirmed') break;
      }
    }

    if (!added.length && errors.length) {
      const first = errors[0];
      return res.status(400).json({
        ok: false,
        error: first.error,
        retry_after: first.retry_after,
        triedServices: candidateIds,
        accountSent: accInfo.account,
        accountMatched: accInfo.matched,
        errors
      });
    }

    vault.stats.fetched += added.length;
    writeVault(vault);

    res.json({
      ok: true,
      scanAll,
      triedServices: candidateIds,
      accountSent: accInfo.account,
      accountMatched: accInfo.matched,
      issued: Number(lastMeta?.issued ?? added.length),
      addedCount: added.length,
      queueCount: vault.queue.length,
      skipped: Array.isArray(lastMeta?.skipped) ? lastMeta.skipped : [],
      errors,
      activeTask: vault.activeTask || null
    });
  } catch (err) {
    res.status(err.status || 500).json({
      ok: false,
      error: err.message,
      retry_after: err.retryAfter
    });
  }
}

app.post('/api/tasks/fetch-server', handleBatchFetch);
app.post('/api/tasks/batch', handleBatchFetch);

// --- Ambil 1 Tugas per 1 dari Antrean Batch ---
app.get('/api/tasks/queue', (req, res) => {
  const vault = readVault();
  res.json({
    ok: true,
    queueCount: vault.queue.length,
    activeTask: vault.activeTask || null,
    preview: vault.queue.slice(0, 10)
  });
});

function popNextTask(vault, preferredAccount = '') {
  if (vault.activeTask) return vault.activeTask;
  if (!vault.queue.length) return null;

  const target = normalizeAccount(preferredAccount).toLowerCase();
  let idx = 0;
  if (target) {
    const foundIdx = vault.queue.findIndex(
      (t) => normalizeAccount(t.account).toLowerCase() === target
    );
    if (foundIdx >= 0) idx = foundIdx;
  }

  const [nextTask] = vault.queue.splice(idx, 1);
  if (!nextTask) return null;
  if (preferredAccount) nextTask.account = normalizeAccount(preferredAccount);
  nextTask.claimedAt = new Date().toISOString();
  vault.activeTask = nextTask;
  return nextTask;
}

function handleClaimOne(req, res) {
  const vault = readVault();
  const preferredAccount = normalizeAccount(req.body?.account ?? req.query?.account);

  if (vault.activeTask) {
    return res.json({
      ok: true,
      alreadyActive: true,
      task: vault.activeTask,
      queueCount: vault.queue.length
    });
  }

  const nextTask = popNextTask(vault, preferredAccount);
  if (!nextTask) {
    return res.json({ ok: true, task: null, queueCount: 0, message: 'Antrean batch kosong.' });
  }

  writeVault(vault);
  res.json({
    ok: true,
    task: nextTask,
    queueCount: vault.queue.length
  });
}

app.post('/api/tasks/claim', handleClaimOne);
app.get('/api/tasks/next', handleClaimOne);

app.post('/api/tasks/reset-active', (req, res) => {
  const vault = readVault();
  const requeue = Boolean(req.body?.requeue);
  if (vault.activeTask && requeue) {
    const t = { ...vault.activeTask, claimedAt: null };
    vault.queue.unshift(t);
  }
  vault.activeTask = null;
  writeVault(vault);
  res.json({ ok: true, queueCount: vault.queue.length, activeTask: null });
});

// --- Lapor Selesai 1 Tugas ---
app.post('/api/tasks/submit', async (req, res) => {
  const vault = readVault();
  const task = req.body?.task || vault.activeTask;
  const orderId = Number(req.body?.order_id ?? task?.order_id);
  const account = normalizeAccount(req.body?.account ?? task?.account);
  const autoNext = req.body?.autoNext !== false;

  if (!orderId || !account) {
    return res.status(400).json({ ok: false, error: 'order_id dan account wajib ada.' });
  }

  try {
    const data = await callPrApi(vault, '/report', {
      method: 'POST',
      body: { reports: [{ order_id: orderId, account }] }
    });

    const firstResult = Array.isArray(data?.results) ? data.results[0] : null;
    if (firstResult?.error) {
      return res.status(400).json({ ok: false, error: firstResult.error, result: firstResult });
    }

    const reward = Number(firstResult?.reward ?? task?.reward ?? 0);
    vault.stats.submitted += 1;
    if (firstResult?.status !== 'on_check') vault.stats.verified += 1;
    vault.stats.nominal += reward;
    vault.history.unshift({
      order_id: orderId,
      account,
      url: task?.url || '',
      action: 'submitted',
      status: firstResult?.status || 'settled',
      reward,
      at: new Date().toISOString()
    });
    vault.history = vault.history.slice(0, 100);

    if (
      vault.activeTask &&
      Number(vault.activeTask.order_id) === orderId &&
      normalizeAccount(vault.activeTask.account) === account
    ) {
      vault.activeTask = null;
    }

    const nextTask = autoNext ? popNextTask(vault, account) : null;
    writeVault(vault);

    res.json({
      ok: true,
      settled: Number(data?.settled || 0),
      result: firstResult,
      stats: vault.stats,
      queueCount: vault.queue.length,
      nextTask
    });
  } catch (err) {
    res.status(err.status || 500).json({ ok: false, error: err.message, retry_after: err.retryAfter });
  }
});

// --- Penolakan / Lewat (/ignore) vs Link Rusak (/cancel) ---
async function handleReleaseTask(mode, req, res) {
  const isBrokenLink = mode === 'cancel';
  const endpoint = isBrokenLink ? '/cancel' : '/ignore';
  const statKey = isBrokenLink ? 'canceled' : 'ignored';
  const actionLabel = isBrokenLink ? 'broken_link' : 'rejected_ignore';

  const vault = readVault();
  const task = req.body?.task || vault.activeTask;
  const orderId = Number(req.body?.order_id ?? task?.order_id);
  const account = normalizeAccount(req.body?.account ?? task?.account);
  const reason = String(
    req.body?.reason || (isBrokenLink ? 'link_rusak_atau_tidak_bisa_diakses' : 'ditolak_user')
  ).trim();
  const autoNext = req.body?.autoNext !== false;

  if (!orderId || !account) {
    vault.activeTask = null;
    const nextTask = autoNext ? popNextTask(vault) : null;
    writeVault(vault);
    return res.json({
      ok: true,
      mode,
      action: actionLabel,
      stats: vault.stats,
      queueCount: vault.queue.length,
      nextTask
    });
  }

  try {
    await callPrApi(vault, endpoint, {
      method: 'GET',
      query: { order_id: orderId, account_identity: account }
    });

    vault.stats[statKey] += 1;
    vault.history.unshift({
      order_id: orderId,
      account,
      url: task?.url || '',
      action: actionLabel,
      reason,
      at: new Date().toISOString()
    });
    vault.history = vault.history.slice(0, 100);

    if (
      vault.activeTask &&
      Number(vault.activeTask.order_id) === orderId &&
      normalizeAccount(vault.activeTask.account) === account
    ) {
      vault.activeTask = null;
    }

    const nextTask = autoNext ? popNextTask(vault, account) : null;
    writeVault(vault);

    res.json({
      ok: true,
      mode,
      action: actionLabel,
      message: isBrokenLink
        ? 'Link rusak dilaporkan ke PR.SOCIAL (/cancel). Slot dilepas dan antrean siap lanjut.'
        : 'Tugas ditolak/dilepas ke PR.SOCIAL (/ignore). Slot dilepas dan antrean siap lanjut.',
      stats: vault.stats,
      queueCount: vault.queue.length,
      nextTask
    });
  } catch (err) {
    if (err.message === 'order_not_taken') {
      vault.activeTask = null;
      const nextTask = autoNext ? popNextTask(vault, account) : null;
      writeVault(vault);
      return res.json({
        ok: true,
        expired: true,
        mode,
        message: 'Tugas sudah kedaluwarsa/terlepas di server. Slot direset dan lanjut ke tugas berikutnya.',
        stats: vault.stats,
        queueCount: vault.queue.length,
        nextTask
      });
    }
    const rejectedErrors = new Set(['account_identity_invalid', 'api_token_invalid']);
    res.status(err.status || 500).json({
      ok: false,
      mode,
      rejected: rejectedErrors.has(err.message),
      error: err.message,
      retry_after: err.retryAfter
    });
  }
}

app.post('/api/tasks/ignore', (req, res) => handleReleaseTask('ignore', req, res));
app.post('/api/tasks/reject', (req, res) => handleReleaseTask('ignore', req, res));
app.post('/api/tasks/cancel', (req, res) => handleReleaseTask('cancel', req, res));
app.post('/api/tasks/broken-link', (req, res) => handleReleaseTask('cancel', req, res));

// --- Chat & Slash Commands ---
function handleSlashCommand(cmdText, vault, requestedAccount = '') {
  const cmd = cmdText.trim().split(/\s+/)[0].toLowerCase();
  if (cmd === '/status') {
    return `Token=${getEffectiveToken(vault) ? 'OK' : 'NO'}, AntreanBatch=${vault.queue.length}, Aktif=${vault.activeTask ? `#${vault.activeTask.order_id} (${vault.activeTask.account})` : 'tidak ada'}, Model=${normalizeGeminiModel(process.env.GEMINI_MODEL)}.`;
  }
  if (cmd === '/antrean') return `Sisa antrean batch: ${vault.queue.length} tugas.`;
  if (cmd === '/batch') {
    const acc =
      normalizeAccount(requestedAccount) ||
      vault.activeTask?.account ||
      vault.queue[0]?.account ||
      'akun_kamu';
    return `Panggil POST /api/tasks/batch dengan {"service_id":"all", "count":20, "account":"${acc}"}.`;
  }
  if (cmd === '/ambil') {
    if (vault.activeTask) {
      return `Tugas aktif: #${vault.activeTask.order_id} | ${vault.activeTask.account} | ${vault.activeTask.url}`;
    }
    return 'Gunakan POST /api/tasks/claim untuk mengambil 1 tugas dari antrean batch.';
  }
  if (cmd === '/cek') {
    return `Terkirim=${vault.stats.submitted}, Terverifikasi=${vault.stats.verified}, SaldoEstimasi=$${vault.stats.nominal.toFixed(4)}.`;
  }
  if (cmd === '/rusak') {
    return `Link rusak (cancel)=${vault.stats.canceled}, Ditolak/dilewati (ignore)=${vault.stats.ignored}.`;
  }
  return null;
}

app.post('/api/chat', async (req, res) => {
  const vault = readVault();
  const message = String(req.body?.message || '').trim();
  const history = Array.isArray(req.body?.history) ? req.body.history.slice(-10) : [];
  const requestedAccount = normalizeAccount(req.body?.account);
  if (!message) return res.status(400).json({ ok: false, error: 'Pesan kosong.' });

  const slashReply = handleSlashCommand(message, vault, requestedAccount);
  if (slashReply) return res.json({ ok: true, reply: slashReply, command: true, state: 'idle' });

  const systemPrompt =
    'Kamu adalah AI-ASISTEN untuk manajemen tugas PR.SOCIAL. Jawab singkat, jelas, dan dalam bahasa Indonesia.';
  const llmResult = await callLlmChat([...history, { role: 'user', content: message }], systemPrompt);

  res.json({
    ok: true,
    reply: llmResult.reply,
    fallback: Boolean(llmResult.fallback),
    meta: llmResult.meta || null,
    state: 'idle'
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`AI-ASISTEN running on http://0.0.0.0:${PORT}`);
});
