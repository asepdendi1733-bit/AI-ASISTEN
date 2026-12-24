const $ = (id) => document.getElementById(id);
let latestBatchOrders = [];

function showNotice(msg, kind = 'info') {
  const el = $('banner');
  el.textContent = msg;
  el.className = `notice ${kind === 'info' ? '' : kind}`;
}

function showJson(obj) {
  $('outputJson').textContent = JSON.stringify(obj, null, 2);
}

async function api(url, opts = {}) {
  showNotice('Memproses permintaan...', 'info');
  const res = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...opts });
  const data = await res.json().catch(() => ({ error: 'bad_json' }));
  showJson(data);
  if (data && data.error) {
    const extra = data.retry_after ? ` (retry_after: ${data.retry_after}s)` : '';
    showNotice(`Error API: ${data.error}${extra}`, 'err');
  } else {
    showNotice('Permintaan berhasil diproses.', 'info');
  }
  return data;
}

document.querySelectorAll('#navTabs button').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#navTabs button').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
    btn.classList.add('active');
    $(`tab-${btn.dataset.tab}`).classList.add('active');
  });
});

$('btnToggleMask').addEventListener('click', () => {
  const inp = $('apiTokenInput');
  const isPass = inp.type === 'password';
  inp.type = isPass ? 'text' : 'password';
  $('btnToggleMask').textContent = isPass ? 'Sembunyi' : 'Lihat';
});

async function loadMeta() {
  const meta = await fetch('/api/meta').then((r) => r.json()).catch(() => null);
  if (!meta) return;
  const badge = $('tokenBadge');
  badge.textContent = meta.token_configured ? `Token: OK (${meta.token_source})` : 'Token: Belum Ada';
  badge.className = `badge ${meta.token_configured ? 'ok' : 'warn'}`;
  $('tokenInfo').textContent = meta.token_configured
    ? `Sumber: ${meta.token_source} | Mask: ${meta.token_masked || '-'} | Base URL: ${meta.base_url}`
    : 'Belum ada token aktif. Tempel prsa_... lalu klik Simpan API Key.';
  if (meta.base_url) $('baseUrlInput').value = meta.base_url;
  $('statSettled').textContent = meta.stats?.totalReportsSettled ?? 0;
  $('statOnCheck').textContent = meta.stats?.totalOnCheck ?? 0;
  $('statTrafficDel').textContent = meta.stats?.totalTrafficDelivered ?? 0;
  $('statTrafficUsd').textContent = meta.stats?.totalTrafficEarnedUsd ?? 0;

  const health = await fetch('/api/health').then((r) => r.json()).catch(() => null);
  if (health) $('apiBadge').textContent = `API: ${health.ok ? 'Online' : 'Degraded'} (redis:${health.redis})`;
}

async function refreshAssignments() {
  const data = await fetch('/api/assignments').then((r) => r.json()).catch(() => ({ assignments: [] }));
  $('assignmentsBody').innerHTML = (data.assignments || []).slice(0, 50).map((a) => `
    <tr>
      <td>${a.order_id}</td>
      <td>${a.account}</td>
      <td>${a.hold_days ?? '-'}</td>
      <td>${a.status}${a.expired ? ' (TTL expired)' : ''}</td>
      <td>${a.url ? `<a href="${a.url}" target="_blank" rel="noopener">Buka Manual</a>` : '-'}</td>
    </tr>
  `).join('');
}

$('btnSaveToken').onclick = async () => {
  const d = await api('/api/settings/token', {
    method: 'POST',
    body: JSON.stringify({
      api_token: $('apiTokenInput').value.trim(),
      base_url: $('baseUrlInput').value.trim(),
      program_header: $('programHeaderInput').value.trim()
    })
  });
  $('apiTokenInput').value = '';
  if (d && d.ok) loadMeta();
};

$('btnClearToken').onclick = async () => {
  const d = await api('/api/settings/token', { method: 'DELETE' });
  if (d && d.ok) loadMeta();
};

$('btnTestHealth').onclick = () => api('/api/health');

$('btnRefreshServices').onclick = async () => {
  const data = await api('/api/services');
  $('servicesBody').innerHTML = (data.services || []).map((s) => `
    <tr>
      <td>${s.service_id}</td>
      <td>${s.name}</td>
      <td>${s.platform}</td>
      <td>${s.action}${s.unsupported_action ? ' (Tidak didukung)' : ''}</td>
      <td>${s.reward}</td>
      <td>${s.available}</td>
      <td>${s.delay}s</td>
    </tr>
  `).join('');
};

$('btnAddAccounts').onclick = async () => {
  const platform = $('accPlatform').value.trim();
  const usernames = $('accUsernames').value.split(',').map((s) => s.trim()).filter(Boolean);
  await api('/api/accounts/add', { method: 'POST', body: JSON.stringify({ platform, usernames }) });
};

$('btnListAccounts').onclick = async () => {
  const platform = encodeURIComponent($('accPlatform').value.trim());
  const data = await api(`/api/accounts?platform=${platform}`);
  $('accountsBody').innerHTML = (data.accounts || []).map((a) => `
    <tr>
      <td>${a.platform}</td>
      <td>${a.username}</td>
      <td>${a.status}</td>
      <td>${a.check_status}</td>
      <td>${a.tasks_completed ?? 0}</td>
    </tr>
  `).join('');
};

$('btnUnlinkAccounts').onclick = async () => {
  const platform = $('accPlatform').value.trim();
  const usernames = $('accUsernames').value.split(',').map((s) => s.trim()).filter(Boolean);
  await api('/api/accounts/unlink', { method: 'POST', body: JSON.stringify({ platform, usernames }) });
};

$('btnIgConfirm').onclick = () => api('/api/accounts/confirm');
$('btnIgLimits').onclick = () => api('/api/accounts/limits');

$('btnBatchGet').onclick = async () => {
  const service_id = Number($('batchServiceId').value);
  const count = Math.min(200, Math.max(1, Number($('batchCount').value || 1)));
  const data = await api('/api/getOrders', { method: 'POST', body: JSON.stringify({ service_id, count }) });
  if (Array.isArray(data.orders)) latestBatchOrders = data.orders;
  refreshAssignments();
};

$('btnBatchReport').onclick = async () => {
  const reports = latestBatchOrders.slice(0, 500).map((o) => ({ order_id: o.order_id, account: o.account }));
  if (!reports.length) return showNotice('Tidak ada order batch tersimpan untuk di-report.', 'warn');
  await api('/api/report', { method: 'POST', body: JSON.stringify({ reports }) });
  refreshAssignments();
};

$('btnSingleGet').onclick = async () => {
  const s = encodeURIComponent($('singleServiceId').value);
  const a = encodeURIComponent($('singleAccount').value.trim());
  await api(`/api/getOrder?service_id=${s}&account_identity=${a}`);
  refreshAssignments();
};

$('btnSingleCheck').onclick = async () => {
  const ord = $('assignmentsBody').querySelector('td')?.textContent;
  const acct = $('singleAccount').value.trim();
  await api(`/api/check?order_id=${encodeURIComponent(ord || '')}&account_identity=${encodeURIComponent(acct)}`);
  refreshAssignments();
};

$('btnSingleIgnore').onclick = async () => {
  const ord = $('assignmentsBody').querySelector('td')?.textContent;
  const acct = $('singleAccount').value.trim();
  await api(`/api/ignore?order_id=${encodeURIComponent(ord || '')}&account_identity=${encodeURIComponent(acct)}`);
  refreshAssignments();
};

$('btnSingleCancel').onclick = async () => {
  const ord = $('assignmentsBody').querySelector('td')?.textContent;
  const acct = $('singleAccount').value.trim();
  await api(`/api/cancel?order_id=${encodeURIComponent(ord || '')}&account_identity=${encodeURIComponent(acct)}`);
  refreshAssignments();
};

$('btnTrafficServices').onclick = () => api('/api/traffic/services');
$('btnTrafficOrders').onclick = () => api(`/api/traffic/orders?service_ids=${encodeURIComponent($('trafficServiceIds').value.trim())}`);
$('btnTrafficTaken').onclick = () => api('/api/traffic/taken');
$('btnTrafficTake').onclick = () => {
  const order_ids = $('trafficOrderIds').value.split(',').map((n) => Number(n.trim())).filter(Boolean);
  return api('/api/traffic/take', { method: 'POST', body: JSON.stringify({ order_ids }) });
};
$('btnTrafficRelease').onclick = () => {
  const order_ids = $('trafficOrderIds').value.split(',').map((n) => Number(n.trim())).filter(Boolean);
  return api('/api/traffic/release', { method: 'POST', body: JSON.stringify({ order_ids }) });
};
$('btnTrafficReport').onclick = () => {
  const reports = [{
    order_id: Number($('trafficReportOrderId').value),
    delivered: Number($('trafficReportDelivered').value),
    done: $('trafficReportDone').value === 'true'
  }];
  return api('/api/traffic/report', { method: 'POST', body: JSON.stringify({ reports }) });
};

$('btnRefreshLogs').onclick = async () => {
  const data = await api('/api/logs');
  $('logsBody').innerHTML = (data.logs || []).map((l) => `
    <tr><td>${l.at}</td><td>${l.type}</td><td>${JSON.stringify(l)}</td></tr>
  `).join('');
};

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

loadMeta();
refreshAssignments();
