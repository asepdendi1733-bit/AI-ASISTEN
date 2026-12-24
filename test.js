const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JsonDatabase } = require('./db');
const { PrSocialClient, normalizeUsername, isUnsupportedAction } = require('./services/prSocialClient');

async function run() {
  assert.strictEqual(normalizeUsername('@Some_User'), 'some_user');
  assert.strictEqual(isUnsupportedAction('comment'), true);

  const tmpDb = path.resolve('./data/test_v4_merged.json');
  if (fs.existsSync(tmpDb)) fs.unlinkSync(tmpDb);
  const db = new JsonDatabase(tmpDb);
  db.setRuntimeConfig({ apiToken: 'prsa_vault_test_1234', baseUrl: 'https://api.pr.social/api/v1' });
  assert.strictEqual(db.getRuntimeToken(), 'prsa_vault_test_1234');

  const client = new PrSocialClient({ db, fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }) });
  assert.strictEqual(client.resolveCredentials().source, 'app_vault');

  const appJs = fs.readFileSync(path.resolve('./public/app.js'), 'utf8');
  assert.strictEqual(appJs.includes('prsa_'), false);

  if (fs.existsSync(tmpDb)) fs.unlinkSync(tmpDb);
  console.log('MERGED V4 TESTS OK');
}
run().catch((e) => { console.error(e); process.exit(1); });
