/** ===================================================================
 *  Dashboard v2 — owner-only view of the shop.
 *
 *  Talks to the same v2 Apps Script web app as the rider app. Every phone
 *  shares ONE Apps Script queue (~3s per request), so this page is careful:
 *   - everything comes back in ONE request (getDashboard), cached server-side;
 *   - it refreshes on its own only every 3 minutes, and never while hidden;
 *   - every save returns the refreshed dashboard in the same response.
 *  The last payload is also kept in localStorage so the page opens instantly.
 * =================================================================== */

const GAS_URL = window.POS_CONFIG.GAS_URL;
const AUTO_REFRESH_MS = 3 * 60 * 1000;
// one cache per environment: staging and production share this origin's localStorage
const LOCAL_KEY = 'dash_v2_last_' + (window.POS_CONFIG.ENV || 'production');

const DAY_NAMES = ['อาทิตย์', 'จันทร์', 'อังคาร', 'พุธ', 'พฤหัสฯ', 'ศุกร์', 'เสาร์'];
const DAY_SHORT = ['อา.', 'จ.', 'อ.', 'พ.', 'พฤ.', 'ศ.', 'ส.'];
const PERIODS = [
  { id: 'today', label: 'วันนี้' },
  { id: 'yesterday', label: 'เมื่อวาน' },
  { id: '7d', label: '7 วัน' },
  { id: 'month', label: 'เดือนนี้' },
  { id: '30d', label: '30 วัน' },
];
const DAMAGE_REASONS = ['แตก / รั่ว', 'หมดอายุ', 'บุบ / ฉลากเสีย', 'หาย', 'อื่นๆ'];
const LINEJS_CMD_LABEL = {
  run_now: 'โพสต์เลยตอนนี้', stop: 'หยุดรอบที่กำลังโพสต์', set_config: 'ตั้งค่าตาราง', set_text: 'แก้ข้อความโพสต์',
};
const CMD_STATUS_LABEL = {
  pending: 'รอคอมที่ร้านรับคำสั่ง', sent: 'คอมรับคำสั่งแล้ว กำลังทำ', done: 'สำเร็จ', error: 'ไม่สำเร็จ', expired: 'หมดเวลา (คอมไม่ได้ออนไลน์)',
};

const state = {
  clientId: null,
  data: null,
  loadedAt: 0,
  loading: false,
  tab: 'overview',
  store: 'all',
  period: 'today',
  stockStore: null,
  donut: 'pay',      // overview donut: 'pay' | 'courier'
  itemQuery: '',     // overview top-items search
  modalSubmit: null,
};

/* ---------------- utils ---------------- */
function getClientId() {
  // the same id the rider app created on this phone/browser, so "Owner" in
  // the Users sheet is all it takes to open the dashboard
  let id = null;
  try { id = localStorage.getItem('pos_client_id'); } catch (e) { /* private mode */ }
  if (!id) {
    id = 'CID-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    try { localStorage.setItem('pos_client_id', id); } catch (e) { /* ignore */ }
  }
  return id;
}

function esc(v) {
  return String(v === null || v === undefined ? '' : v).replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function baht(n, digits = 0) {
  return Number(n || 0).toLocaleString('th-TH', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function fmtQty(n) {
  return Number(n || 0).toLocaleString('th-TH', { maximumFractionDigits: 2 });
}

function newUid() {
  return 'D-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

let toastTimer;
function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

/* dates are 'YYYY-MM-DD' strings in Thai time */
function addDays(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}
function daysBetween(a, b) {
  const pa = a.split('-').map(Number), pb = b.split('-').map(Number);
  return Math.round((Date.UTC(pb[0], pb[1] - 1, pb[2]) - Date.UTC(pa[0], pa[1] - 1, pa[2])) / 86400000);
}
function shortDate(ymd) {
  const [, m, d] = ymd.split('-').map(Number);
  return `${d}/${m}`;
}

function bangkokNow() {
  const parts = {};
  new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', weekday: 'short', hour12: false,
  }).formatToParts(new Date()).forEach(p => (parts[p.type] = p.value));
  const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday);
  return { ymd: `${parts.year}-${parts.month}-${parts.day}`, hm: `${parts.hour === '24' ? '00' : parts.hour}:${parts.minute}`, dow };
}

/* ---------------- API (same safety net as the rider app) ---------------- */
async function apiFetch(url, options, { timeoutMs = 30000, retries = 1 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, Object.assign({ signal: ctrl.signal }, options));
      if (!res.ok) throw new Error(`เซิร์ฟเวอร์ตอบกลับผิดพลาด (HTTP ${res.status})`);
      const text = await res.text();
      try { return JSON.parse(text); } catch (e) { throw new Error('เซิร์ฟเวอร์ไม่ได้ตอบกลับเป็นข้อมูลที่ถูกต้อง (Apps Script อาจติดโควตา)'); }
    } catch (err) {
      lastErr = err && err.name === 'AbortError' ? new Error(`เซิร์ฟเวอร์ไม่ตอบกลับภายใน ${Math.round(timeoutMs / 1000)} วินาที`) : err;
      if (attempt === retries) break;
      await new Promise(r => setTimeout(r, 1200 * (attempt + 1)));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

/* Shop tablet ("Store" user): owner rights come from the PIN typed on the
 * POS page, as a 5-minute token kept in sessionStorage (see pinToken in app.js).
 * Every request carries it; when it runs out the tablet goes back to the POS. */
const PIN_KEY = 'pos_pin_' + (window.POS_CONFIG.ENV || 'x');
function pinEntry() {
  try { return JSON.parse(sessionStorage.getItem(PIN_KEY) || 'null'); } catch (e) { return null; }
}
function pinToken() {
  const p = pinEntry();
  return p && p.exp > Date.now() ? p.token : '';
}
function lockTablet() {
  try { sessionStorage.removeItem(PIN_KEY); } catch (e) { /* ignore */ }
  window.location.href = 'index.html';
}
setInterval(() => { const p = pinEntry(); if (p && p.exp <= Date.now()) lockTablet(); }, 5000);

function apiGet(action, params) {
  const url = new URL(GAS_URL);
  url.searchParams.set('action', action);
  if (state.clientId) url.searchParams.set('client_id', state.clientId);
  if (pinToken()) url.searchParams.set('pin_token', pinToken());
  Object.entries(params || {}).forEach(([k, v]) => url.searchParams.set(k, v));
  return apiFetch(url.toString(), {});
}

function apiPost(action, payload, opts) {
  return apiFetch(GAS_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(Object.assign({ action, client_id: state.clientId, pin_token: pinToken() }, payload)),
  }, opts);
}

/* ---------------- loading ---------------- */
function setUpdated() {
  const el = document.getElementById('dash-updated');
  document.getElementById('btn-refresh').classList.toggle('spinning', state.loading);
  document.body.classList.toggle('is-loading', !!state.loading);
  if (!state.data) { el.textContent = state.loading ? 'กำลังโหลด...' : ''; return; }
  const at = state.data.server_now || state.data.generated_at || '';
  el.textContent = 'Dashboard · ' + (state.loading ? 'กำลังอัปเดต... · ' : '') + 'ข้อมูลเมื่อ ' + at.slice(11, 16) + ' น.' + (at.slice(0, 10) !== bangkokNow().ymd ? ' (' + at.slice(0, 10) + ')' : '');
}

function applyData(data) {
  state.data = data;
  state.loadedAt = Date.now();
  // never keep a copy on the shop tablet: staff could open it without the PIN
  if (!pinEntry()) { try { localStorage.setItem(LOCAL_KEY, JSON.stringify(data)); } catch (e) { /* quota / private mode */ } }
  render();
}

async function load({ fresh = false } = {}) {
  if (state.loading) return;
  if (String(GAS_URL).indexOf('PASTE_') === 0) {
    renderMessage('⚙️', 'ยังไม่ได้ตั้งค่า', 'ใส่ URL ของ Apps Script v2 ในไฟล์ config.js ก่อน');
    return;
  }
  state.loading = true;
  setUpdated();
  try {
    const params = { client_id: state.clientId };
    if (fresh) params.fresh = '1';
    const res = await apiGet('getDashboard', params);
    if (res.need_pin) { lockTablet(); return; } // shop tablet: PIN missing or expired
    if (res.not_owner) {
      state.data = null;
      try { localStorage.removeItem(LOCAL_KEY); } catch (e) { /* ignore */ }
      renderMessage('🔒', 'หน้านี้สำหรับเจ้าของร้านเท่านั้น',
        `ให้เจ้าของร้านเปิดชีต Users แล้วพิมพ์ <b>Owner</b> (หรือ Admin) ในช่อง permission ของแถวที่มี client_id นี้:<br><code>${esc(state.clientId)}</code>`);
      return;
    }
    if (!res.ok) throw new Error(res.error || 'โหลดไม่สำเร็จ');
    applyData(res.dashboard);
  } catch (err) {
    console.error(err);
    toast('โหลดข้อมูลไม่สำเร็จ: ' + (err.message || err));
    if (!state.data) renderMessage('⚠️', 'โหลดข้อมูลไม่สำเร็จ', esc(err.message || err) + '<br>กด ⟳ เพื่อลองอีกครั้ง');
  } finally {
    state.loading = false;
    setUpdated();
  }
}

/** Every owner write returns the fresh dashboard in the same response. */
async function ownerAction(action, payload, okMsg) {
  const body = Object.assign({ client_uid: newUid() }, payload);
  state.loading = true;
  setUpdated();
  try {
    const res = await apiPost(action, body, { timeoutMs: 40000, retries: 2 });
    if (!res.ok) throw new Error(res.error || 'บันทึกไม่สำเร็จ');
    if (res.dashboard) applyData(res.dashboard);
    toast(okMsg || 'บันทึกแล้ว');
    return res;
  } catch (err) {
    console.error(err);
    toast('ไม่สำเร็จ: ' + (err.message || err));
    throw err;
  } finally {
    state.loading = false;
    setUpdated();
  }
}

/* ---------------- stats from DailyStats rows ---------------- */
function periodRange(period, today) {
  if (period === 'today') return [today, today];
  if (period === 'yesterday') { const y = addDays(today, -1); return [y, y]; }
  if (period === '7d') return [addDays(today, -6), today];
  if (period === '30d') return [addDays(today, -29), today];
  return [today.slice(0, 8) + '01', today]; // month
}

function previousRange([from, to]) {
  const len = daysBetween(from, to) + 1;
  return [addDays(from, -len), addDays(from, -1)];
}

function dailyRows() {
  const d = state.data.daily || { cols: [], rows: [] };
  const c = {};
  d.cols.forEach((name, i) => (c[name] = i));
  return d.rows.map(r => ({
    date: r[c.date], store_id: r[c.store_id], dim: r[c.dim], key: r[c.key], label: r[c.label],
    orders: r[c.orders], qty: r[c.qty], revenue: r[c.revenue], cost: r[c.cost], revenue_costed: r[c.revenue_costed],
    after_hours: r[c.after_hours], outsourced: r[c.outsourced], voided: r[c.voided],
  }));
}

function aggregate(rows, [from, to], store) {
  const inRange = rows.filter(r => r.date >= from && r.date <= to && (store === 'all' || r.store_id === store));
  const total = { orders: 0, qty: 0, revenue: 0, cost: 0, revenue_costed: 0, after_hours: 0, outsourced: 0, voided: 0 };
  const byDim = { item: {}, courier: {}, hour: {}, day: {}, pay: {} };
  inRange.forEach(r => {
    if (r.dim === 'total') {
      Object.keys(total).forEach(k => (total[k] += Number(r[k] || 0)));
      const d = byDim.day[r.date] || (byDim.day[r.date] = { revenue: 0, orders: 0 });
      d.revenue += r.revenue; d.orders += r.orders;
      return;
    }
    const bucket = byDim[r.dim];
    if (!bucket) return;
    const key = r.dim === 'hour' ? String(r.key).replace(/^h/, '').padStart(2, '0') : String(r.key);
    const b = bucket[key] || (bucket[key] = { label: r.label, orders: 0, qty: 0, revenue: 0, outsourced: 0 });
    b.orders += r.orders; b.qty += r.qty; b.revenue += r.revenue; b.outsourced += r.outsourced;
  });
  return { total, byDim };
}

/* ---------------- rendering helpers ---------------- */
function renderMessage(icon, title, html) {
  document.getElementById('main').innerHTML = `
    <div class="card locked">
      <div class="big">${icon}</div>
      <h2>${esc(title)}</h2>
      <p class="muted">${html}</p>
    </div>`;
  setUpdated();
}

function storeName(id) {
  if (id === '*' || id === 'all') return 'ทุกร้าน';
  const s = (state.data.stores || []).find(x => x.store_id === id);
  return s ? s.name : id;
}

function itemById(id) {
  return (state.data.inventory || []).find(i => i.item_id === id);
}

/** 'out' | 'low' | 'ok' | 'untracked' */
function stockLevel(item) {
  if (item.stock_qty === null || item.stock_qty === undefined) return 'untracked';
  const alert = item.low_stock_alert !== null && item.low_stock_alert !== undefined ? item.low_stock_alert : state.data.low_stock_default;
  if (item.stock_qty <= 0) return 'out';
  if (item.stock_qty <= alert) return 'low';
  return 'ok';
}

function stockBadge(level) {
  if (level === 'out') return '<span class="badge critical">⛔ หมด</span>';
  if (level === 'low') return '<span class="badge warning">⚠️ ใกล้หมด</span>';
  if (level === 'ok') return '<span class="badge good">✓ ปกติ</span>';
  return '<span class="badge neutral">ยังไม่นับ</span>';
}

/** Items that hold their own stock (not "x3" packs that draw from another). */
function stockItems(storeId) {
  return (state.data.inventory || [])
    .filter(i => i.store_id === storeId && !(i.stock_item_id && itemById(i.stock_item_id)))
    .sort((a, b) => a.sort_order - b.sort_order);
}

function openStateLabel(storeId) {
  const st = (state.data.open_now || {})[storeId] || { open: true };
  if (st.open) return '<span class="badge good">🟢 เปิดอยู่</span>';
  if (st.reason === 'holiday') return `<span class="badge critical">🔴 วันหยุด${st.note ? ' · ' + esc(st.note) : ''}</span>`;
  return '<span class="badge critical">🔴 ปิดอยู่</span>';
}

function todayHoursText(storeId) {
  const dow = bangkokNow().dow;
  const row = (state.data.hours || []).find(h => h.store_id === storeId && h.day === dow);
  if (!row) return 'ยังไม่ได้ตั้งเวลา';
  if (row.closed) return 'วันนี้ปิดทั้งวัน';
  return `วันนี้ ${row.open_time}–${row.close_time} น.`;
}

function niceMax(v) {
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  const n = v / p;
  const step = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
  return step * p;
}

function shortBaht(v) {
  if (v >= 1000) return (v / 1000).toLocaleString('th-TH', { maximumFractionDigits: 1 }) + 'k';
  return baht(v);
}

function hbarList(rows, { valueText, max }) {
  if (!rows.length) return '<div class="muted small">ยังไม่มีข้อมูลในช่วงนี้</div>';
  const m = max || Math.max(1, ...rows.map(r => r.value));
  return `<div class="hbar-list">${rows.map(r => `
    <div class="hbar-row" title="${esc(r.tip || '')}">
      <div class="hbar-name">${esc(r.name)}</div>
      <div class="hbar-val num">${valueText(r)}</div>
      <div class="hbar-track"><div class="hbar-fill" style="width:${Math.max(1.5, (r.value / m) * 100)}%"></div></div>
    </div>`).join('')}</div>`;
}

function orderFlags(o) {
  const out = [];
  if (o.status === 'ยกเลิก') out.push('<span class="badge neutral">✕ ยกเลิกแล้ว</span>');
  if (o.after_hours) out.push('<span class="badge info">🌙 บันทึกตอนร้านปิด</span>');
  if (o.outsourced) out.push(`<span class="badge warning">🛒 ซื้อจากร้านอื่น: ${esc(o.outsourced)}</span>`);
  return out.length ? `<div class="flags">${out.join('')}</div>` : '';
}

/* ---------------- side drawer (☰): the dashboard's sections ---------------- */
const TAB_TITLE = { overview: 'ภาพรวม', stock: 'สต็อก', damage: 'ของเสียหาย', devices: 'เครื่องที่ใช้งาน', hours: 'เวลาเปิด-ปิด', linejs: 'LineJs', system: 'ระบบ' };

function updateDrawer() {
  document.getElementById('dash-section').textContent = TAB_TITLE[state.tab] || TAB_TITLE.overview; // short: fits one line on a phone
  document.querySelectorAll('#drawer-nav [data-tab]').forEach(b => b.classList.toggle('current', b.dataset.tab === state.tab));
  const pending = state.data ? (state.data.damaged || []).filter(x => x.status === 'รอตรวจ').length : 0;
  const badge = document.getElementById('badge-damage');
  badge.hidden = !pending;
  badge.textContent = pending;
  const waiting = pendingDevices().length;
  const db = document.getElementById('badge-devices');
  db.hidden = !waiting;
  db.textContent = waiting;
}

function pendingDevices() {
  return state.data ? (state.data.devices || []).filter(x => x.state === 'pending') : [];
}

function openDrawer() {
  document.getElementById('drawer-overlay').hidden = false;
  const d = document.getElementById('drawer');
  d.classList.add('open');
  d.setAttribute('aria-hidden', 'false');
}

function closeDrawer() {
  document.getElementById('drawer-overlay').hidden = true;
  const d = document.getElementById('drawer');
  d.classList.remove('open');
  d.setAttribute('aria-hidden', 'true');
}

/* ---------------- render: main switch ---------------- */
function render() {
  setUpdated();
  updateDrawer();
  if (!state.data) return;
  updateBell();
  const main = document.getElementById('main');
  const views = { overview: renderOverview, stock: renderStock, damage: renderDamage, devices: renderDevices, hours: renderHours, linejs: renderLineJs, system: renderSystem };
  main.innerHTML = (views[state.tab] || renderOverview)();
  const search = document.getElementById('item-search');
  if (search && state.itemQuery) search.dispatchEvent(new Event('input', { bubbles: true }));
}

/* ---------------- tab: overview ---------------- */

// categorical slots (validated light + dark in dashboard.css as --c1..--c7);
// colour follows the entity: couriers are coloured by their place in a stable
// name order, never by this period's rank, so a filter never repaints them
const PAY_SLOT = { 'เงินสด': 'var(--c2)', 'โอน': 'var(--c3)' };
const COURIER_SLOTS = ['var(--c1)', 'var(--c2)', 'var(--c3)', 'var(--c4)', 'var(--c5)', 'var(--c6)', 'var(--c7)'];

function optimizedImageUrl(url) { // same rule as app.js
  const src = String(url || '');
  const m = src.match(/^images\/(.+)\.(png|jpe?g)$/i);
  return m ? `images/opt/${m[1]}.jpg` : src;
}

function icon(id, cls = 'ic') {
  return `<svg class="${cls}" aria-hidden="true"><use href="#${id}"/></svg>`;
}

/** ▲ 12% pill against the previous period of the same length. */
function deltaPill(cur, prev) {
  if (!prev) return cur ? '<span class="delta-note">ไม่มีข้อมูลช่วงก่อนหน้า</span>' : '<span class="delta-note">&nbsp;</span>';
  const pct = ((cur - prev) / Math.abs(prev)) * 100;
  const up = pct >= 0;
  return `<span class="delta ${up ? 'up' : 'down'}">${icon(up ? 'd-up' : 'd-down')}${up ? '+' : '−'}${Math.abs(pct).toFixed(0)}%</span><span class="delta-note">เทียบช่วงก่อนหน้า</span>`;
}

function kpiCard(iconId, label, value, delta, extra) {
  return `
    <div class="card kpi">
      <div class="kpi-top"><span class="kpi-icon">${icon(iconId)}</span><span class="label">${label}</span></div>
      <div class="value num">${value}</div>
      <div class="kpi-delta">${delta}</div>
      ${extra ? `<div class="sub">${extra}</div>` : ''}
    </div>`;
}

/** Line + area chart. The SVG draws the shape; an HTML layer of columns on top
 *  carries the tooltip, crosshair and dot (so hit targets are the full column). */
function lineChart(points, { valueFmt, labelEvery = 1 }) {
  const n = points.length;
  const nice = niceMax(Math.max(1, ...points.map(p => p.value)));
  const xy = points.map((p, i) => [i + 0.5, 100 - (p.value / nice) * 100]);
  const line = xy.map((q, i) => (i ? 'L' : 'M') + q[0].toFixed(2) + ' ' + q[1].toFixed(2)).join(' ');
  const area = `${line} L${(n - 0.5).toFixed(2)} 100 L0.5 100 Z`;
  const grid = [0.25, 0.5, 0.75, 1].map(f => `
    <div class="chart-grid" style="bottom:${f * 100}%"></div>
    <div class="chart-ylabel num" style="bottom:${f * 100}%">${esc(valueFmt(nice * f, true))}</div>`).join('');
  const cols = points.map((p, i) => `
    <div class="chart-col" data-tip="${esc(p.tip)}" data-i="${i}">
      <i class="lc-dot" style="bottom:${(p.value / nice) * 100}%"></i>
    </div>`).join('');
  const labels = points.map((p, i) => `<span>${i % labelEvery === 0 ? esc(p.label) : ''}</span>`).join('');
  return `
    <div class="chart line-chart">
      <div class="chart-plot">${grid}<div class="chart-ylabel num" style="bottom:0">0</div>
        <svg class="lc-svg" viewBox="0 0 ${n} 100" preserveAspectRatio="none" aria-hidden="true">
          <defs><linearGradient id="lc-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stop-color="var(--brand)" stop-opacity=".28"/><stop offset="1" stop-color="var(--brand)" stop-opacity="0"/>
          </linearGradient></defs>
          <path d="${area}" fill="url(#lc-fill)"/>
          <path d="${line}" class="lc-line"/>
        </svg>
        <div class="chart-bars">${cols}</div>
      </div>
      <div class="chart-xlabels">${labels}</div>
    </div>`;
}

/** Donut + legend list (the legend doubles as the table view). */
function donutChart(segs, { centerLabel, valueText }) {
  const total = segs.reduce((s, x) => s + Math.max(0, x.value), 0);
  if (!total) return '<div class="muted small donut-empty">ยังไม่มีข้อมูลในช่วงนี้</div>';
  const gap = segs.filter(s => s.value > 0).length > 1 ? 0.8 : 0; // surface gap between slices
  let at = 0;
  const arcs = segs.filter(s => s.value > 0).map(s => {
    const len = (s.value / total) * 100;
    const pct = Math.round(len);
    const out = `<circle class="donut-seg" cx="21" cy="21" r="15.915" style="stroke:${s.color}"
      stroke-dasharray="${Math.max(0.01, len - gap).toFixed(3)} ${(100 - len + gap).toFixed(3)}" stroke-dashoffset="${(25 - at).toFixed(3)}"
      data-tip="${esc(`${s.name} · ${valueText(s.value)} · ${pct}%`)}"></circle>`;
    at += len;
    return out;
  }).join('');
  const legend = segs.map(s => `
    <li><i class="sw" style="background:${s.color}"></i><span class="lg-name">${esc(s.name)}</span>
      <b class="num">${valueText(s.value)}</b><span class="lg-pct num">${total ? Math.round((s.value / total) * 100) : 0}%</span></li>`).join('');
  return `
    <div class="donut-wrap">
      <div class="donut">
        <svg viewBox="0 0 42 42" role="img" aria-label="${esc(centerLabel)}">
          <circle cx="21" cy="21" r="15.915" class="donut-track"></circle>${arcs}
        </svg>
        <div class="donut-center"><b class="num">${valueText(total)}</b><span>${esc(centerLabel)}</span></div>
      </div>
      <ul class="donut-legend">${legend}</ul>
    </div>`;
}

/** Everything that needs the owner's attention — shown under the 🔔. */
function collectAlerts() {
  const d = state.data;
  if (!d) return [];
  const today = bangkokNow().ymd;
  const out = [];
  const row = (cls, text, tab, btn) => `<div class="alert ${cls}"><span>${text}</span><button class="btn small" data-act="goto" data-id="${tab}">${btn}</button></div>`;
  d.stores.forEach(s => stockItems(s.store_id).forEach(i => {
    if (!i.active) return;
    const lv = stockLevel(i);
    if (lv === 'out') out.push(row('critical', `⛔ <b>${esc(i.item_name)}</b> หมดสต็อก · ${esc(s.name)}`, 'stock', 'ดู'));
    else if (lv === 'low') out.push(row('warning', `⚠️ <b>${esc(i.item_name)}</b> เหลือ ${fmtQty(i.stock_qty)} แพ็ค · ${esc(s.name)}`, 'stock', 'ดู'));
  }));
  const lj = d.linejs || {};
  const ljEnabled = lj.status && lj.status.config && lj.status.config.enabled;
  if (ljEnabled && (lj.age_sec === null || lj.age_sec > 600)) {
    out.push(row('warning', `📣 LineJs ไม่ได้ติดต่อมา ${lj.age_sec ? Math.round(lj.age_sec / 60) + ' นาที' : ''} — คอมที่ร้านอาจปิดอยู่`, 'linejs', 'ดู'));
  }
  const pendingDamage = (d.damaged || []).filter(x => x.status === 'รอตรวจ');
  if (pendingDamage.length) out.push(row('warning', `⏳ คนส่งแจ้งสินค้าเสียหาย รอคุณตรวจ ${pendingDamage.length} รายการ`, 'damage', 'ตรวจ'));
  const waitingDevices = pendingDevices();
  if (waitingDevices.length) out.push(row('warning', `📱 มีเครื่องใหม่รออนุมัติ ${waitingDevices.length} เครื่อง`, 'devices', 'ดู'));
  const recentErr = (d.errors || []).filter(e => e.timestamp.slice(0, 10) === today);
  if (recentErr.length) out.push(row('info', `🛠 วันนี้ระบบบันทึกข้อผิดพลาด ${recentErr.length} รายการ`, 'system', 'ดู'));
  return out;
}

function updateBell() {
  const alerts = collectAlerts();
  const count = document.getElementById('bell-count');
  count.hidden = !alerts.length;
  count.textContent = alerts.length;
  document.getElementById('bell-list').innerHTML = alerts.length
    ? `<div class="alert-list">${alerts.join('')}</div>`
    : '<div class="bell-empty">✓ ไม่มีเรื่องต้องดูแล</div>';
}

function rangeText(range) {
  return range[0] === range[1] ? shortDate(range[0]) : `${shortDate(range[0])} – ${shortDate(range[1])}`;
}

function renderOverview() {
  const d = state.data;
  const today = bangkokNow().ymd;
  const range = periodRange(state.period, today);
  const rows = dailyRows();
  const cur = aggregate(rows, range, state.store);
  const prev = aggregate(rows, previousRange(range), state.store);
  const t = cur.total, p = prev.total;
  const profit = t.revenue_costed - t.cost;
  const prevProfit = p.revenue_costed - p.cost;
  const avg = t.orders ? t.revenue / t.orders : 0;
  const prevAvg = p.orders ? p.revenue / p.orders : 0;
  const costedShare = t.revenue ? Math.round((t.revenue_costed / t.revenue) * 100) : 0;

  const damage = (d.damaged || []).filter(x => x.status === 'บันทึกแล้ว' && x.timestamp.slice(0, 10) >= range[0] && x.timestamp.slice(0, 10) <= range[1] && (state.store === 'all' || x.store_id === state.store));
  const damageLoss = damage.reduce((s, x) => s + (x.cost_loss || 0), 0);
  const damageQty = damage.reduce((s, x) => s + x.qty, 0);

  const storeChips = [{ id: 'all', name: 'ทุกร้าน' }].concat(d.stores.map(s => ({ id: s.store_id, name: s.name })))
    .map(s => `<button class="chip${state.store === s.id ? ' active' : ''}" data-act="store" data-id="${esc(s.id)}">${esc(s.name)}</button>`).join('');
  const periodChips = PERIODS.map(pd => `<button class="seg-btn${state.period === pd.id ? ' active' : ''}" data-act="period" data-id="${pd.id}">${pd.label}</button>`).join('');

  // ---- store status cards
  const storeCards = d.stores.map(s => `
    <div class="card store-status">
      <div class="store-dot">${esc(s.logo_emoji || '🏪')}</div>
      <div style="flex:1;min-width:0">
        <div class="name">${esc(s.name)}</div>
        <div class="small muted">${esc(todayHoursText(s.store_id))}</div>
      </div>
      ${openStateLabel(s.store_id)}
    </div>`).join('');

  // ---- trend chart
  let chartHtml, chartTitle;
  if (range[0] === range[1]) {
    chartTitle = 'ยอดขายรายชั่วโมง';
    const hours = cur.byDim.hour;
    const keys = Object.keys(hours).map(Number);
    const lo = Math.min(8, ...keys), hi = Math.max(20, ...keys);
    const pts = [];
    for (let h = lo; h <= hi; h++) {
      const k = String(h).padStart(2, '0');
      const b = hours[k] || { revenue: 0, orders: 0 };
      pts.push({ label: k, value: b.revenue, tip: `${k}:00–${k}:59 · ${baht(b.revenue)} บาท · ${b.orders} ออเดอร์` });
    }
    chartHtml = lineChart(pts, { valueFmt: shortBaht, labelEvery: pts.length > 14 ? 2 : 1 });
  } else {
    chartTitle = 'ยอดขายรายวัน';
    const pts = [];
    for (let day = range[0]; day <= range[1]; day = addDays(day, 1)) {
      const b = cur.byDim.day[day] || { revenue: 0, orders: 0 };
      const dow = new Date(day + 'T00:00:00Z').getUTCDay();
      pts.push({ label: shortDate(day), value: b.revenue, tip: `${DAY_NAMES[dow]} ${shortDate(day)} · ${baht(b.revenue)} บาท · ${b.orders} ออเดอร์` });
    }
    chartHtml = lineChart(pts, { valueFmt: shortBaht, labelEvery: pts.length > 10 ? Math.ceil(pts.length / 7) : 1 });
  }

  // ---- donut: payment method or courier
  let segs;
  if (state.donut === 'courier') {
    const order = Array.from(new Set(rows.filter(r => r.dim === 'courier').map(r => r.label))).sort((a, b) => a.localeCompare(b, 'th'));
    const slotOf = name => COURIER_SLOTS[order.indexOf(name) % COURIER_SLOTS.length];
    const list = Object.keys(cur.byDim.courier).map(k => cur.byDim.courier[k]).filter(c => c.revenue > 0).sort((a, b) => b.revenue - a.revenue);
    const named = order.length <= COURIER_SLOTS.length ? list : list.slice(0, COURIER_SLOTS.length - 1);
    segs = named.map(c => ({ name: c.label === '-' ? 'ไม่ระบุคนส่ง' : c.label, value: c.revenue, color: slotOf(c.label) }));
    const rest = list.slice(named.length).reduce((s, c) => s + c.revenue, 0);
    if (rest) segs.push({ name: 'อื่นๆ', value: rest, color: 'var(--c-other)' });
  } else {
    const pay = cur.byDim.pay;
    segs = ['เงินสด', 'โอน'].map(k => ({ name: k, value: pay[k] ? pay[k].revenue : 0, color: PAY_SLOT[k] }));
    const unknown = Object.keys(pay).filter(k => !PAY_SLOT[k]).reduce((s, k) => s + pay[k].revenue, 0);
    if (unknown) segs.push({ name: 'ไม่ระบุ (ออเดอร์เก่า)', value: unknown, color: 'var(--c-other)' });
  }
  const donutHtml = donutChart(segs, { centerLabel: 'ยอดขาย', valueText: v => baht(v) + ' ฿' });

  // ---- top products table
  const items = Object.keys(cur.byDim.item).map(k => Object.assign({ id: k }, cur.byDim.item[k])).filter(i => i.qty > 0 || i.revenue > 0).sort((a, b) => b.revenue - a.revenue);
  const itemTotal = items.reduce((s, i) => s + i.revenue, 0);
  const itemRows = items.map((i, n) => {
    const inv = itemById(i.id);
    const img = inv && inv.image_url ? `<img src="${esc(optimizedImageUrl(inv.image_url))}" alt="" loading="lazy">` : '<span class="ph">🥤</span>';
    const share = itemTotal ? (i.revenue / itemTotal) * 100 : 0;
    return `<tr data-name="${esc(String(i.label).toLowerCase())}">
      <td class="rank num">${n + 1}</td>
      <td><div class="item-cell"><span class="thumb">${img}</span><span class="item-name">${esc(i.label)}${i.outsourced ? `<small>ซื้อร้านอื่น ${fmtQty(i.outsourced)}</small>` : ''}</span></div></td>
      <td class="r num hide-sm">${inv ? baht(inv.price) : '-'}</td>
      <td class="r num">${fmtQty(i.qty)}</td>
      <td class="r num"><b>${baht(i.revenue)}</b></td>
      <td class="share-cell hide-sm"><div class="share"><div class="share-track"><div class="share-fill" style="width:${Math.max(2, share)}%"></div></div><span class="num">${share.toFixed(0)}%</span></div></td>
    </tr>`;
  }).join('');

  // ---- couriers
  const unpaid = {};
  (d.earnings || []).forEach(e => (unpaid[e.courier] = e.total));
  const couriers = Object.keys(cur.byDim.courier).map(k => cur.byDim.courier[k]).sort((a, b) => b.revenue - a.revenue);
  const courierNames = Array.from(new Set(couriers.map(c => c.label).concat(Object.keys(unpaid))));
  const courierRows = courierNames.map(name => {
    const c = couriers.find(x => x.label === name) || { orders: 0, revenue: 0 };
    return `<tr>
      <td><b>${esc(name)}</b></td>
      <td class="r num">${fmtQty(c.orders)}</td>
      <td class="r num">${baht(c.revenue)}</td>
      <td class="r num">${unpaid[name] !== undefined ? `${baht(unpaid[name], 2)} <button class="info-btn" data-act="earning-info" data-id="${esc(name)}" aria-label="ดูที่มาของค่าส่ง ${esc(name)}">i</button>` : '-'}</td>
      <td class="r">${unpaid[name] ? `<button class="btn small" data-act="reset-courier" data-id="${esc(name)}">จ่ายแล้ว</button>` : ''}</td>
    </tr>`;
  }).join('');

  // ---- recent orders
  const storesShown = state.store === 'all' ? d.stores.map(s => s.store_id) : [state.store];
  const recent = [];
  storesShown.forEach(sid => (d.recent_orders[sid] || []).forEach(o => recent.push(Object.assign({ store_id: sid }, o))));
  recent.sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1));
  const recentHtml = recent.slice(0, 15).map(o => `
    <div class="list-item${o.status === 'ยกเลิก' ? ' voided' : ''}">
      <div class="top"><span><b>${esc(o.timestamp.slice(11, 16))}</b> · ${esc(o.customer_name || 'ลูกค้าหน้าร้าน')}</span><b class="num">${baht(o.total)} ฿</b></div>
      <div class="meta">${esc(o.timestamp.slice(0, 10))} · ${esc(storeName(o.store_id))} · ส่งโดย ${esc(o.courier || '-')} · บันทึกโดย ${esc(o.user_name || '-')}</div>
      <div class="small">${esc(o.item_summary || '')}</div>
      ${orderFlags(o)}
    </div>`).join('') || '<div class="muted small">ยังไม่มีออเดอร์</div>';

  return `
    <div class="toolbar">
      <div class="chip-row">${storeChips}</div>
      <div class="toolbar-right">
        <span class="range-pill">${icon('d-calendar')}${esc(rangeText(range))}</span>
        <div class="seg" role="group" aria-label="ช่วงเวลา">${periodChips}</div>
      </div>
    </div>

    <div class="grid grid-kpi">
      ${kpiCard('d-coin', 'ยอดขาย', `${baht(t.revenue)} ฿`, deltaPill(t.revenue, p.revenue))}
      ${kpiCard('d-receipt', 'จำนวนออเดอร์', fmtQty(t.orders), deltaPill(t.orders, p.orders))}
      ${kpiCard('d-trend', 'กำไรขั้นต้น (ประมาณ)', `${baht(profit)} ฿`, deltaPill(profit, prevProfit), `คิดจากสินค้าที่มีต้นทุน ${costedShare}% ของยอดขาย`)}
      ${kpiCard('d-basket', 'เฉลี่ยต่อออเดอร์', `${baht(avg)} ฿`, deltaPill(avg, prevAvg), `${fmtQty(t.qty)} ชิ้นทั้งหมด`)}
    </div>

    <div class="grid grid-chart">
      <div class="card">
        <div class="card-head"><h2>${chartTitle}</h2><span class="small muted">แตะกราฟเพื่อดูตัวเลข</span></div>
        ${chartHtml}
      </div>
      <div class="card">
        <div class="card-head"><h2>สัดส่วนยอดขาย</h2>
          <div class="seg seg-sm" role="group" aria-label="แยกตาม">
            <button class="seg-btn${state.donut !== 'courier' ? ' active' : ''}" data-act="donut" data-id="pay">ชำระเงิน</button>
            <button class="seg-btn${state.donut === 'courier' ? ' active' : ''}" data-act="donut" data-id="courier">คนส่ง</button>
          </div>
        </div>
        ${donutHtml}
      </div>
    </div>

    <div class="card section-card">
      <div class="card-head"><h2>สินค้าขายดี</h2>
        <label class="search">${icon('d-search')}<input id="item-search" type="search" placeholder="ค้นหาสินค้า" value="${esc(state.itemQuery)}" aria-label="ค้นหาสินค้า"></label>
      </div>
      ${itemRows ? `<div class="table-wrap"><table class="items-table">
        <thead><tr><th>#</th><th>สินค้า</th><th class="r hide-sm">ราคา</th><th class="r">ขายได้</th><th class="r">ยอดขาย (฿)</th><th class="hide-sm">สัดส่วน</th></tr></thead>
        <tbody>${itemRows}</tbody>
      </table><div class="muted small no-match" hidden>ไม่พบสินค้าที่ค้นหา</div></div>` : '<div class="muted small">ยังไม่มีข้อมูลในช่วงนี้</div>'}
    </div>

    <div class="grid grid-2col">
      <div class="card">
        <div class="card-head"><h2>คนส่ง</h2></div>
        <div class="table-wrap">${courierRows ? `
          <table>
            <thead><tr><th>ชื่อ</th><th class="r">ออเดอร์</th><th class="r">ยอดขาย</th><th class="r">ค่าส่งค้างจ่าย*</th><th></th></tr></thead>
            <tbody>${courierRows}</tbody>
          </table>
          <div class="small muted" style="margin-top:6px">* ค่าส่งค้างจ่าย = ยอดสะสมทั้งหมดของร้านผู้ชายขายน้ำ ไม่ขึ้นกับช่วงเวลาที่เลือก</div>` : '<div class="muted small">ยังไม่มีข้อมูล</div>'}
        </div>
      </div>
      <div class="card">
        <div class="card-head"><h2>ออเดอร์ล่าสุด</h2></div>
        <div class="list recent-list">${recentHtml}</div>
      </div>
    </div>

    <div class="card-head outside"><h2>สถานะร้าน</h2></div>
    <div class="grid grid-status">
      ${storeCards}
      <div class="card flag-tile"><span class="icon">🌙</span><div><div class="value num">${fmtQty(t.after_hours)}</div><div class="label">ออเดอร์ตอนร้านปิด</div></div></div>
      <div class="card flag-tile"><span class="icon">🛒</span><div><div class="value num">${fmtQty(t.outsourced)}</div><div class="label">ออเดอร์ที่ซื้อจากร้านอื่น</div></div></div>
      <div class="card flag-tile"><span class="icon">✕</span><div><div class="value num">${fmtQty(t.voided)}</div><div class="label">ออเดอร์ที่ยกเลิก</div></div></div>
      <div class="card flag-tile" data-act="goto" data-id="damage" style="cursor:pointer"><span class="icon">💥</span><div><div class="value num">${baht(damageLoss)} ฿</div><div class="label">ของเสียหาย ${fmtQty(damageQty)} ชิ้น</div></div></div>
    </div>`;
}

/* ---------------- tab: stock ---------------- */
function renderStock() {
  const d = state.data;
  if (!state.stockStore || !d.stores.find(s => s.store_id === state.stockStore)) state.stockStore = d.stores[0] && d.stores[0].store_id;
  const sid = state.stockStore;
  const chips = d.stores.map(s => `<button class="chip${sid === s.store_id ? ' active' : ''}" data-act="stock-store" data-id="${esc(s.store_id)}">${esc(s.name)}</button>`).join('');

  const rows = stockItems(sid).map(i => {
    const lv = stockLevel(i);
    const packs = (d.inventory || []).filter(x => x.stock_item_id === i.item_id);
    const alert = i.low_stock_alert !== null ? i.low_stock_alert : d.low_stock_default;
    return `
      <div class="stock-row">
        <div>
          <div class="stock-name">${esc(i.item_name)}${i.active ? '' : ' <span class="badge neutral">ปิดขาย</span>'}</div>
          <div class="small" style="margin-top:3px">${stockBadge(lv)} ${lv !== 'untracked' ? `<span class="muted">เตือนเมื่อเหลือ ≤ ${fmtQty(alert)}</span>` : ''}</div>
          <div class="small muted">ต้นทุน ${i.cost_price !== null && i.cost_price !== undefined ? baht(i.cost_price, 2) + ' ฿/แพ็ค' : 'ยังไม่ได้ตั้ง'}</div>
        </div>
        <div class="stock-qty num">${lv === 'untracked' ? '–' : fmtQty(i.stock_qty)}<br><small>แพ็ค</small></div>
        ${packs.length ? `<div class="stock-links">ใช้ร่วมกับ: ${packs.map(p => `${esc(p.item_name)} (ตัด ${fmtQty(p.stock_per_unit)} แพ็ค/ชุด)`).join(', ')}</div>` : ''}
        <div class="stock-actions">
          <button class="btn small primary" data-act="receive" data-id="${esc(i.item_id)}">+ รับของเข้า</button>
          <button class="btn small" data-act="count" data-id="${esc(i.item_id)}">นับ / ตั้งยอด</button>
          <button class="btn small" data-act="item-settings" data-id="${esc(i.item_id)}">⚙ ตั้งค่า</button>
        </div>
      </div>`;
  }).join('') || '<div class="muted small">ร้านนี้ยังไม่มีสินค้า</div>';

  const moves = (d.moves || []).filter(m => m.store_id === sid).slice(0, 30).map(m => `
    <tr>
      <td class="small">${esc(m.timestamp.slice(5, 16))}</td>
      <td>${esc(m.item_name)}<div class="small muted">${esc(m.type)}${m.total_price !== null && m.total_price !== undefined ? ` · ${baht(m.total_price, 2)} ฿ (${baht(m.unit_cost, 2)}/แพ็ค)` : ''}${m.note ? ' · ' + esc(m.note) : ''}${m.user_name ? ' · ' + esc(m.user_name) : ''}</div></td>
      <td class="r num"><b>${m.change > 0 ? '+' : ''}${fmtQty(m.change)}</b></td>
      <td class="r num">${m.balance_after === '' ? '-' : fmtQty(m.balance_after)}</td>
    </tr>`).join('');

  return `
    <div class="chip-row">${chips}</div>
    <div class="section">
      <div class="section-head"><h2>สต็อกคงเหลือ</h2><span class="small muted">หน่วย: แพ็ค</span></div>
      <div class="card">${rows}</div>
      <p class="small muted">สินค้าที่ขึ้น "ยังไม่นับ" ระบบจะไม่ตัดสต็อก กด "นับ / ตั้งยอด" เพื่อเริ่มนับ ·
      ถ้าสต็อกไม่พอตอนบันทึกออเดอร์ ระบบจะไม่ตัดสต็อก แต่ติดป้าย "ซื้อจากร้านอื่น" ให้แทน</p>
    </div>
    <div class="section">
      <div class="section-head"><h2>ความเคลื่อนไหวล่าสุด</h2></div>
      <div class="card table-wrap">${moves ? `<table><thead><tr><th>เวลา</th><th>รายการ</th><th class="r">เปลี่ยน</th><th class="r">คงเหลือ</th></tr></thead><tbody>${moves}</tbody></table>` : '<div class="muted small">ยังไม่มีความเคลื่อนไหว</div>'}</div>
    </div>`;
}

/* ---------------- tab: damaged goods ---------------- */
const DAMAGE_BADGE = {
  'รอตรวจ': '<span class="badge warning">⏳ รอตรวจ</span>',
  'บันทึกแล้ว': '<span class="badge good">✓ ยืนยันแล้ว</span>',
  'ไม่อนุมัติ': '<span class="badge neutral">✕ ไม่อนุมัติ</span>',
  'ยกเลิก': '<span class="badge neutral">✕ ยกเลิกแล้ว</span>',
};

function renderDamage() {
  const d = state.data;
  const today = bangkokNow().ymd;
  const monthStart = today.slice(0, 8) + '01';
  const confirmed = (d.damaged || []).filter(x => x.status === 'บันทึกแล้ว');
  const month = confirmed.filter(x => x.timestamp.slice(0, 10) >= monthStart);
  const byItem = {};
  month.forEach(x => {
    const b = byItem[x.item_id] || (byItem[x.item_id] = { name: x.item_name, qty: 0, loss: 0 });
    b.qty += x.qty; b.loss += x.cost_loss || 0;
  });
  const top = Object.values(byItem).sort((a, b) => b.qty - a.qty);
  const loss = month.reduce((s, x) => s + (x.cost_loss || 0), 0);
  const qty = month.reduce((s, x) => s + x.qty, 0);
  const noCost = month.filter(x => x.cost_loss === null).length;

  // reports with a photo: the photo sits on one line of the report
  const photoReports = {};
  (d.damaged || []).forEach(x => { if (x.has_photo && x.report_id) photoReports[x.report_id] = x.damage_id; });
  const photoBtn = x => {
    const id = x.has_photo ? x.damage_id : (x.report_id && photoReports[x.report_id]);
    return id ? `<button class="btn small" data-act="damage-photo" data-id="${esc(id)}">📷 ดูรูป</button>` : '';
  };

  const pending = (d.damaged || []).filter(x => x.status === 'รอตรวจ');
  const pendingHtml = pending.map(x => `
    <div class="list-item">
      <div class="top"><span><b>${esc(x.item_name)}</b> × ${fmtQty(x.qty)} แพ็ค</span><span class="num">${x.cost_loss !== null ? baht(x.cost_loss, 2) + ' ฿' : '<span class="muted small">ไม่มีต้นทุน</span>'}</span></div>
      <div class="meta">${esc(x.timestamp.slice(0, 16))} · ${esc(storeName(x.store_id))} · แจ้งโดย <b>${esc(x.user_name || '-')}</b> · ${esc(x.reason)}${x.note ? ' · ' + esc(x.note) : ''}</div>
      <div class="flags">
        <button class="btn small primary" data-act="approve-damage" data-id="${esc(x.damage_id)}">✓ ยืนยัน (ตัดสต็อก)</button>
        <button class="btn small danger" data-act="reject-damage" data-id="${esc(x.damage_id)}">✕ ไม่อนุมัติ</button>
        ${photoBtn(x)}
      </div>
    </div>`).join('');

  const list = (d.damaged || []).filter(x => x.status !== 'รอตรวจ').slice(0, 40).map(x => `
    <div class="list-item${x.status === 'บันทึกแล้ว' ? '' : ' voided'}">
      <div class="top"><span><b>${esc(x.item_name)}</b> × ${fmtQty(x.qty)}</span><span class="num">${x.cost_loss !== null ? baht(x.cost_loss, 2) + ' ฿' : '<span class="muted small">ไม่มีต้นทุน</span>'}</span></div>
      <div class="meta">${esc(x.timestamp.slice(0, 16))} · ${esc(storeName(x.store_id))} · ${esc(x.reason)}${x.note ? ' · ' + esc(x.note) : ''} · ${esc(x.user_name || '')}${x.approved_by && x.approved_by !== x.user_name ? ' · ตรวจโดย ' + esc(x.approved_by) : ''}</div>
      <div class="flags">${DAMAGE_BADGE[x.status] || ''}
        ${x.status === 'บันทึกแล้ว' ? `<button class="btn small danger" data-act="void-damage" data-id="${esc(x.damage_id)}">ยกเลิกรายการนี้ (คืนสต็อก)</button>` : ''}
        ${photoBtn(x)}</div>
    </div>`).join('') || '<div class="muted small">ยังไม่มีรายการ</div>';

  return `
    ${pending.length ? `
    <div class="section">
      <div class="section-head"><h2>⏳ คนส่งแจ้งมา รอคุณตรวจ (${pending.length})</h2></div>
      <div class="card list">${pendingHtml}</div>
      <p class="small muted">กด ✓ ยืนยัน แล้วระบบจะตัดสต็อกตอนนั้น · ✕ ไม่อนุมัติ จะไม่แตะสต็อก</p>
    </div>` : ''}
    <div class="section">
      <button class="btn primary block" data-act="damage-new">+ บันทึกสินค้าเสียหาย</button>
    </div>
    <div class="section">
      <div class="grid grid-2">
        <div class="card kpi"><div class="label">เสียหายเดือนนี้ (ยืนยันแล้ว)</div><div class="value num">${fmtQty(qty)} ชิ้น</div><div class="sub">${month.length} รายการ</div></div>
        <div class="card kpi"><div class="label">มูลค่าความเสียหาย (ต้นทุน)</div><div class="value num">${baht(loss, 2)} ฿</div><div class="sub">${noCost ? `${noCost} รายการไม่มีต้นทุนในชีต` : 'ทุกรายการมีต้นทุน'}</div></div>
      </div>
    </div>
    <div class="section">
      <div class="section-head"><h2>เสียหายมากที่สุด (เดือนนี้)</h2></div>
      <div class="card">${hbarList(top.map(t => ({ name: t.name, value: t.qty, loss: t.loss })), { valueText: r => `${fmtQty(r.value)} ชิ้น <span class="muted small">· ${baht(r.loss, 2)} ฿</span>` })}</div>
    </div>
    <div class="section">
      <div class="section-head"><h2>รายการล่าสุด</h2></div>
      <div class="card list">${list}</div>
    </div>`;
}

/** ⓘ which unpaid orders make up a courier's commission, line by line. */
async function showEarningDetail(courier) {
  openModal('ค่าส่ง · ' + courier, `<div id="earning-box" class="earning-box"><span class="loading-label"><span class="spinner"></span>กำลังโหลด...</span></div>`, null);
  document.querySelector('#modal-form [type=submit]').hidden = true;
  document.querySelector('#modal-form [data-act="modal-close"]').textContent = 'ปิด';
  const box = () => document.getElementById('earning-box');
  try {
    const res = await apiGet('getCourierEarningDetail', { client_id: state.clientId, courier });
    if (!res.ok) throw new Error(res.error);
    const pct = Math.round(res.rate * 100);
    const skip = { no_cost: 'ไม่นับ (ยังไม่มีต้นทุน)', outsourced: 'ไม่นับ (ซื้อจากร้านอื่น)' };
    if (!box()) return;
    box().innerHTML = `
      <p class="small muted">ค้างจ่าย <b>${baht(res.total, 2)} ฿</b> จาก ${res.count} ออเดอร์ (ตั้งแต่จ่ายครั้งล่าสุด) · ค่าส่ง ${pct}% ของกำไร</p>
      ${res.orders.map(o => `
        <div class="list-item">
          <div class="top"><span>${esc(o.timestamp.slice(0, 16))} · ${esc(o.customer_name || 'ลูกค้าหน้าร้าน')}</span><b class="num">${baht(o.commission, 2)} ฿</b></div>
          ${o.lines.map(l => `<div class="meta">${esc(l.item_name)} ×${esc(l.qty)}${l.outsourced ? ' (ซื้อร้านอื่น)' : ''} — ${l.skipped ? skip[l.skipped] || 'ไม่นับ'
            : `ขาย ${baht(l.line_total, 2)} − ทุน ${baht(l.cost, 2)} = ${baht(l.margin, 2)} × ${pct}% = ${baht(l.commission, 2)}`}</div>`).join('')}
        </div>`).join('') || '<div class="muted small">ไม่มีออเดอร์ค้างจ่าย</div>'}`;
  } catch (err) {
    if (box()) box().innerHTML = `<span class="muted">โหลดไม่สำเร็จ: ${esc(err.message || err)}</span>`;
  }
}

/** Photos are fetched one at a time (each is tens of KB) and kept for the visit. */
const photoCache = {};
async function showDamagePhoto(damageId) {
  openModal('รูปสินค้าเสียหาย', `<div class="photo-box" id="photo-box"><span class="loading-label"><span class="spinner"></span>กำลังโหลดรูป...</span></div>`, null);
  document.querySelector('#modal-form [type=submit]').hidden = true;
  document.querySelector('#modal-form [data-act="modal-close"]').textContent = 'ปิด';
  try {
    let uri = photoCache[damageId];
    if (!uri) {
      const res = await apiGet('getDamagePhoto', { client_id: state.clientId, damage_id: damageId });
      if (!res.ok) throw new Error(res.error);
      uri = photoCache[damageId] = res.photo;
    }
    const box = document.getElementById('photo-box');
    if (box) { box.innerHTML = ''; const img = new Image(); img.alt = 'รูปสินค้าเสียหาย'; img.src = uri; box.appendChild(img); }
  } catch (err) {
    const box = document.getElementById('photo-box');
    if (box) box.innerHTML = `<span class="muted">โหลดรูปไม่สำเร็จ: ${esc(err.message || err)}</span>`;
  }
}

/* ---------------- tab: store hours ---------------- */
function renderHours() {
  const d = state.data;
  const stores = d.stores.map(s => {
    const rows = [0, 1, 2, 3, 4, 5, 6].map(day => {
      const h = (d.hours || []).find(x => x.store_id === s.store_id && x.day === day) || { open_time: '', close_time: '', closed: false };
      return `
        <tr class="${h.closed ? 'is-closed' : ''}" data-day="${day}">
          <td class="day" title="${DAY_NAMES[day]}">${DAY_SHORT[day]}</td>
          <td><input type="time" class="input" name="open" value="${esc(h.open_time)}"></td>
          <td><input type="time" class="input" name="close" value="${esc(h.close_time)}"></td>
          <td class="closed-cell"><input type="checkbox" name="closed" ${h.closed ? 'checked' : ''} aria-label="ปิดทั้งวัน"></td>
        </tr>`;
    }).join('');
    return `
      <div class="section" data-hours-store="${esc(s.store_id)}">
        <div class="section-head"><h2>${esc(s.name)}</h2>${openStateLabel(s.store_id)}</div>
        <div class="card">
          <div class="table-wrap">
            <table class="hours-table">
              <thead><tr><th>วัน</th><th>เปิด</th><th>ปิด</th><th class="closed-cell">หยุด</th></tr></thead>
              <tbody>${rows}</tbody>
            </table>
          </div>
          <div class="btn-row" style="margin-top:10px">
            <button class="btn small" data-act="hours-copy" data-id="${esc(s.store_id)}">ใช้เวลาของวันอาทิตย์กับทุกวัน</button>
            <button class="btn primary" data-act="hours-save" data-id="${esc(s.store_id)}">บันทึกเวลา ${esc(s.name)}</button>
          </div>
        </div>
      </div>`;
  }).join('');

  const today = bangkokNow().ymd;
  const hol = (d.holidays || []).filter(h => h.date >= today).map(h => `
    <div class="list-item">
      <div class="top"><span><b>${esc(h.date)}</b> · ${esc(storeName(h.store_id))}</span>
      <button class="btn small danger" data-act="holiday-remove" data-date="${esc(h.date)}" data-id="${esc(h.store_id)}">ลบ</button></div>
      ${h.note ? `<div class="meta">${esc(h.note)}</div>` : ''}
    </div>`).join('') || '<div class="muted small">ยังไม่มีวันหยุดพิเศษ</div>';

  return `
    <p class="small muted">เวลาที่ตั้งไว้ใช้ 3 อย่าง: แสดงสถานะเปิด/ปิดในหน้านี้ · เตือนคนส่งและติดป้าย "บันทึกตอนร้านปิด" ถ้าบันทึกออเดอร์นอกเวลา ·
    LineJs จะโพสต์เฉพาะตอนร้าน <b>${esc(storeName(d.linejs_store_id))}</b> เปิด (ถ้าเปิดตัวเลือกนี้ไว้ในแท็บ LineJs) ·
    ถ้าเวลาปิดน้อยกว่าเวลาเปิด (เช่น 18:00–02:00) หมายถึงเปิดข้ามเที่ยงคืน</p>
    ${stores}
    <div class="section">
      <div class="section-head"><h2>วันหยุดพิเศษ</h2><button class="btn small primary" data-act="holiday-new">+ เพิ่มวันหยุด</button></div>
      <div class="card list">${hol}</div>
    </div>`;
}

/* ---------------- tab: LineJs ---------------- */
function renderLineJs() {
  const d = state.data;
  const lj = d.linejs || {};
  const st = lj.status;
  const online = lj.age_sec !== null && lj.age_sec !== undefined && lj.age_sec < 6 * 60;
  const conn = lj.heartbeat_ms
    ? (online ? `<span class="badge good">🟢 ออนไลน์</span>` : `<span class="badge critical">🔴 ออฟไลน์</span>`)
    : '<span class="badge neutral">ยังไม่เคยเชื่อมต่อ</span>';
  const ago = lj.age_sec === null || lj.age_sec === undefined ? '' : lj.age_sec < 90 ? `${lj.age_sec} วินาทีที่แล้ว` : `${Math.round(lj.age_sec / 60)} นาทีที่แล้ว`;

  let body = '';
  if (!st) {
    body = `<div class="card"><p>ยังไม่มีข้อมูลจาก LineJs</p><p class="small muted">เปิดโปรแกรม <b>LineJs_v2</b> บนคอมที่ร้าน (start-panel.bat) และใส่ค่าในไฟล์ relay.json ตามคู่มือ README_v2.md</p></div>`;
  } else {
    const cfg = st.config || {};
    const fmtTime = ms => (ms ? new Date(ms).toLocaleString('th-TH', { timeZone: 'Asia/Bangkok', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '-');
    const runs = (st.runs || []).map(r => {
      const badge = r.status === 'success' ? '<span class="badge good">✓ สำเร็จ</span>'
        : r.status === 'running' ? '<span class="badge info">⏳ กำลังโพสต์</span>'
        : r.status === 'skipped' ? '<span class="badge neutral">⏭ ข้าม</span>'
        : `<span class="badge critical">✕ ${esc(r.status)}</span>`;
      return `<div class="list-item"><div class="top"><span>${esc(fmtTime(r.startedAt))} · ${r.trigger === 'manual' ? 'สั่งเอง' : 'ตามตาราง'}</span>${badge}</div><div class="meta">${esc(r.summary || '')}</div></div>`;
    }).join('') || '<div class="muted small">ยังไม่มีประวัติ</div>';

    const pending = pendingAutoPost();
    const shownOn = pending ? pending.enabled : !!cfg.enabled;
    body = `
      <div class="grid grid-2">
        <div class="card kpi">
          <div class="label">โพสต์อัตโนมัติตามตาราง</div>
          <div class="switch-row">
            <span class="value">${shownOn ? 'เปิด' : 'ปิด'}</span>
            <button type="button" class="switch${shownOn ? ' on' : ''}${pending ? ' pending' : ''}" role="switch" aria-checked="${shownOn}" data-act="lj-toggle" ${pending ? 'disabled' : ''} aria-label="เปิดหรือปิดการโพสต์อัตโนมัติ"><span class="knob"></span></button>
          </div>
          <div class="sub">${pending ? '⏳ กำลังส่งไปที่คอม… (ไม่เกิน ~2 นาที)' : `ทุก ${esc(cfg.intervalMinutes)} นาที${cfg.onlyWhenOpen ? ' · เฉพาะตอนร้านเปิด' : ''}`}</div>
        </div>
        <div class="card kpi"><div class="label">รอบถัดไป</div><div class="value" style="font-size:18px">${esc(fmtTime(st.nextRunAt))}</div><div class="sub">${st.running ? '⏳ กำลังโพสต์อยู่' : (st.store_open === false && cfg.onlyWhenOpen ? '🌙 ร้านปิด — จะข้ามรอบ' : '')}</div></div>
      </div>
      <div class="section btn-row">
        <button class="btn primary" data-act="lj" data-id="run_now">📣 โพสต์เลยตอนนี้</button>
        <button class="btn" data-act="lj" data-id="stop">⏹ หยุดรอบที่กำลังโพสต์</button>
        <button class="btn" data-act="lj-config">⚙ ตั้งค่าตาราง</button>
        <button class="btn" data-act="lj-text">✏️ แก้ข้อความโพสต์</button>
      </div>
      <div class="section">
        <div class="section-head"><h2>เนื้อหาที่จะโพสต์</h2></div>
        <div class="card">
          <div class="small muted">รูป ${(st.content && st.content.images || []).length} รูป: ${esc((st.content && st.content.images || []).join(', '))}</div>
          <div class="pre" style="margin-top:8px">${esc(st.content && st.content.text || '(ไม่มีข้อความ)')}</div>
        </div>
      </div>
      <div class="section">
        <div class="section-head"><h2>ประวัติการโพสต์</h2></div>
        <div class="card list">${runs}</div>
      </div>`;
  }

  const cmds = (d.linejs_commands || []).map(c => {
    const cls = c.status === 'done' ? 'good' : c.status === 'error' || c.status === 'expired' ? 'critical' : 'info';
    return `<div class="list-item"><div class="top"><span>${esc(LINEJS_CMD_LABEL[c.cmd] || c.cmd)}</span><span class="badge ${cls}">${esc(CMD_STATUS_LABEL[c.status] || c.status)}</span></div>
      <div class="meta">${esc(c.created_at.slice(5, 16))} · ${esc(c.user_name || '')}${c.result ? ' · ' + esc(c.result) : ''}</div></div>`;
  }).join('') || '<div class="muted small">ยังไม่มีคำสั่ง</div>';

  return `
    <div class="card store-status">
      <div class="store-dot">📣</div>
      <div style="flex:1;min-width:0"><div class="name">LineJs (คอมที่ร้าน)</div><div class="small muted">${ago ? 'ติดต่อล่าสุด ' + esc(ago) : ''}</div></div>
      ${conn}
    </div>
    <p class="small muted">คำสั่งจากหน้านี้จะถูกส่งไปที่คอมภายใน ~2 นาที (คอมต้องเปิดโปรแกรม LineJs_v2 ไว้)</p>
    <div class="section">${body}</div>
    <div class="section">
      <div class="section-head"><h2>คำสั่งล่าสุด</h2></div>
      <div class="card list">${cmds}</div>
    </div>`;
}

/** The newest set_config the shop PC hasn't confirmed yet, or null. */
function pendingAutoPost() {
  const c = (state.data.linejs_commands || []).find(x => x.cmd === 'set_config');
  if (!c || (c.status !== 'pending' && c.status !== 'sent') || !c.payload) return null;
  return { enabled: !!c.payload.enabled };
}

/** Flip enabled only; everything else in the schedule stays exactly as it is
 *  (no startDate/startTime -> LineJs keeps its current anchor). */
async function toggleAutoPost() {
  const st = (state.data.linejs || {}).status || {};
  const cfg = st.config || {};
  const next = !cfg.enabled;
  if (!next && !confirm('ปิดการโพสต์อัตโนมัติ?\nรอบตามตารางจะหยุดจนกว่าจะเปิดใหม่ (ปุ่ม "โพสต์เลยตอนนี้" ยังใช้ได้)')) return;
  await ownerAction('lineJsCommand', {
    cmd: 'set_config',
    payload: {
      enabled: next,
      onlyWhenOpen: cfg.onlyWhenOpen !== false,
      intervalMinutes: Number(cfg.intervalMinutes) || 67,
      timeoutMinutes: Number(cfg.timeoutMinutes) || 15,
    },
  }, next ? 'สั่งเปิดแล้ว — คอมจะรับภายใน ~2 นาที' : 'สั่งปิดแล้ว — คอมจะรับภายใน ~2 นาที');
  scheduleConfirmRefresh();
}

/** Re-read the dashboard after the PC has had time to sync (it syncs every
 *  2 minutes), until the switch's pending state clears. Max 4 tries. */
let confirmTimer = null;
function scheduleConfirmRefresh(tries = 4) {
  clearTimeout(confirmTimer);
  if (tries <= 0) return;
  confirmTimer = setTimeout(async () => {
    await load({ fresh: true });
    if (state.data && pendingAutoPost()) scheduleConfirmRefresh(tries - 1);
  }, 70000);
}

/* ---------------- tab: system ---------------- */
/* ---------------- tab: devices (who may use the POS) ---------------- */
function renderDevices() {
  const list = state.data.devices || [];
  const label = { pending: ['wait', 'รออนุมัติ'], approved: ['ok', 'ใช้งานได้'], revoked: ['off', 'ถอนสิทธิ์แล้ว'] };
  const row = x => {
    const [cls, text] = label[x.state] || ['', x.state];
    const me = x.client_id === state.clientId;
    const btns = me ? '<span class="small muted">เครื่องนี้</span>'
      : x.owner ? '<span class="small muted">เจ้าของร้าน</span>'
      : x.state === 'approved' ? `<button class="btn small danger" data-act="device-revoke" data-id="${esc(x.client_id)}" data-name="${esc(x.name)}">ถอนสิทธิ์</button>`
      : `<button class="btn small primary" data-act="device-approve" data-id="${esc(x.client_id)}" data-name="${esc(x.name)}">✓ อนุมัติ</button>`
        + (x.state === 'pending' ? ` <button class="btn small" data-act="device-revoke" data-id="${esc(x.client_id)}" data-name="${esc(x.name)}">ไม่อนุมัติ</button>` : '');
    return `
      <div class="list-item device-item ${cls}">
        <div class="top"><b>${esc(x.name || '-')}</b><span class="pill ${cls}">${text}</span></div>
        <div class="meta">รหัสเครื่อง <b class="device-code">${esc(x.code)}</b> · ${esc(x.permission || 'Staff')}
          · ลงทะเบียน ${esc(String(x.created_at || '').slice(0, 16))}${x.last_seen ? ' · ใช้ล่าสุด ' + esc(String(x.last_seen).slice(0, 16)) : ''}</div>
        <div class="btn-row">${btns}</div>
      </div>`;
  };
  const pending = list.filter(x => x.state === 'pending');
  const rest = list.filter(x => x.state !== 'pending');
  return `
    <div class="section">
      <div class="section-head"><h2>รออนุมัติ</h2></div>
      <p class="small muted">เครื่องใหม่ที่เปิดแอปแล้วลงชื่อ จะใช้งานไม่ได้จนกว่าคุณจะกดอนุมัติ — เช็ค <b>รหัสเครื่อง</b> ให้ตรงกับที่ขึ้นบนมือถือเครื่องนั้นก่อนอนุมัติ</p>
      <div class="card list">${pending.map(row).join('') || '<div class="muted small">ไม่มีเครื่องรออนุมัติ 👍</div>'}</div>
    </div>
    <div class="section">
      <div class="section-head"><h2>เครื่องทั้งหมด</h2></div>
      <div class="card list">${rest.map(row).join('') || '<div class="muted small">-</div>'}</div>
      <p class="small muted">ถอนสิทธิ์แล้ว เครื่องนั้นจะใช้งานไม่ได้ทันที (เช่น พนักงานลาออก หรือมือถือหาย) กดอนุมัติใหม่ได้ภายหลัง · เปลี่ยน permission (Staff / Store / Owner) ยังแก้ในชีต Users เหมือนเดิม</p>
    </div>`;
}

function renderSystem() {
  const d = state.data;
  const m = d.maintenance || {};
  const errs = (d.errors || []).map(e => `
    <div class="list-item"><div class="top"><b>${esc(e.where)}</b><span class="small muted">${esc(e.timestamp.slice(0, 16))}</span></div><div class="meta">${esc(e.message)}</div></div>`).join('')
    || '<div class="muted small">ไม่มีข้อผิดพลาด 👍</div>';
  return `
    <div class="section">
      <div class="section-head"><h2>งานดูแลระบบอัตโนมัติ</h2></div>
      <div class="card table-wrap"><table>
        <tr><td>ดูแลระบบประจำคืน (ตี 3)</td><td class="r">${esc(m.last_nightly || 'ยังไม่เคยรัน')}</td></tr>
        <tr><td>สำรองข้อมูล (Google Drive › POS_MultiStore_Backups)</td><td class="r">${esc(m.last_backup || 'ยังไม่เคยรัน')}</td></tr>
        <tr><td>ย้ายข้อมูลเก่าไปไฟล์ Archive (วันที่ 1 ทุกเดือน)</td><td class="r">${esc(m.last_archive || 'ยังไม่เคยรัน')}</td></tr>
        <tr><td>ข้อมูลหน้านี้</td><td class="r">${d.from_cache ? 'จาก cache' : 'อ่านจากชีตล่าสุด'} · ${esc(d.generated_at || '')}</td></tr>
      </table></div>
    </div>
    <div class="section">
      <div class="section-head"><h2>ข้อผิดพลาดล่าสุด</h2></div>
      <div class="card list">${errs}</div>
      <p class="small muted">ถ้ามีข้อผิดพลาด ระบบจะส่งอีเมลแจ้งเจ้าของ (ไม่เกินชั่วโมงละ 1 ฉบับ) และบันทึกไว้ในแท็บ ErrorLog ของชีต</p>
    </div>
    <div class="section btn-row">
      <button class="btn" data-act="force-refresh">อ่านข้อมูลใหม่จากชีต (ไม่ใช้ cache)</button>
    </div>
    <p class="small muted">Client ID ของเครื่องนี้: <code>${esc(state.clientId)}</code></p>`;
}

/* ---------------- modal forms ---------------- */
function openModal(title, html, onSubmit) {
  document.getElementById('modal-title').textContent = title;
  const form = document.getElementById('modal-form');
  form.innerHTML = html + `
    <div class="btn-row" style="margin-top:6px">
      <button type="submit" class="btn primary" style="flex:1">บันทึก</button>
      <button type="button" class="btn" data-act="modal-close">ยกเลิก</button>
    </div>`;
  state.modalSubmit = onSubmit;
  document.getElementById('modal').hidden = false;
  const first = form.querySelector('input:not([type=hidden]), select, textarea');
  if (first) setTimeout(() => first.focus(), 50);
}

function closeModal() {
  document.getElementById('modal').hidden = true;
  state.modalSubmit = null;
}

function itemOptions(storeId, selected, { includeNone = false, exclude } = {}) {
  const items = (state.data.inventory || []).filter(i => i.store_id === storeId && i.item_id !== exclude).sort((a, b) => a.sort_order - b.sort_order);
  return (includeNone ? '<option value="">— ไม่ใช้ (นับสต็อกของตัวเอง) —</option>' : '') +
    items.map(i => `<option value="${esc(i.item_id)}"${i.item_id === selected ? ' selected' : ''}>${esc(i.item_name)}${i.active ? '' : ' (ปิดขาย)'}</option>`).join('');
}

function formReceive(itemId) {
  const it = itemById(itemId);
  const packs = (state.data.inventory || []).filter(x => x.stock_item_id === itemId);
  const curCost = it.cost_price !== null && it.cost_price !== undefined ? `${baht(it.cost_price, 2)} ฿/แพ็ค` : 'ยังไม่ได้ตั้ง';
  openModal('รับของเข้า · ' + it.item_name, `
    <p class="small muted">คงเหลือตอนนี้: <b>${it.stock_qty === null ? 'ยังไม่นับ (จะเริ่มนับจากจำนวนนี้)' : fmtQty(it.stock_qty) + ' แพ็ค'}</b> · ต้นทุนในระบบ: <b>${curCost}</b></p>
    <div class="field-row">
      <label class="field"><span>จำนวนที่รับเข้า (แพ็ค)</span><input class="input" name="qty" type="number" inputmode="decimal" min="0.01" step="any" required data-recalc></label>
      <label class="field"><span>ราคาที่จ่ายทั้งหมด (บาท)</span><input class="input" name="total_price" type="number" inputmode="decimal" min="0" step="any" placeholder="ไม่บังคับ" data-recalc></label>
    </div>
    <div class="unit-cost" id="unit-cost-preview">ใส่จำนวนและราคา เพื่อดูต้นทุนต่อแพ็ค</div>
    <label class="check"><input type="checkbox" name="set_cost" data-recalc> ใช้เป็นต้นทุนใหม่ของสินค้านี้</label>
    <p class="small muted" id="set-cost-note" hidden>ต้นทุนใช้คำนวณกำไร มูลค่าของเสียหาย และ<b>ค่าคอมมิชชั่นคนส่ง</b>${packs.length ? ` · จะปรับ ${packs.map(p => `${esc(p.item_name)} (×${fmtQty(p.stock_per_unit)})`).join(', ')} ให้ด้วย` : ''}</p>
    <label class="field"><span>หมายเหตุ (เช่น ซื้อจากร้านไหน)</span><input class="input" name="note" type="text"></label>`,
  f => {
    if (f.set_cost && f.total_price === '') { toast('ใส่ราคาก่อน ถึงจะใช้เป็นต้นทุนใหม่ได้'); return Promise.reject(new Error('no price')); }
    return ownerAction('receiveStock', {
      item_id: itemId, qty: Number(f.qty), note: f.note,
      total_price: f.total_price === '' ? '' : Number(f.total_price), set_cost: !!f.set_cost,
    }, f.set_cost ? 'รับของเข้าและอัปเดตต้นทุนแล้ว' : 'รับของเข้าแล้ว');
  });
  recalcUnitCost();
}

/** Live "ราคา / จำนวน" preview inside the receive form. */
function recalcUnitCost() {
  const form = document.getElementById('modal-form');
  const out = document.getElementById('unit-cost-preview');
  if (!out) return;
  const qty = Number(form.elements.qty && form.elements.qty.value);
  const priceRaw = form.elements.total_price ? form.elements.total_price.value : '';
  const price = Number(priceRaw);
  const setCost = form.elements.set_cost && form.elements.set_cost.checked;
  document.getElementById('set-cost-note').hidden = !setCost;
  if (qty > 0 && priceRaw !== '' && price >= 0) {
    out.innerHTML = `ต้นทุนต่อแพ็ค <b class="num">${baht(price / qty, 2)} ฿</b> <span class="muted">(${baht(price, 2)} ÷ ${fmtQty(qty)})</span>`;
    out.classList.add('ready');
  } else {
    out.textContent = 'ใส่จำนวนและราคา เพื่อดูต้นทุนต่อแพ็ค';
    out.classList.remove('ready');
  }
}

function formCount(itemId) {
  const it = itemById(itemId);
  openModal('นับ / ตั้งยอดสต็อก · ' + it.item_name, `
    <p class="small muted">ใส่จำนวนที่นับได้จริงบนชั้น ระบบจะบันทึกส่วนต่างไว้ในความเคลื่อนไหว</p>
    <label class="field"><span>จำนวนจริง (แพ็ค)</span><input class="input" name="qty" type="number" inputmode="decimal" min="0" step="any" value="${it.stock_qty === null ? '' : esc(it.stock_qty)}"></label>
    <label class="field"><span>หมายเหตุ</span><input class="input" name="note" type="text" placeholder="เช่น นับสิ้นเดือน"></label>
    <label class="check"><input type="checkbox" name="untrack"> หยุดนับสต็อกสินค้านี้ (ไม่ตัดสต็อกอีก)</label>`,
  f => {
    if (!f.untrack && f.qty === '') { toast('กรุณาใส่จำนวน'); return Promise.reject(new Error('missing qty')); }
    return ownerAction('setStock', { item_id: itemId, qty: f.untrack ? '' : Number(f.qty), note: f.note }, 'ตั้งยอดสต็อกแล้ว');
  });
}

function formItemSettings(itemId) {
  const it = itemById(itemId);
  const packs = (state.data.inventory || []).filter(x => x.stock_item_id === itemId);
  const packFields = packs.map(p => `
    <label class="field"><span>${esc(p.item_name)} — ตัดกี่แพ็คต่อ 1 ชุด</span>
    <input class="input" name="per_${esc(p.item_id)}" type="number" min="1" step="1" value="${esc(p.stock_per_unit)}"></label>`).join('');
  openModal('ตั้งค่าสต็อก · ' + it.item_name, `
    <label class="field"><span>เตือนเมื่อเหลือไม่เกิน (แพ็ค)</span>
      <input class="input" name="alert" type="number" min="0" step="any" value="${it.low_stock_alert === null ? '' : esc(it.low_stock_alert)}" placeholder="ค่าเริ่มต้น ${esc(state.data.low_stock_default)}"></label>
    ${packFields}
    <label class="field"><span>สินค้าแพ็ครวม: ให้สินค้าไหนตัดสต็อกจากตัวนี้</span>
      <select class="input" name="link_from"><option value="">— ไม่เพิ่ม —</option>${itemOptions(it.store_id, '', { exclude: itemId })}</select></label>
    <label class="field"><span>ตัดกี่แพ็คต่อ 1 ชุด (สำหรับสินค้าที่เพิ่ม)</span><input class="input" name="link_per" type="number" min="1" step="1" value="3"></label>
    <p class="small muted">ตัวอย่าง: "Ammarit 600ml x3" ขาย 1 ชุด = ตัดสต็อก "Ammarit 600ml" 3 แพ็ค</p>`,
  async f => {
    await ownerAction('saveItemSettings', { item_id: itemId, low_stock_alert: f.alert === '' ? '' : Number(f.alert) }, 'บันทึกการตั้งค่าแล้ว');
    for (const p of packs) {
      const v = Number(f['per_' + p.item_id]);
      if (v > 0 && v !== p.stock_per_unit) await ownerAction('saveItemSettings', { item_id: p.item_id, stock_per_unit: v }, 'บันทึกการตั้งค่าแล้ว');
    }
    if (f.link_from) await ownerAction('saveItemSettings', { item_id: f.link_from, stock_item_id: itemId, stock_per_unit: Number(f.link_per) || 1 }, 'เชื่อมสินค้าแล้ว');
  });
}

function formDamage() {
  const d = state.data;
  const sid = state.store !== 'all' ? state.store : d.stores[0].store_id;
  openModal('บันทึกสินค้าเสียหาย', `
    <label class="field"><span>ร้าน</span><select class="input" name="store" data-act-change="damage-store">${d.stores.map(s => `<option value="${esc(s.store_id)}"${s.store_id === sid ? ' selected' : ''}>${esc(s.name)}</option>`).join('')}</select></label>
    <label class="field"><span>สินค้า</span><select class="input" name="item" id="damage-item">${itemOptions(sid, '')}</select></label>
    <label class="field"><span>จำนวน (ชิ้นตามหน่วยที่ขาย)</span><input class="input" name="qty" type="number" inputmode="decimal" min="0.01" step="any" required></label>
    <div class="field"><span>สาเหตุ (เลือกได้หลายอย่าง)</span>
      ${DAMAGE_REASONS.map((r, i) => `<label class="check"><input type="checkbox" name="reason_${i}" value="${esc(r)}"> ${esc(r)}</label>`).join('')}
    </div>
    <label class="field"><span>หมายเหตุ</span><input class="input" name="note" type="text"></label>
    <p class="small muted">ระบบจะตัดสต็อกออกให้ และคิดมูลค่าความเสียหายจากต้นทุน (cost_price) ในชีต</p>`,
  f => {
    const reasons = DAMAGE_REASONS.filter((r, i) => f['reason_' + i]);
    if (!reasons.length) { toast('เลือกสาเหตุอย่างน้อย 1 อย่าง'); return Promise.reject(new Error('no reason')); }
    return ownerAction('recordDamage', { item_id: f.item, qty: Number(f.qty), reasons, note: f.note }, 'บันทึกของเสียหายแล้ว');
  });
}

function formHoliday() {
  const d = state.data;
  openModal('เพิ่มวันหยุดพิเศษ', `
    <label class="field"><span>วันที่</span><input class="input" name="date" type="date" required value="${esc(bangkokNow().ymd)}"></label>
    <label class="field"><span>ร้าน</span><select class="input" name="store"><option value="*">ทุกร้าน</option>${d.stores.map(s => `<option value="${esc(s.store_id)}">${esc(s.name)}</option>`).join('')}</select></label>
    <label class="field"><span>หมายเหตุ</span><input class="input" name="note" type="text" placeholder="เช่น สงกรานต์"></label>`,
  f => ownerAction('addHoliday', { date: f.date, store_id: f.store, note: f.note }, 'เพิ่มวันหยุดแล้ว'));
}

function anchorParts(ms) {
  if (!ms) return { date: bangkokNow().ymd, time: '09:00' };
  const parts = {};
  new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
    .formatToParts(new Date(ms)).forEach(p => (parts[p.type] = p.value));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour === '24' ? '00' : parts.hour}:${parts.minute}` };
}

function formLineJsConfig() {
  const st = (state.data.linejs || {}).status || {};
  const cfg = st.config || { enabled: false, intervalMinutes: 67, timeoutMinutes: 15, onlyWhenOpen: true };
  const a = anchorParts(cfg.anchor);
  openModal('ตั้งค่าตารางโพสต์ LineJs', `
    <label class="check"><input type="checkbox" name="enabled" ${cfg.enabled ? 'checked' : ''}> เปิดตารางโพสต์อัตโนมัติ</label>
    <label class="check"><input type="checkbox" name="onlyWhenOpen" ${cfg.onlyWhenOpen !== false ? 'checked' : ''}> โพสต์เฉพาะตอนร้าน ${esc(storeName(state.data.linejs_store_id))} เปิด</label>
    <div class="field-row">
      <label class="field"><span>เริ่มวันที่</span><input class="input" name="startDate" type="date" value="${esc(a.date)}"></label>
      <label class="field"><span>เวลา</span><input class="input" name="startTime" type="time" value="${esc(a.time)}"></label>
    </div>
    <div class="field-row">
      <label class="field"><span>โพสต์ทุกกี่นาที</span><input class="input" name="interval" type="number" min="1" step="1" value="${esc(cfg.intervalMinutes)}"></label>
      <label class="field"><span>หยุดรอบที่ค้างเกิน (นาที)</span><input class="input" name="timeout" type="number" min="1" step="1" value="${esc(cfg.timeoutMinutes)}"></label>
    </div>
    <p class="small muted">67 นาที = รอบเลื่อนไป 7 นาทีทุกชั่วโมง (13:00 → 14:07 → 15:14 …) เหมือนเดิม</p>`,
  f => ownerAction('lineJsCommand', {
    cmd: 'set_config',
    payload: { enabled: !!f.enabled, onlyWhenOpen: !!f.onlyWhenOpen, startDate: f.startDate, startTime: f.startTime, intervalMinutes: Number(f.interval), timeoutMinutes: Number(f.timeout) },
  }, 'ส่งคำสั่งแล้ว — คอมจะรับภายใน ~2 นาที'));
}

function formLineJsText() {
  const st = (state.data.linejs || {}).status || {};
  openModal('แก้ข้อความโพสต์', `
    <label class="field"><span>ข้อความที่จะโพสต์ต่อจากรูป</span><textarea class="input" name="text" rows="8">${esc(st.content && st.content.text || '')}</textarea></label>`,
  f => ownerAction('lineJsCommand', { cmd: 'set_text', payload: { text: f.text } }, 'ส่งคำสั่งแล้ว — คอมจะรับภายใน ~2 นาที'));
}

function readHoursForm(storeId) {
  const sec = document.querySelector(`[data-hours-store="${CSS.escape(storeId)}"]`);
  return Array.from(sec.querySelectorAll('tbody tr')).map(tr => ({
    day: Number(tr.dataset.day),
    open_time: tr.querySelector('[name=open]').value,
    close_time: tr.querySelector('[name=close]').value,
    closed: tr.querySelector('[name=closed]').checked,
  }));
}

/* ---------------- events ---------------- */
function bindEvents() {
  document.getElementById('btn-menu').addEventListener('click', openDrawer);
  document.getElementById('btn-drawer-close').addEventListener('click', closeDrawer);
  document.getElementById('drawer-overlay').addEventListener('click', closeDrawer);
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeDrawer(); });
  document.getElementById('drawer-nav').addEventListener('click', e => {
    const tab = e.target.closest('[data-tab]');
    if (!tab) return;
    closeDrawer();
    state.tab = tab.dataset.tab;
    window.scrollTo(0, 0);
    render();
  });

  document.getElementById('btn-refresh').addEventListener('click', () => load({ fresh: true }));

  // 🔔 everything that needs attention
  const bellBtn = document.getElementById('btn-bell'), bellPanel = document.getElementById('bell-panel');
  const setBell = open => { bellPanel.hidden = !open; bellBtn.setAttribute('aria-expanded', String(open)); };
  bellBtn.addEventListener('click', e => { e.stopPropagation(); setBell(bellPanel.hidden); });
  bellPanel.addEventListener('click', e => {
    const go = e.target.closest('[data-act="goto"]');
    if (!go) return;
    setBell(false);
    state.tab = go.dataset.id; window.scrollTo(0, 0); render();
  });
  document.addEventListener('click', e => { if (!bellPanel.hidden && !e.target.closest('.bell-wrap')) setBell(false); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') setBell(false); });

  // top-items search: filters rows in place so the box keeps focus
  document.getElementById('main').addEventListener('input', e => {
    if (e.target.id !== 'item-search') return;
    state.itemQuery = e.target.value;
    const q = state.itemQuery.trim().toLowerCase();
    let shown = 0;
    document.querySelectorAll('.items-table tbody tr').forEach(tr => {
      const hit = !q || tr.dataset.name.includes(q);
      tr.hidden = !hit; if (hit) shown++;
    });
    const none = document.querySelector('.no-match');
    if (none) none.hidden = shown > 0;
  });

  document.getElementById('main').addEventListener('click', async e => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    const act = el.dataset.act, id = el.dataset.id;
    if (act === 'store') { state.store = id; render(); }
    else if (act === 'period') { state.period = id; render(); }
    else if (act === 'donut') { state.donut = id; render(); }
    else if (act === 'goto') { state.tab = id; window.scrollTo(0, 0); render(); }
    else if (act === 'stock-store') { state.stockStore = id; render(); }
    else if (act === 'receive') formReceive(id);
    else if (act === 'count') formCount(id);
    else if (act === 'item-settings') formItemSettings(id);
    else if (act === 'damage-new') formDamage();
    else if (act === 'approve-damage') {
      ownerAction('approveDamage', { damage_id: id }, 'ยืนยันแล้ว — ตัดสต็อกเรียบร้อย').catch(() => {});
    }
    else if (act === 'reject-damage') {
      if (confirm('ไม่อนุมัติรายการนี้? สต็อกจะไม่ถูกตัด')) ownerAction('rejectDamage', { damage_id: id }, 'ไม่อนุมัติรายการแล้ว').catch(() => {});
    }
    else if (act === 'damage-photo') showDamagePhoto(id);
    else if (act === 'device-approve') {
      if (confirm(`อนุมัติเครื่องของ "${el.dataset.name}" ให้ใช้งานได้?`)) {
        ownerAction('setDeviceStatus', { target_client_id: id, status: 'approved' }, 'อนุมัติแล้ว').catch(() => {});
      }
    }
    else if (act === 'device-revoke') {
      if (confirm(`ถอนสิทธิ์เครื่องของ "${el.dataset.name}"? เครื่องนั้นจะใช้งานไม่ได้ทันที`)) {
        ownerAction('setDeviceStatus', { target_client_id: id, status: 'revoked' }, 'ถอนสิทธิ์แล้ว').catch(() => {});
      }
    }
    else if (act === 'earning-info') showEarningDetail(id);
    else if (act === 'void-damage') {
      if (confirm('ยกเลิกรายการเสียหายนี้? ระบบจะคืนสต็อกที่ตัดไปให้')) ownerAction('voidDamage', { damage_id: id }, 'ยกเลิกรายการแล้ว').catch(() => {});
    }
    else if (act === 'hours-copy') {
      const sec = document.querySelector(`[data-hours-store="${CSS.escape(id)}"]`);
      const rows = sec.querySelectorAll('tbody tr');
      const src = rows[0];
      rows.forEach(tr => {
        tr.querySelector('[name=open]').value = src.querySelector('[name=open]').value;
        tr.querySelector('[name=close]').value = src.querySelector('[name=close]').value;
        tr.querySelector('[name=closed]').checked = src.querySelector('[name=closed]').checked;
        tr.classList.toggle('is-closed', tr.querySelector('[name=closed]').checked);
      });
    }
    else if (act === 'hours-save') {
      const rows = readHoursForm(id);
      const bad = rows.find(r => !r.closed && (!r.open_time || !r.close_time));
      if (bad) { toast(`วัน${DAY_NAMES[bad.day]}: ใส่เวลาเปิด-ปิดให้ครบ หรือติ๊ก "หยุด"`); return; }
      el.disabled = true;
      ownerAction('saveStoreHours', { store_id: id, rows }, 'บันทึกเวลาเปิด-ปิดแล้ว').catch(() => {}).finally(() => (el.disabled = false));
    }
    else if (act === 'holiday-new') formHoliday();
    else if (act === 'holiday-remove') {
      if (confirm('ลบวันหยุดนี้?')) ownerAction('removeHoliday', { date: el.dataset.date, store_id: id }, 'ลบวันหยุดแล้ว').catch(() => {});
    }
    else if (act === 'lj') {
      const label = LINEJS_CMD_LABEL[id];
      if (confirm(`ส่งคำสั่ง "${label}" ไปที่คอมที่ร้าน?`)) ownerAction('lineJsCommand', { cmd: id, payload: {} }, 'ส่งคำสั่งแล้ว — คอมจะรับภายใน ~2 นาที').catch(() => {});
    }
    else if (act === 'lj-config') formLineJsConfig();
    else if (act === 'lj-toggle') toggleAutoPost().catch(() => {});
    else if (act === 'lj-text') formLineJsText();
    else if (act === 'force-refresh') load({ fresh: true });
    else if (act === 'reset-courier') {
      if (!confirm(`ยืนยันว่าจ่ายค่าส่งให้ "${id}" แล้ว?\nยอดค้างจ่ายจะกลับเป็น 0 (ออเดอร์เก่ายังอยู่ครบ)`)) return;
      try {
        const res = await apiPost('resetCourierEarnings', { courier: id });
        if (!res.ok) throw new Error(res.error);
        toast(`รีเซ็ตยอดของ ${id} แล้ว`);
        load({ fresh: true });
      } catch (err) { toast('ไม่สำเร็จ: ' + (err.message || err)); }
    }
  });

  document.getElementById('main').addEventListener('change', e => {
    if (e.target.name === 'closed') e.target.closest('tr').classList.toggle('is-closed', e.target.checked);
  });

  // modal
  document.getElementById('modal').addEventListener('click', e => {
    if (e.target.id === 'modal' || e.target.closest('[data-act="modal-close"]')) closeModal();
  });
  document.getElementById('modal-form').addEventListener('input', e => {
    if (e.target.hasAttribute('data-recalc')) recalcUnitCost();
  });
  document.getElementById('modal-form').addEventListener('change', e => {
    if (e.target.hasAttribute('data-recalc')) recalcUnitCost();
    if (e.target.dataset.actChange === 'damage-store') {
      document.getElementById('damage-item').innerHTML = itemOptions(e.target.value, '');
    }
  });
  document.getElementById('modal-form').addEventListener('submit', async e => {
    e.preventDefault();
    if (!state.modalSubmit) return;
    const form = e.target;
    const f = {};
    Array.from(form.elements).forEach(el => {
      if (!el.name) return;
      f[el.name] = el.type === 'checkbox' ? el.checked : el.value;
    });
    const btn = form.querySelector('[type=submit]');
    btn.disabled = true;
    btn.textContent = 'กำลังบันทึก...';
    try {
      await state.modalSubmit(f);
      closeModal();
    } catch (err) {
      btn.disabled = false;
      btn.textContent = 'บันทึก';
    }
  });

  // chart tooltip: hover on desktop, tap on phones
  const tip = document.getElementById('chart-tip');
  const showTip = (col, x, y) => {
    document.querySelectorAll('.hot').forEach(c => c.classList.remove('hot'));
    col.classList.add('hot');
    tip.textContent = col.dataset.tip;
    tip.hidden = false;
    const w = tip.offsetWidth, h = tip.offsetHeight;
    tip.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, x - w / 2)) + 'px';
    tip.style.top = Math.max(8, y - h - 12) + 'px';
  };
  const hideTip = () => {
    tip.hidden = true;
    document.querySelectorAll('.hot').forEach(c => c.classList.remove('hot'));
  };
  document.getElementById('main').addEventListener('pointermove', e => {
    const col = e.target.closest('.chart-col, .donut-seg');
    if (col && e.pointerType === 'mouse') showTip(col, e.clientX, e.clientY);
    else if (!col && e.pointerType === 'mouse') hideTip();
  });
  document.getElementById('main').addEventListener('pointerdown', e => {
    const col = e.target.closest('.chart-col, .donut-seg');
    if (col) showTip(col, e.clientX, e.clientY); else hideTip();
  });
  document.getElementById('main').addEventListener('pointerleave', hideTip);
  window.addEventListener('scroll', hideTip, { passive: true });

  // refresh on our own only while the page is actually being looked at
  setInterval(() => {
    if (document.visibilityState === 'visible' && Date.now() - state.loadedAt > AUTO_REFRESH_MS) load();
  }, 30000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - state.loadedAt > 60000) load();
  });
}

function init() {
  state.clientId = getClientId();
  bindEvents();
  try {
    const cached = JSON.parse(localStorage.getItem(LOCAL_KEY) || 'null');
    if (cached && !pinEntry()) { state.data = cached; render(); } // show the last copy instantly, then refresh
  } catch (e) { /* ignore */ }
  load();
}

document.addEventListener('DOMContentLoaded', init);

/* ---------------- auto-update (same as app.js) ----------------
 * dashboard.html is inside the service worker's scope, so its files come from
 * the cache. When a newer sw.js installs it takes control and fires
 * controllerchange; reloading once then shows the new dashboard straight away
 * instead of on the visit after next. */
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').then(reg => reg.update()).catch(err => console.warn('SW register failed', err));
  });
  let swRefreshedOnce = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (swRefreshedOnce) return;
    swRefreshedOnce = true;
    window.location.reload();
  });
}
