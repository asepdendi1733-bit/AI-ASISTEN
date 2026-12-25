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
  botQueue: [],
  history: [],
  stats: {
    fetched: 0,
    submitted: 0,
    verified: 0,
    ignored: 0,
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
      fs.writeFileSync(VAULT_FILE, JSON.stringify(fresh, null, 2));
      return fresh;
    }
    const raw = JSON.parse(fs.readFileSync(VAULT_FILE, 'utf8'));
    const fresh = cloneDefaultVault();
    return {
      ...fresh,
      ...raw,
      stats: { ...fresh.stats, ...(raw.stats || {}) }
    };
  } catch {
    return cloneDefaultVault();
  }
}

function writeVault(data) {
  fs.writeFileSync(VAULT_FILE, JSON.stringify(data, null, 2));
}

function getEffectiveToken(vault) {
  return String(vault.token || process.env.PR_SOCIAL_TOKEN || '').trim();
}

function normalizeGeminiModel(rawModel) {
  const cleaned = String(rawModel || 'gemini-3.5-flash-lite')
    .trim()
    .replace(/^models\//i, '');
  return cleaned || 'gemini-3.5-flash-lite';
}

function buildPrHeaders(vault) {
  const token = getEffectiveToken(vault);
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json'
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
    headers['X-API-Key'] = token;
  }
  const program = String(vault.program || process.env.PR_SOCIAL_PROGRAM || '').trim();
  if (program) {
    headers['X-PR-Program'] = program;
  }
  return headers;
}

async function callPrSocial(vault, endpoint, method = 'GET', body = null) {
  const token = getEffectiveToken(vault);
  if (!token) {
    const err = new Error('Token PR Sosial belum diatur.');
    err.status = 400;
    throw err;
  }
  const baseUrl = String(vault.baseUrl || 'https://api.pr.social/api/v1').replace(/\/+$/, '');
  const cleanEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  const url = `${baseUrl}${cleanEndpoint}`;

  const resp = await fetch(url, {
    method,
    headers: buildPrHeaders(vault),
    body: body ? JSON.stringify(body) : undefined
  });

  const text = await resp.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }

  if (!resp.ok) {
    const err = new Error(data?.message || data?.error || `PR Sosial HTTP ${resp.status}`);
    err.status = resp.status;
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

  if (typeof node.text === 'string' && node.text.trim()) {
    parts.push(node.text.trim());
  }
  if (typeof node.output_text === 'string' && node.output_text.trim()) {
    parts.push(node.output_text.trim());
  }

  if (Array.isArray(node)) {
    for (const item of node) collectTextDeep(item, parts, seen);
    return;
  }

  for (const key of ['outputs', 'content', 'parts', 'candidates', 'message']) {
    if (node[key] !== undefined) {
      collectTextDeep(node[key], parts, seen);
    }
  }
}

function extractInteractionText(data) {
  if (!data || typeof data !== 'object') return '';
  if (typeof data.output_text === 'string' && data.output_text.trim()) {
    return data.output_text.trim();
  }

  const outputs = Array.isArray(data.outputs) ? data.outputs : [];
  const parts = [];
  const seen = new WeakSet();

  for (const item of outputs) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'thought') continue;

    if (typeof item.text === 'string' && item.text.trim()) {
      parts.push(item.text.trim());
    }
    if (Array.isArray(item.content)) {
      for (const c of item.content) {
        if (!c || typeof c !== 'object') continue;
        if (c.type === 'thought') continue;
        if (typeof c.text === 'string' && c.text.trim()) {
          parts.push(c.text.trim());
        }
      }
    }
  }

  if (parts.length > 0) {
    return [...new Set(parts)].join('\n').trim();
  }

  const deepParts = [];
  collectTextDeep(data, deepParts, seen);
  return [...new Set(deepParts)].join('\n').trim();
}

function extractGenerateContentText(data) {
  const candidates = Array.isArray(data?.candidates) ? data.candidates : [];
  const parts = [];
  for (const cand of candidates) {
    const contentParts = cand?.content?.parts;
    if (Array.isArray(contentParts)) {
      for (const p of contentParts) {
        if (typeof p?.text === 'string' && p.text.trim()) {
          parts.push(p.text.trim());
        }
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
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify({
        model,
        system_instruction: systemPrompt,
        input: transcript
      })
    });

    const rawText = await resp.text();
    let data = null;
    try {
      data = rawText ? JSON.parse(rawText) : null;
    } catch {
      data = null;
    }

    if (resp.ok) {
      console.log('INTERACTION_KEYS:', data ? Object.keys(data) : [], 'STATUS:', data?.status);
      const text = extractInteractionText(data);
      if (text) return { text, provider: 'gemini-interactions', model };
      lastInteractionError = 'Respon Gemini selesai tapi teks kosong';
    } else {
      lastInteractionError = data?.error?.message || `Gemini HTTP ${resp.status}`;
      if (resp.status !== 404 && resp.status !== 400) {
        throw new Error(lastInteractionError);
      }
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
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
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

  console.log('GENCONTENT_KEYS:', data ? Object.keys(data) : []);
  const text = extractGenerateContentText(data);
  if (!text) {
    throw new Error(lastInteractionError || 'Respon Gemini kosong.');
  }
  return { text, provider: 'gemini-generateContent', model };
}

async function callOpenAiChat(messages, systemPrompt) {
  const apiKey = String(process.env.OPENAI_API_KEY || '').trim();
  if (!apiKey) return null;

  const model = String(process.env.OPENAI_MODEL || 'gpt-4o-mini').trim();
  const resp = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model,
      messages: [{ role: 'system', content: systemPrompt }, ...messages]
    })
  });

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data?.error?.message || `OpenAI HTTP ${resp.status}`);
  }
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
      reply:
        'Key AI belum diset di Railway (GEMINI_API_KEY atau OPENAI_API_KEY). Tetap bisa pakai /status, /antrean, /batch, /ambil, /cek, atau /rusak.'
    };
  }

  if (hasGemini) {
    try {
      const res = await callGeminiChat(messages, systemPrompt);
      if (res) return { fallback: false, reply: res.text, meta: res };
    } catch (err) {
      if (!hasOpenAi) {
        return {
          fallback: true,
          reply: `AI sedang bermasalah (${err.message}). Pakai /status, /antrean, /batch, /ambil, /cek, atau /rusak.`
        };
      }
    }
  }

  try {
    const res = await callOpenAiChat(messages, systemPrompt);
    if (res) return { fallback: false, reply: res.text, meta: res };
  } catch (err) {
    return {
      fallback: true,
      reply: `AI sedang bermasalah (${err.message}). Pakai /status, /antrean, /batch, /ambil, /cek, atau /rusak.`
    };
  }

  return {
    fallback: true,
    reply: 'AI tidak mengembalikan balasan.'
  };
}

app.get('/api/meta', (req, res) => {
  const vault = readVault();
  res.json({
    ok: true,
    hasToken: Boolean(getEffectiveToken(vault)),
    geminiConfigured: Boolean(String(process.env.GEMINI_API_KEY || '').trim()),
    openaiConfigured: Boolean(String(process.env.OPENAI_API_KEY || '').trim()),
    geminiModel: normalizeGeminiModel(process.env.GEMINI_MODEL),
    baseUrl: vault.baseUrl,
    stats: vault.stats,
    queueCount: vault.queue.length,
    botQueueCount: vault.botQueue.length
  });
});

app.post('/api/vault/token', (req, res) => {
  const vault = readVault();
  vault.token = String(req.body?.token || '').trim();
  if (req.body?.baseUrl) vault.baseUrl = String(req.body.baseUrl).trim();
  if (req.body?.program !== undefined) vault.program = String(req.body.program).trim();
  writeVault(vault);
  res.json({ ok: true, hasToken: Boolean(getEffectiveToken(vault)) });
});

app.delete('/api/vault/token', (req, res) => {
  const vault = readVault();
  vault.token = '';
  writeVault(vault);
  res.json({ ok: true, hasToken: Boolean(getEffectiveToken(vault)) });
});

app.post('/api/tasks/fetch-server', async (req, res) => {
  const vault = readVault();
  try {
    const data = await callPrSocial(vault, '/tasks', 'GET');
    const tasks = Array.isArray(data?.tasks)
      ? data.tasks
      : Array.isArray(data?.data)
        ? data.data
        : [];
    const existingIds = new Set(vault.queue.map((t) => String(t.id)));
    const added = [];
    for (const t of tasks) {
      const id = String(t.id || t.task_id || crypto.randomUUID());
      if (!existingIds.has(id)) {
        const item = { id, ...t, fetchedAt: new Date().toISOString() };
        vault.queue.push(item);
        added.push(item);
      }
    }
    vault.stats.fetched += added.length;
    writeVault(vault);
    res.json({ ok: true, addedCount: added.length, queue: vault.queue, stats: vault.stats });
  } catch (err) {
    res.status(err.status || 500).json({ ok: false, error: err.message });
  }
});

app.post('/api/tasks/submit', async (req, res) => {
  const vault = readVault();
  const taskId = String(req.body?.taskId || '');
  try {
    const data = await callPrSocial(
      vault,
      `/tasks/${encodeURIComponent(taskId)}/submit`,
      'POST',
      req.body || {}
    );
    vault.queue = vault.queue.filter((t) => String(t.id) !== taskId);
    vault.stats.submitted += 1;
    vault.stats.nominal += Number(req.body?.reward || 0);
    writeVault(vault);
    res.json({ ok: true, data, stats: vault.stats });
  } catch (err) {
    res.status(err.status || 500).json({ ok: false, error: err.message });
  }
});

app.post('/api/tasks/check', async (req, res) => {
  const vault = readVault();
  const taskId = String(req.body?.taskId || '');
  try {
    const data = await callPrSocial(
      vault,
      `/tasks/${encodeURIComponent(taskId)}/check`,
      'POST',
      req.body || {}
    );
    vault.stats.verified += 1;
    writeVault(vault);
    res.json({ ok: true, data, stats: vault.stats });
  } catch (err) {
    res.status(err.status || 500).json({ ok: false, error: err.message });
  }
});

app.post('/api/tasks/cancel', async (req, res) => {
  const vault = readVault();
  const taskId = String(req.body?.taskId || '');
  vault.queue = vault.queue.filter((t) => String(t.id) !== taskId);
  vault.botQueue = vault.botQueue.filter((t) => String(t.id) !== taskId);
  writeVault(vault);
  res.json({ ok: true, queue: vault.queue, botQueue: vault.botQueue });
});

app.post('/api/tasks/ignore', async (req, res) => {
  const vault = readVault();
  const taskId = String(req.body?.taskId || '');
  vault.queue = vault.queue.filter((t) => String(t.id) !== taskId);
  vault.stats.ignored += 1;
  writeVault(vault);
  res.json({ ok: true, stats: vault.stats });
});

function handleSlashCommand(cmdText, vault) {
  const cmd = cmdText.trim().split(/\s+/)[0].toLowerCase();
  if (cmd === '/status') {
    return `Status: Token=${getEffectiveToken(vault) ? 'OK' : 'NO'}, Antrean=${vault.queue.length}, Bot=${vault.botQueue.length}, Model=${normalizeGeminiModel(process.env.GEMINI_MODEL)}.`;
  }
  if (cmd === '/antrean') {
    return `Antrean saat ini: ${vault.queue.length} tugas (Bot: ${vault.botQueue.length}).`;
  }
  if (cmd === '/batch') {
    return 'Gunakan tombol "Ambil dari API Key" atau panggil POST /api/tasks/fetch-server untuk menarik tugas batch.';
  }
  if (cmd === '/ambil') {
    return 'Gunakan tombol "Ambil dari Bot" untuk mengambil tugas 1-1.';
  }
  if (cmd === '/cek') {
    return `Verifikasi berhasil: ${vault.stats.verified}, Terkirim: ${vault.stats.submitted}.`;
  }
  if (cmd === '/rusak') {
    return `Tugas diabaikan/rusak: ${vault.stats.ignored}.`;
  }
  return null;
}

app.post('/api/chat', async (req, res) => {
  const vault = readVault();
  const message = String(req.body?.message || '').trim();
  const history = Array.isArray(req.body?.history) ? req.body.history.slice(-10) : [];

  if (!message) {
    return res.status(400).json({ ok: false, error: 'Pesan kosong.' });
  }

  const slashReply = handleSlashCommand(message, vault);
  if (slashReply) {
    return res.json({ ok: true, reply: slashReply, command: true, state: 'idle' });
  }

  const systemPrompt =
    'Kamu adalah AI-ASISTEN untuk manajemen tugas PR.SOCIAL. Jawab singkat, jelas, dan dalam bahasa Indonesia.';
  const messages = [...history, { role: 'user', content: message }];

  const llmResult = await callLlmChat(messages, systemPrompt);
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
