const http = require('http');
const fs = require('fs');
const path = require('path');
const { JsonDatabase } = require('./db');
const { PrSocialClient, normalizeUsername, isUnsupportedAction } = require('./services/prSocialClient');

function loadDotEnv() {
  const envPath = path.resolve('.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const k = trimmed.slice(0, eq).trim();
    let v = trimmed.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!process.env[k]) process.env[k] = v;
  }
}
loadDotEnv();

const PORT = Number(process.env.PORT || 3000);
const db = new JsonDatabase(process.env.DB_PATH || './data/pr_social_v4.json');
const client = new PrSocialClient({ db });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png'
};

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 2_000_000) reject(new Error('PAYLOAD_TOO_LARGE'));
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('BAD_JSON')); }
    });
    req.on('error', reject);
  });
}

function serveStatic(res, urlPath) {
  const publicDir = path.resolve('./public');
  const safePath = urlPath === '/' ? '/index.html' : urlPath;
  const resolved = path.resolve(path.join(publicDir, safePath));
  if (!resolved.startsWith(publicDir)) return sendJson(res, 403, { error: 'forbidden' });
  if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) return sendJson(res, 404, { error: 'not_found' });
  const ext = path.extname(resolved);
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
  fs.createReadStream(resolved).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const parsed = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = parsed.pathname;
  const query = Object.fromEntries(parsed.searchParams.entries());
  if (!pathname.startsWith('/api/')) return serveStatic(res, pathname);

  let body = {};
  if (req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE') {
    try { body = await parseBody(req); } catch (err) {
      return sendJson(res, 400, { error: err.message === 'PAYLOAD_TOO_LARGE' ? 'payload_too_large' : 'bad_json' });
    }
  }

  try {
    if (req.method === 'GET' && pathname === '/api/meta') {
      const creds = client.resolveCredentials();
      const tokenConfigured = Boolean(creds.apiToken && creds.apiToken.startsWith('prsa_'));
      return sendJson(res, 200, {
        ok: true,
        token_configured: tokenConfigured,
        token_source: creds.source,
        token_masked: creds.source === 'app_vault' ? db.getMaskedRuntimeToken() : (tokenConfigured ? 'env_configured' : null),
        base_url: creds.baseUrl,
        program_header_active: Boolean(creds.programHeader),
        ttl_seconds: Number(process.env.PR_SOCIAL_ASSIGNMENT_TTL_SEC || 600),
        cooldown_seconds: Number(process.env.PR_SOCIAL_EMPTY_COOLDOWN_SEC || 60),
        rpm_limit: Number(process.env.PR_SOCIAL_RPM_LIMIT || 60),
        stats: db.state.stats
      });
    }

    if (req.method === 'POST' && pathname === '/api/settings/token') {
      const token = typeof body.api_token === 'string' ? body.api_token.trim() : '';
      const baseUrl = typeof body.base_url === 'string' ? body.base_url.trim() : '';
      const programHeader = typeof body.program_header === 'string' ? body.program_header.trim() : '';

      if (token && !token.startsWith('prsa_')) {
        return sendJson(res, 400, { error: 'api_token_invalid', message: 'Token harus diawali prsa_' });
      }
      if (programHeader && !/^[a-z0-9-]{3,32}\/[0-9]+(\.[0-9]+)*$/i.test(programHeader)) {
        return sendJson(res, 400, { error: 'program_header_invalid', message: 'Format X-PR-Program harus code/version' });
      }
      db.setRuntimeConfig({
        apiToken: token || undefined,
        baseUrl: baseUrl || 'https://api.pr.social/api/v1',
        programHeader
      });
      db.addLog({ type: 'settings_token_saved', has_token: Boolean(token || db.getRuntimeToken()) });
      return sendJson(res, 200, {
        ok: true,
        token_configured: Boolean(client.resolveCredentials().apiToken),
        token_masked: db.getMaskedRuntimeToken(),
        program_header_active: Boolean(programHeader)
      });
    }

    if (req.method === 'DELETE' && pathname === '/api/settings/token') {
      db.setRuntimeConfig({ clearToken: true });
      db.addLog({ type: 'settings_token_cleared' });
      return sendJson(res, 200, { ok: true, token_configured: false });
    }

    if (req.method === 'GET' && pathname === '/api/logs') return sendJson(res, 200, { ok: true, logs: db.state.activityLogs.slice(0, 150) });
    if (req.method === 'GET' && pathname === '/api/assignments') {
      const now = Date.now();
      return sendJson(res, 200, {
        ok: true,
        assignments: Object.values(db.state.assignments).map((a) => ({
          ...a,
          expired: a.status === 'assigned' && a.expires_at < now,
          remaining_sec: Math.max(0, Math.ceil((a.expires_at - now) / 1000))
        }))
      });
    }
    if (req.method === 'GET' && pathname === '/api/health') { const out = await client.health(); return sendJson(res, out.httpStatus, out.data); }
    if (req.method === 'GET' && pathname === '/api/services') {
      const out = await client.services();
      const services = Array.isArray(out.data?.services) ? out.data.services.map((s) => ({ ...s, unsupported_action: isUnsupportedAction(s.action) })) : [];
      return sendJson(res, out.httpStatus, { ...out.data, services });
    }
    if (req.method === 'GET' && pathname === '/api/accounts') {
      const out = await client.listAccounts(query);
      if (Array.isArray(out.data?.accounts)) {
        for (const acc of out.data.accounts) {
          db.upsertAccount(acc.platform, acc.username, {
            status: acc.status, check_status: acc.check_status, check_reason: acc.check_reason,
            tasks_completed: acc.tasks_completed ?? 0
          });
        }
      }
      return sendJson(res, out.httpStatus, out.data);
    }
    if (req.method === 'POST' && pathname === '/api/accounts/add') {
      const platform = String(body.platform || '').trim().toLowerCase();
      if (!platform) return sendJson(res, 400, { error: 'platform_invalid' });
      if (!Array.isArray(body.usernames) || !body.usernames.length) return sendJson(res, 400, { error: 'usernames_required' });
      if (body.usernames.length > 1000) return sendJson(res, 400, { error: 'too_many_accounts' });
      const normalized = body.usernames.map((u) => typeof u === 'object' && u ? { ...u, username: normalizeUsername(u.username, platform) || u.username } : (normalizeUsername(u, platform) || u));
      const out = await client.addAccounts({ ...body, platform, usernames: normalized });
      db.addLog({ type: 'accounts_add', platform, count: body.usernames.length, error: out.data?.error || null });
      return sendJson(res, out.httpStatus, out.data);
    }
    if (req.method === 'GET' && pathname === '/api/accounts/confirm') { const out = await client.confirmAccounts(query); return sendJson(res, out.httpStatus, out.data); }
    if (req.method === 'GET' && pathname === '/api/accounts/limits') { const out = await client.accountLimits(query); return sendJson(res, out.httpStatus, out.data); }
    if (req.method === 'POST' && pathname === '/api/accounts/unlink') {
      const platform = String(body.platform || '').trim().toLowerCase();
      if (!platform) return sendJson(res, 400, { error: 'platform_invalid' });
      if (!Array.isArray(body.usernames) || !body.usernames.length) return sendJson(res, 400, { error: 'usernames_required' });
      if (body.usernames.length > 1000) return sendJson(res, 400, { error: 'too_many_accounts' });
      const out = await client.unlinkAccounts({ ...body, platform });
      db.addLog({ type: 'accounts_unlink', platform, error: out.data?.error || null });
      return sendJson(res, out.httpStatus, out.data);
    }
    if (req.method === 'POST' && pathname === '/api/getOrders') {
      const serviceId = Number(body.service_id);
      if (!Number.isFinite(serviceId) || serviceId <= 0) return sendJson(res, 400, { error: 'service_id_invalid' });
      const count = Math.min(200, Math.max(1, Number(body.count || 1)));
      const out = await client.getOrders({ service_id: serviceId, count });
      if (Array.isArray(out.data?.orders)) {
        for (const ord of out.data.orders) {
          db.upsertAssignment({ mode: 'batch', order_id: ord.order_id, account: ord.account, url: ord.url, reward: ord.reward, service_id: serviceId, hold_days: ord.hold_days ?? null, ttl: out.data.ttl || 600, status: 'assigned' });
        }
      }
      db.addLog({ type: 'batch_getOrders', service_id: serviceId, issued: out.data?.issued || 0, error: out.data?.error || null });
      return sendJson(res, out.httpStatus, out.data);
    }
    if (req.method === 'POST' && pathname === '/api/report') {
      if (!Array.isArray(body.reports) || !body.reports.length) return sendJson(res, 400, { error: 'reports_required' });
      if (body.reports.length > 500) return sendJson(res, 400, { error: 'too_many_reports' });
      const out = await client.reportBatch({ reports: body.reports });
      if (Array.isArray(out.data?.results)) {
        for (const r of out.data.results) {
          const ex = db.getAssignment(r.order_id, r.account);
          if (r.ok) {
            const st = r.status === 'on_check' ? 'on_check' : 'completed';
            db.upsertAssignment({ ...(ex || {}), order_id: r.order_id, account: r.account, status: st });
            if (st === 'completed') db.state.stats.totalReportsSettled += 1;
            if (st === 'on_check') db.state.stats.totalOnCheck += 1;
          }
        }
        db.save();
      }
      db.addLog({ type: 'batch_report', settled: out.data?.settled || 0, error: out.data?.error || null });
      return sendJson(res, out.httpStatus, out.data);
    }
    if (req.method === 'GET' && pathname === '/api/getOrder') {
      const serviceId = Number(query.service_id);
      const acct = normalizeUsername(query.account_identity);
      if (!Number.isFinite(serviceId) || serviceId <= 0) return sendJson(res, 400, { error: 'service_id_invalid' });
      if (!acct) return sendJson(res, 400, { error: 'account_identity_invalid' });
      const out = await client.getOrder({ service_id: serviceId, account_identity: acct });
      if (out.data?.response?.id) {
        const t = out.data.response;
        db.upsertAssignment({ mode: 'single', order_id: t.id, account: acct, url: t.url, reward: t.reward, service_id: serviceId, hold_days: t.hold_days ?? null, ttl: 600, status: 'assigned' });
      }
      db.addLog({ type: 'single_getOrder', service_id: serviceId, account: acct, error: out.data?.error || null });
      return sendJson(res, out.httpStatus, out.data);
    }
    if (req.method === 'GET' && pathname === '/api/check') {
      const out = await client.checkOrder(query);
      if (out.data?.ok) {
        const st = out.data.status === 'on_check' ? 'on_check' : 'completed';
        const ex = db.getAssignment(query.order_id, query.account_identity);
        db.upsertAssignment({ ...(ex || {}), order_id: query.order_id, account: query.account_identity, status: st });
        if (st === 'completed') db.state.stats.totalReportsSettled += 1;
        if (st === 'on_check') db.state.stats.totalOnCheck += 1;
        db.save();
      }
      db.addLog({ type: 'single_check', order_id: query.order_id, error: out.data?.error || null });
      return sendJson(res, out.httpStatus, out.data);
    }
    if (req.method === 'GET' && pathname === '/api/ignore') {
      const out = await client.ignoreOrder(query);
      const ex = db.getAssignment(query.order_id, query.account_identity);
      if (out.data?.ok && ex) db.upsertAssignment({ ...ex, status: 'ignored' });
      db.addLog({ type: 'single_ignore', order_id: query.order_id, error: out.data?.error || null });
      return sendJson(res, out.httpStatus, out.data);
    }
    if (req.method === 'GET' && pathname === '/api/cancel') {
      const out = await client.cancelOrder(query);
      const ex = db.getAssignment(query.order_id, query.account_identity);
      if (out.data?.ok && ex) db.upsertAssignment({ ...ex, status: 'canceled_broken_link' });
      db.addLog({ type: 'single_cancel', order_id: query.order_id, error: out.data?.error || null });
      return sendJson(res, out.httpStatus, out.data);
    }
    if (req.method === 'GET' && pathname === '/api/traffic/services') { const out = await client.trafficServices(); return sendJson(res, out.httpStatus, out.data); }
    if (req.method === 'GET' && pathname === '/api/traffic/orders') { const out = await client.trafficOrders(query); return sendJson(res, out.httpStatus, out.data); }
    if (req.method === 'POST' && pathname === '/api/traffic/take') {
      const out = await client.trafficTake(body);
      if (Array.isArray(out.data?.results)) {
        for (const r of out.data.results) {
          if (r.ok && r.order) db.upsertTrafficOrder({ ...r.order, status: 'taken' });
        }
      }
      db.addLog({ type: 'traffic_take', count: body.order_ids?.length || 0, error: out.data?.error || null });
      return sendJson(res, out.httpStatus, out.data);
    }
    if (req.method === 'POST' && pathname === '/api/traffic/report') {
      const out = await client.trafficReport(body);
      if (Array.isArray(out.data?.results)) {
        for (const r of out.data.results) {
          if (r.ok) {
            const prev = db.state.trafficOrders[String(r.order_id)] || {};
            const cumulative = Math.max(Number(prev.delivered || 0), Number(r.delivered || 0));
            db.upsertTrafficOrder({
              order_id: r.order_id,
              delivered: cumulative,
              paid_visits: (prev.paid_visits || 0) + Number(r.paid_visits || 0),
              earned_usd: Number(((prev.earned_usd || 0) + Number(r.earned || 0)).toFixed(6)),
              status: r.closed ? 'closed' : 'reporting'
            });
            db.state.stats.totalTrafficDelivered = Object.values(db.state.trafficOrders).reduce((a, o) => a + Number(o.delivered || 0), 0);
            db.state.stats.totalTrafficEarnedUsd = Number(Object.values(db.state.trafficOrders).reduce((a, o) => a + Number(o.earned_usd || 0), 0).toFixed(6));
            db.save();
          }
        }
      }
      db.addLog({ type: 'traffic_report', items: body.reports?.length || 0, error: out.data?.error || null });
      return sendJson(res, out.httpStatus, out.data);
    }
    if (req.method === 'GET' && pathname === '/api/traffic/taken') { const out = await client.trafficTaken(); return sendJson(res, out.httpStatus, out.data); }
    if (req.method === 'POST' && pathname === '/api/traffic/release') {
      const out = await client.trafficRelease(body);
      for (const id of (body.order_ids || [])) {
        const prev = db.state.trafficOrders[String(id)];
        if (prev && out.data?.ok) db.upsertTrafficOrder({ ...prev, status: 'released' });
      }
      db.addLog({ type: 'traffic_release', count: body.order_ids?.length || 0, error: out.data?.error || null });
      return sendJson(res, out.httpStatus, out.data);
    }
    return sendJson(res, 404, { error: 'not_found' });
  } catch (err) {
    return sendJson(res, 500, { error: 'server_error', detail: err.message });
  }
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`PR.SOCIAL AI V4 running at http://localhost:${PORT}`));
}
module.exports = { server, db, client };
