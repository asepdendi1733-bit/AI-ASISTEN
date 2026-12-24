const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function getVaultKey() {
  const seed = process.env.PR_SOCIAL_VAULT_KEY || `${process.cwd()}|pr-social-ai-v4|local-vault`;
  return crypto.createHash('sha256').update(seed).digest();
}

function encryptSecret(plainText) {
  if (!plainText) return null;
  const key = getVaultKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(String(plainText), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}.${tag.toString('base64')}.${enc.toString('base64')}`;
}

function decryptSecret(payload) {
  if (!payload || typeof payload !== 'string') return '';
  const parts = payload.split('.');
  if (parts.length !== 3) return '';
  try {
    const key = getVaultKey();
    const iv = Buffer.from(parts[0], 'base64');
    const tag = Buffer.from(parts[1], 'base64');
    const enc = Buffer.from(parts[2], 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

class JsonDatabase {
  constructor(dbPath) {
    this.dbPath = path.resolve(dbPath || './data/pr_social_v4.json');
    this.dir = path.dirname(this.dbPath);
    this.state = {
      runtimeConfig: {
        apiTokenEnc: null,
        baseUrl: 'https://api.pr.social/api/v1',
        programHeader: '',
        updatedAt: null
      },
      accounts: {},
      assignments: {},
      trafficOrders: {},
      activityLogs: [],
      cooldowns: {
        services: {},
        accounts: {},
        batchKeyUntil: 0,
        rateBuckets: { read: [], settle: [] }
      },
      stats: {
        totalReportsSettled: 0,
        totalOnCheck: 0,
        totalTrafficDelivered: 0,
        totalTrafficEarnedUsd: 0,
        lastError: null
      }
    };
    this._init();
  }

  _init() {
    fs.mkdirSync(this.dir, { recursive: true });
    if (fs.existsSync(this.dbPath)) {
      try {
        const raw = fs.readFileSync(this.dbPath, 'utf8');
        const parsed = JSON.parse(raw);
        this.state = {
          ...this.state,
          ...parsed,
          runtimeConfig: { ...this.state.runtimeConfig, ...(parsed.runtimeConfig || {}) },
          cooldowns: {
            ...this.state.cooldowns,
            ...(parsed.cooldowns || {}),
            services: { ...((parsed.cooldowns && parsed.cooldowns.services) || {}) },
            accounts: { ...((parsed.cooldowns && parsed.cooldowns.accounts) || {}) },
            rateBuckets: {
              read: [...((parsed.cooldowns && parsed.cooldowns.rateBuckets && parsed.cooldowns.rateBuckets.read) || [])],
              settle: [...((parsed.cooldowns && parsed.cooldowns.rateBuckets && parsed.cooldowns.rateBuckets.settle) || [])]
            }
          },
          stats: { ...this.state.stats, ...(parsed.stats || {}) }
        };
      } catch {
        this.save();
      }
    } else {
      this.save();
    }
  }

  save() {
    const tmp = `${this.dbPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmp, this.dbPath);
  }

  setRuntimeConfig({ apiToken, baseUrl, programHeader, clearToken }) {
    if (clearToken) {
      this.state.runtimeConfig.apiTokenEnc = null;
    } else if (typeof apiToken === 'string' && apiToken.trim()) {
      this.state.runtimeConfig.apiTokenEnc = encryptSecret(apiToken.trim());
    }
    if (typeof baseUrl === 'string' && baseUrl.trim()) {
      this.state.runtimeConfig.baseUrl = baseUrl.trim().replace(/\/+$/, '');
    }
    if (typeof programHeader === 'string') {
      this.state.runtimeConfig.programHeader = programHeader.trim();
    }
    this.state.runtimeConfig.updatedAt = new Date().toISOString();
    this.save();
  }

  getRuntimeToken() {
    return decryptSecret(this.state.runtimeConfig.apiTokenEnc);
  }

  getMaskedRuntimeToken() {
    const tok = this.getRuntimeToken();
    if (!tok) return null;
    if (tok.length <= 10) return 'prsa_****';
    return `${tok.slice(0, 8)}...${tok.slice(-4)}`;
  }

  addLog(entry) {
    const item = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      at: new Date().toISOString(),
      ...entry
    };
    this.state.activityLogs.unshift(item);
    if (this.state.activityLogs.length > 500) this.state.activityLogs.length = 500;
    this.save();
    return item;
  }

  upsertAccount(platform, username, extra = {}) {
    const key = `${platform}:${username}`;
    const prev = this.state.accounts[key] || {
      platform, username, status: 'active', check_status: 'none', check_reason: null,
      confirm_state: 'none', confirm_meta: null, country: null, hold_obligations: [],
      tasks_completed: 0, linked_at: new Date().toISOString(), updated_at: new Date().toISOString()
    };
    this.state.accounts[key] = { ...prev, ...extra, platform, username, updated_at: new Date().toISOString() };
    this.save();
    return this.state.accounts[key];
  }

  upsertAssignment(assignment) {
    const key = `${assignment.order_id}:${assignment.account}`;
    const now = Date.now();
    const ttlSec = Number(assignment.ttl || 600);
    const prev = this.state.assignments[key] || {};
    this.state.assignments[key] = {
      ...prev, ...assignment, key,
      status: assignment.status || prev.status || 'assigned',
      assigned_at: prev.assigned_at || now,
      expires_at: assignment.expires_at || (now + ttlSec * 1000),
      updated_at: now
    };
    this.save();
    return this.state.assignments[key];
  }

  getAssignment(orderId, account) {
    return this.state.assignments[`${orderId}:${account}`] || null;
  }

  upsertTrafficOrder(order) {
    const id = String(order.order_id);
    const prev = this.state.trafficOrders[id] || {
      order_id: order.order_id, service_id: order.service_id || null, url: order.url || '',
      quantity: Number(order.quantity || 0), delivered: 0, paid_visits: 0, earned_usd: 0,
      status: 'taken', taken_at: new Date().toISOString(), updated_at: new Date().toISOString()
    };
    const nextDelivered = Math.max(prev.delivered || 0, Number(order.delivered ?? prev.delivered ?? 0));
    this.state.trafficOrders[id] = { ...prev, ...order, delivered: nextDelivered, updated_at: new Date().toISOString() };
    this.save();
    return this.state.trafficOrders[id];
  }
}

module.exports = { JsonDatabase };
