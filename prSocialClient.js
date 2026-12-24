const DEFAULT_BASE_URL = 'https://api.pr.social/api/v1';
const UNSUPPORTED_SOCIAL_ACTIONS = new Set(['comment', 'comments', 'share', 'shares', 'repost', 'story_reply']);

function normalizeUsername(input, platform = '') {
  if (typeof input !== 'string') return null;
  let val = input.trim();
  if (!val) return null;
  if (/^https?:\/\//i.test(val)) {
    try {
      const u = new URL(val);
      const parts = u.pathname.split('/').filter(Boolean);
      val = parts.length ? parts[parts.length - 1] : '';
    } catch {
      return null;
    }
  }
  val = val.replace(/^@+/, '').toLowerCase().trim();
  if (!val || val.length > 100) return null;
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(val)) return null;
  if (String(platform).toLowerCase() === 'instagram') {
    if (val.length > 30 || !/^[a-z0-9._]+$/.test(val)) return null;
  }
  return val;
}

function isUnsupportedAction(action) {
  return UNSUPPORTED_SOCIAL_ACTIONS.has(String(action || '').toLowerCase());
}

class PrSocialClient {
  constructor(options = {}) {
    this.baseUrlOverride = options.baseUrl || '';
    this.apiTokenOverride = options.apiToken || '';
    this.programHeaderOverride = options.programHeader || '';
    this.rpmLimit = Number(options.rpmLimit || process.env.PR_SOCIAL_RPM_LIMIT || 60);
    this.emptyCooldownSec = Number(options.emptyCooldownSec || process.env.PR_SOCIAL_EMPTY_COOLDOWN_SEC || 60);
    this.maxRetry = Number(options.maxRetry || process.env.PR_SOCIAL_MAX_RETRY || 3);
    this.db = options.db || null;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
  }

  resolveCredentials() {
    const envToken = (process.env.PR_SOCIAL_API_TOKEN || '').trim();
    const hasEnvToken = envToken && envToken !== 'prsa_YOUR_API_KEY' && envToken.startsWith('prsa_');
    const vaultToken = this.db && typeof this.db.getRuntimeToken === 'function' ? this.db.getRuntimeToken() : '';
    const apiToken = this.apiTokenOverride || (hasEnvToken ? envToken : vaultToken) || '';

    const envBase = (process.env.PR_SOCIAL_BASE_URL || '').trim();
    const vaultBase = this.db?.state?.runtimeConfig?.baseUrl || '';
    const baseUrl = (this.baseUrlOverride || envBase || vaultBase || DEFAULT_BASE_URL).replace(/\/+$/, '');

    const envProg = (process.env.PR_SOCIAL_PROGRAM_HEADER || '').trim();
    const vaultProg = this.db?.state?.runtimeConfig?.programHeader || '';
    const programHeader = (this.programHeaderOverride || envProg || vaultProg || '').trim();

    return {
      apiToken,
      baseUrl,
      programHeader,
      source: hasEnvToken ? 'env' : (vaultToken ? 'app_vault' : 'none')
    };
  }

  _bucketForPath(pathname) {
    return ['/report', '/check', '/ignore', '/cancel'].some((p) => pathname.endsWith(p)) ? 'settle' : 'read';
  }

  _checkLocalRateLimit(pathname) {
    if (!this.db) return null;
    const bucketName = this._bucketForPath(pathname);
    const now = Date.now();
    const windowMs = 60_000;
    const fresh = (this.db.state.cooldowns.rateBuckets[bucketName] || []).filter((ts) => now - ts < windowMs);
    if (fresh.length >= this.rpmLimit) {
      return { error: 'flood', retry_after: Math.max(1, Math.ceil((windowMs - (now - fresh[0])) / 1000)), bucket: bucketName, local_guard: true };
    }
    fresh.push(now);
    this.db.state.cooldowns.rateBuckets[bucketName] = fresh;
    this.db.save();
    return null;
  }

  _checkCooldowns(pathname, query = {}, body = {}) {
    if (!this.db) return null;
    const now = Date.now();
    const cd = this.db.state.cooldowns;
    if (pathname.endsWith('/getOrders')) {
      if (cd.batchKeyUntil && cd.batchKeyUntil > now) {
        return { error: 'flood', retry_after: Math.ceil((cd.batchKeyUntil - now) / 1000), scope: 'batch_key_cooldown' };
      }
      const svcId = body && body.service_id;
      if (svcId !== undefined && cd.services[String(svcId)] > now) {
        return { error: 'flood', retry_after: Math.ceil((cd.services[String(svcId)] - now) / 1000), scope: 'service_cooldown' };
      }
    }
    if (pathname.endsWith('/getOrder')) {
      const svcId = query && query.service_id;
      const acct = normalizeUsername(query && query.account_identity);
      if (svcId !== undefined && acct && cd.accounts[`${svcId}:${acct}`] > now) {
        return { error: 'flood', retry_after: Math.ceil((cd.accounts[`${svcId}:${acct}`] - now) / 1000), scope: 'account_service_cooldown' };
      }
      if (svcId !== undefined && cd.services[`global:${svcId}`] > now) {
        return { error: 'flood', retry_after: Math.ceil((cd.services[`global:${svcId}`] - now) / 1000), scope: 'service_global_cooldown' };
      }
    }
    return null;
  }

  _applyCooldownFromResponse(pathname, query, body, payload) {
    if (!this.db || !payload || payload.error !== 'empty') return;
    const until = Date.now() + Number(payload.retry_after || this.emptyCooldownSec || 60) * 1000;
    const cd = this.db.state.cooldowns;
    if (pathname.endsWith('/getOrders')) {
      cd.batchKeyUntil = until;
      if (body && body.service_id !== undefined) cd.services[String(body.service_id)] = until;
    } else if (pathname.endsWith('/getOrder')) {
      const svcId = query && query.service_id;
      const acct = normalizeUsername(query && query.account_identity);
      if (svcId !== undefined && acct) cd.accounts[`${svcId}:${acct}`] = until;
      if (svcId !== undefined) cd.services[`global:${svcId}`] = until;
    }
    this.db.save();
  }

  async request(method, pathname, { query = {}, body = undefined, requireAuth = true, retryCount = 0 } = {}) {
    const cdGuard = this._checkCooldowns(pathname, query, body);
    if (cdGuard) return { httpStatus: 200, data: cdGuard };

    const rateGuard = this._checkLocalRateLimit(pathname);
    if (rateGuard) return { httpStatus: 429, data: rateGuard };

    const creds = this.resolveCredentials();
    const url = new URL(`${creds.baseUrl}${pathname}`);
    if (requireAuth) {
      if (!creds.apiToken || !String(creds.apiToken).startsWith('prsa_')) {
        return { httpStatus: 200, data: { error: 'api_token_invalid' } };
      }
      url.searchParams.set('api_token', creds.apiToken);
    }
    for (const [k, v] of Object.entries(query || {})) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }

    const headers = { Accept: 'application/json' };
    if (creds.programHeader) headers['X-PR-Program'] = creds.programHeader;
    const fetchOpts = { method, headers };
    if (body !== undefined && method !== 'GET') {
      headers['Content-Type'] = 'application/json';
      fetchOpts.body = JSON.stringify(body);
    }

    let res;
    try {
      res = await this.fetchImpl(url.toString(), fetchOpts);
    } catch (err) {
      if (retryCount < this.maxRetry) {
        await new Promise((r) => setTimeout(r, Math.min(5000, 400 * (retryCount + 1))));
        return this.request(method, pathname, { query, body, requireAuth, retryCount: retryCount + 1 });
      }
      return { httpStatus: 500, data: { error: 'server_error', detail: err.message } };
    }

    const rawText = await res.text();
    let data;
    try {
      data = rawText ? JSON.parse(rawText) : {};
    } catch {
      return { httpStatus: res.status || 400, data: { error: 'bad_json' } };
    }

    if (data && typeof data === 'object' && data.error) {
      this._applyCooldownFromResponse(pathname, query, body, data);
      const retryable = res.status === 429 || res.status === 500 || data.error === 'server_error' || data.error === 'service_unavailable';
      if (retryable && retryCount < this.maxRetry) {
        const retrySec = Number(data.retry_after || res.headers.get('Retry-After') || (retryCount + 1) * 2);
        const cappedMs = Math.min(10_000, Math.max(200, retrySec * 1000));
        if (data.error !== 'flood' || cappedMs <= 2000) {
          await new Promise((r) => setTimeout(r, cappedMs));
          return this.request(method, pathname, { query, body, requireAuth, retryCount: retryCount + 1 });
        }
      }
      if (this.db) {
        this.db.state.stats.lastError = { path: pathname, error: data.error, retry_after: data.retry_after || null, at: new Date().toISOString() };
        this.db.save();
      }
    }
    return { httpStatus: res.status, data };
  }

  health() { return this.request('GET', '/health', { requireAuth: false }); }
  services() { return this.request('GET', '/services'); }
  listAccounts(query) { return this.request('GET', '/accounts', { query }); }
  addAccounts(body) { return this.request('POST', '/accounts/add', { body }); }
  confirmAccounts(query) { return this.request('GET', '/accounts/confirm', { query }); }
  accountLimits(query) { return this.request('GET', '/accounts/limits', { query }); }
  unlinkAccounts(body) { return this.request('POST', '/accounts/unlink', { body }); }
  getOrders(body) { return this.request('POST', '/getOrders', { body }); }
  reportBatch(body) { return this.request('POST', '/report', { body }); }
  getOrder(query) { return this.request('GET', '/getOrder', { query }); }
  checkOrder(query) { return this.request('GET', '/check', { query }); }
  ignoreOrder(query) { return this.request('GET', '/ignore', { query }); }
  cancelOrder(query) { return this.request('GET', '/cancel', { query }); }
  trafficServices() { return this.request('GET', '/traffic/services'); }
  trafficOrders(query) { return this.request('GET', '/traffic/orders', { query }); }
  trafficTake(body) { return this.request('POST', '/traffic/take', { body }); }
  trafficReport(body) { return this.request('POST', '/traffic/report', { body }); }
  trafficTaken() { return this.request('GET', '/traffic/taken'); }
  trafficRelease(body) { return this.request('POST', '/traffic/release', { body }); }
}

module.exports = { PrSocialClient, normalizeUsername, isUnsupportedAction };
