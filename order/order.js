/** ===================================================================
 *  Customer order page (LIFF) — opened from the shop's LINE OA rich menu.
 *  Backend: the same Apps Script as the POS (config.js), actions lineMenu /
 *  lineMe / linePlaceOrder / lineAttachSlip / lineCancelOrder (Code.gs,
 *  "LINE ORDERS"). The order waits as รอส่ง until the shop confirms the
 *  delivery in the POS "LINE orders" page.
 *
 *  Calls: 1 to show the menu (cached in localStorage, so a repeat visit shows
 *  it at once), 1 for the customer's saved details + history, 1 per order.
 *  Every POS phone shares one Apps Script queue (CLAUDE.md) — keep it so.
 * =================================================================== */
const GAS_URL = window.POS_CONFIG.GAS_URL;
const ENV = window.POS_CONFIG.ENV;
const qs = new URLSearchParams(location.search);
// LIFF passes the extra part of liff.line.me/<id>?view=history in liff.state
const liffState = new URLSearchParams((qs.get('liff.state') || '').replace(/^[^?]*\?/, ''));
const STORE_ID = qs.get('store') || liffState.get('store') || 'shop_a';
const START_VIEW = qs.get('view') || liffState.get('view') || 'menu';
const DEV = ENV === 'staging' && (qs.has('dev') || liffState.has('dev')); // staging: test without LINE
const KEY = (k) => `line_${k}_${ENV}_${STORE_ID}`;

const S = {
  store: null, items: [], byId: {}, cat: '',
  cart: loadJson(KEY('cart'), {}),          // item_id -> qty (kept if the page is closed)
  pay: 'transfer', slip: null,              // { base64, mime, dataUrl }
  token: '', lineName: '', profile: null, orders: null,
  slipFor: '',                               // line_order_id when attaching from history
  lastOrder: null,
  slipCache: {},                             // line_order_id -> data URI (own slips)
  viewing: '',                               // line_order_id open in the slip viewer
};

/* ---------------- helpers ---------------- */
function loadJson(k, d) { try { return JSON.parse(localStorage.getItem(k)) || d; } catch (e) { return d; } }
function saveJson(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* full/private */ } }
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ic = (n) => `<svg class="ic" aria-hidden="true"><use href="#i-${n}"/></svg>`;
const baht = (n) => Number(n || 0).toLocaleString('th-TH', { maximumFractionDigits: 2 });

let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 3200);
}
function busy(on, text) { $('busy').hidden = !on; if (text) $('busy-text').textContent = text; }

async function api(method, action, payload) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 30000);
    try {
      let res;
      if (method === 'GET') {
        const u = new URL(GAS_URL);
        u.searchParams.set('action', action);
        Object.entries(payload || {}).forEach(([k, v]) => u.searchParams.set(k, v));
        res = await fetch(u, { signal: ctrl.signal });
      } else {
        // text/plain: no CORS preflight against Apps Script
        res = await fetch(GAS_URL, { method: 'POST', signal: ctrl.signal, headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify(Object.assign({ action }, payload)) });
      }
      if (!res.ok) throw new Error('เซิร์ฟเวอร์ขัดข้อง (' + res.status + ')');
      const txt = await res.text();
      try { return JSON.parse(txt); } catch (e) { throw new Error('เซิร์ฟเวอร์ตอบกลับผิดปกติ ลองใหม่อีกครั้ง'); }
    } catch (err) {
      lastErr = err.name === 'AbortError' ? new Error('เซิร์ฟเวอร์ตอบช้า ลองใหม่อีกครั้ง') : err;
      if (attempt === 0) await new Promise(r => setTimeout(r, 1200));
    } finally { clearTimeout(timer); }
  }
  throw lastErr;
}
const withToken = (o) => Object.assign({ store_id: STORE_ID, id_token: S.token }, o);

/* -------- pricing: same rule as calcLineTotals_ in Code.gs (server total wins) -------- */
function calcBundleTotal(qty, single, bundle) {
  if (!bundle) return qty * single;
  return Math.floor(qty / 3) * bundle + (qty % 3) * single;
}
function cartLines() {
  const lines = Object.keys(S.cart).filter(id => S.byId[id] && S.cart[id] > 0)
    .map(id => ({ item: S.byId[id], qty: S.cart[id] }));
  const groups = {};
  lines.forEach((l, i) => {
    const g = l.item.bundle_group ? l.item.bundle_group : '__' + l.item.item_id;
    const bp = l.item.bundle_group ? Number(l.item.bundle_price || 0) : 0;
    (groups[g] = groups[g] || { qty: 0, idx: [], single: Number(l.item.price), bp }).qty += l.qty;
    groups[g].idx.push(i);
  });
  Object.values(groups).forEach(g => {
    const total = calcBundleTotal(g.qty, g.single, g.bp);
    let used = 0;
    g.idx.forEach((i, k) => {
      const lt = k === g.idx.length - 1 ? +(total - used).toFixed(2) : +((total * lines[i].qty) / g.qty).toFixed(2);
      used += lt;
      lines[i].total = lt;
    });
  });
  return lines;
}
const cartTotal = () => +cartLines().reduce((s, l) => s + l.total, 0).toFixed(2);
const cartCount = () => cartLines().reduce((s, l) => s + l.qty, 0);

/* ---------------- PromptPay QR (EMVCo, same as the bank apps read) ---------------- */
function crc16(s) {
  let crc = 0xFFFF;
  for (let i = 0; i < s.length; i++) {
    crc ^= s.charCodeAt(i) << 8;
    for (let b = 0; b < 8; b++) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xFFFF : (crc << 1) & 0xFFFF;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}
function promptPayPayload(id, amount) {
  const f = (tag, v) => tag + String(v.length).padStart(2, '0') + v;
  let t = String(id || '').replace(/\D/g, '');
  if (t.length === 9) t = '0' + t; // a phone number typed into the sheet lost its leading 0
  let acc;
  if (t.length === 13) acc = f('02', t);            // national ID / tax ID
  else if (t.length === 15) acc = f('03', t);       // e-wallet
  else acc = f('01', ('0000000000000' + '66' + t.replace(/^0/, '')).slice(-13)); // phone
  let p = f('00', '01') + f('01', amount ? '12' : '11') + f('29', f('00', 'A000000677010111') + acc)
    + f('58', 'TH') + f('53', '764') + (amount ? f('54', Number(amount).toFixed(2)) : '') + '6304';
  return p + crc16(p);
}
function qrHtml(amount) {
  const id = S.store && S.store.promptpay_id;
  if (!id) return `<div class="qr-note">ร้านยังไม่ได้ตั้งเลขพร้อมเพย์ — กรุณาโอนตามที่ร้านแจ้งในแชท</div>`;
  const qr = qrcode(0, 'M');
  qr.addData(promptPayPayload(id, amount));
  qr.make();
  return `<div class="qr-head">PromptPay</div>
    <div><img class="qr-img" alt="QR พร้อมเพย์ ฿${baht(amount)}" src="${qr.createDataURL(8, 4)}"></div>
    <div class="qr-amount">฿${baht(amount)}</div>
    <div class="qr-note">สแกนด้วยแอปธนาคาร หรือกดค้างที่รูปเพื่อบันทึก</div>`;
}

/* ---------------- slip: shrink until it fits one sheet cell ---------------- */
function readImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('เปิดรูปนี้ไม่ได้')); };
    img.src = url;
  });
}
async function compressSlip(file) {
  const img = await readImage(file);
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  for (const maxDim of [1100, 900, 760, 640, 520]) {
    const k = Math.min(1, maxDim / Math.max(img.width, img.height));
    canvas.width = Math.round(img.width * k);
    canvas.height = Math.round(img.height * k);
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    for (const q of [0.72, 0.58, 0.45]) {
      const dataUrl = canvas.toDataURL('image/jpeg', q);
      const base64 = dataUrl.split(',')[1];
      if (base64.length <= 47000) return { base64, mime: 'image/jpeg', dataUrl };
    }
  }
  throw new Error('รูปสลิปใหญ่เกินไป ลองแคปหน้าจอสลิปแล้วเลือกใหม่');
}

/* ---------------- views ---------------- */
function show(view) {
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + view));
  const tab = view === 'history' ? 'history' : 'menu';
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.view === tab));
  $('cart-bar').hidden = !(view === 'menu' && cartCount() > 0);
  if (view === 'history') renderHistory();
  if (view === 'checkout') renderCheckout();
  window.scrollTo(0, 0);
}

function imgUrl(u) {
  const src = String(u || '');
  if (!src) return '';
  if (/^(https?:|data:)/.test(src)) return src;
  const m = src.match(/^images\/(.+)\.(png|jpe?g)$/i); // optimized copies, as in the POS
  return '../' + (m ? `images/opt/${m[1]}.jpg` : src);
}
const CATEGORY_GUESS = [[/ammarit|อำมฤต/i, 'Ammarit'], [/crystal|คริสตัล/i, 'Crystal'], [/singha|สิงห์/i, 'Singha'], [/all\s*-?\s*spring|ออลสปริง/i, 'All Spring']];
function categoryOf(it) {
  if (it.category) return it.category;
  const hit = CATEGORY_GUESS.find(([re]) => re.test(it.item_name));
  return hit ? hit[1] : 'อื่นๆ';
}

function applyMenu(m) {
  S.store = m.store;
  S.items = m.items || [];
  S.byId = {};
  S.items.forEach(i => (S.byId[i.item_id] = i));
  Object.keys(S.cart).forEach(id => { if (!S.byId[id]) delete S.cart[id]; });
  $('shop-name').textContent = S.store.name;
  const logo = $('shop-logo');
  if (S.store.logo_url) logo.style.backgroundImage = `url("${imgUrl(S.store.logo_url)}")`;
  else logo.innerHTML = ic('droplet');
  document.title = (ENV === 'staging' ? '[ทดสอบ] ' : '') + 'สั่งน้ำ · ' + S.store.name;
  renderMenu();
}

function renderMenu() {
  const cats = [...new Set(S.items.map(categoryOf))];
  const catsEl = $('cats');
  catsEl.hidden = cats.length < 2;
  if (S.cat && !cats.includes(S.cat)) S.cat = '';
  catsEl.innerHTML = ['', ...cats].map(c => `<button class="cat${c === S.cat ? ' active' : ''}" data-cat="${esc(c)}">${esc(c || 'ทั้งหมด')}</button>`).join('');
  const list = S.items.filter(i => !S.cat || categoryOf(i) === S.cat);
  $('grid').innerHTML = list.length ? list.map(i => {
    const q = S.cart[i.item_id] || 0;
    const bundle = i.bundle_group && i.bundle_price ? `<div class="prod-bundle">3 ชิ้น ฿${baht(i.bundle_price)}</div>` : '';
    const img = imgUrl(i.image_url);
    return `<div class="prod${q ? ' in' : ''}" data-id="${esc(i.item_id)}">
      <div class="prod-img" ${img ? `style="background-image:url('${esc(img)}')"` : ''}>${img ? '' : ic('droplet')}</div>
      <div class="prod-name">${esc(i.item_name)}</div>
      <div class="prod-price">฿${baht(i.price)}</div>${bundle}
      ${q ? `<div class="qty"><button data-act="dec" aria-label="ลด">${ic('minus')}</button><b>${q}</b><button class="plus" data-act="inc" aria-label="เพิ่ม">${ic('plus')}</button></div>`
          : `<button class="add-btn" data-act="inc">${ic('plus')}เพิ่ม</button>`}
    </div>`;
  }).join('') : '<div class="empty">ยังไม่มีสินค้า</div>';
  renderCartBar();
}

function changeQty(id, d) {
  const q = Math.max(0, Math.min(99, (S.cart[id] || 0) + d));
  if (q) S.cart[id] = q; else delete S.cart[id];
  saveJson(KEY('cart'), S.cart);
  renderMenu();
}

function renderCartBar() {
  const n = cartCount();
  $('cart-bar').hidden = !n || !$('view-menu').classList.contains('active');
  $('cart-count').textContent = n + ' ชิ้น';
  $('cart-total').textContent = baht(cartTotal());
}

function renderCheckout() {
  const lines = cartLines();
  $('co-lines').innerHTML = lines.map(l =>
    `<div class="line"><span>${esc(l.item.item_name)} × ${l.qty}</span><b>฿${baht(l.total)}</b></div>`).join('');
  $('co-total').textContent = baht(cartTotal());
  const p = S.profile || {};
  [['f-name', p.name || S.lineName], ['f-phone', p.phone], ['f-address', p.address], ['f-note', p.note]].forEach(([id, v]) => {
    if (!$(id).value && v) $(id).value = v;
  });
  renderPay();
}

function renderPay() {
  document.querySelectorAll('.pay-btn').forEach(b => b.classList.toggle('active', b.dataset.pay === S.pay));
  $('co-transfer').hidden = S.pay !== 'transfer';
  if (S.pay === 'transfer') $('co-qr').innerHTML = qrHtml(cartTotal());
  $('slip-preview').hidden = !S.slip;
  if (S.slip) $('slip-img').src = S.slip.dataUrl;
  $('btn-slip').innerHTML = ic('image') + (S.slip ? 'เปลี่ยนรูปสลิป' : 'แนบสลิป');
  $('btn-place').textContent = 'ยืนยันสั่งซื้อ ฿' + baht(cartTotal());
}

/* ---------------- LINE login ---------------- */
async function login() {
  if (DEV) {
    let id = localStorage.getItem('line_dev_id');
    if (!id) { id = 'web' + Math.random().toString(36).slice(2, 8); localStorage.setItem('line_dev_id', id); }
    S.token = 'DEV:' + id + ':ลูกค้าทดสอบ';
    return true;
  }
  if (!window.liff) throw new Error('โหลด LINE ไม่สำเร็จ ลองเปิดใหม่อีกครั้ง');
  if (!S.store.liff_id) throw new Error('ร้านยังไม่ได้ตั้งค่า LINE (liff_id)');
  await liff.init({ liffId: S.store.liff_id });
  if (!liff.isLoggedIn()) { liff.login({ redirectUri: location.href }); return false; }
  S.token = liff.getIDToken() || '';
  return !!S.token;
}

async function loadMe() {
  try {
    const res = await api('POST', 'lineMe', withToken({}));
    if (!res.ok) throw new Error(res.error);
    S.lineName = res.line_name || '';
    S.profile = res.profile;
    S.orders = res.orders || [];
  } catch (err) {
    S.orders = S.orders || [];
    if ($('view-history').classList.contains('active')) toast(err.message);
  }
  if ($('view-history').classList.contains('active')) renderHistory();
  if ($('view-checkout').classList.contains('active')) renderCheckout();
}

/* ---------------- place order ---------------- */
async function placeOrder() {
  const lines = cartLines();
  if (!lines.length) { show('menu'); return; }
  const customer = { name: $('f-name').value.trim(), phone: $('f-phone').value.trim(), address: $('f-address').value.trim(), note: $('f-note').value.trim() };
  if (!customer.name) return focusErr('f-name', 'กรุณากรอกชื่อ');
  if (customer.phone.replace(/\D/g, '').length < 9) return focusErr('f-phone', 'กรุณากรอกเบอร์โทรให้ถูกต้อง');
  if (!customer.address) return focusErr('f-address', 'กรุณากรอกที่อยู่จัดส่ง');
  if (!S.token) { toast('กำลังเชื่อมต่อ LINE ลองอีกครั้งในอีกสักครู่'); return; }

  // one id per attempt: a retry after a dropped connection finds the same order
  if (!S.pendingUid) S.pendingUid = 'L-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  busy(true, 'กำลังส่งออเดอร์...');
  try {
    const res = await api('POST', 'linePlaceOrder', withToken({
      items: lines.map(l => ({ item_id: l.item.item_id, qty: l.qty })), customer, payment_method: S.pay,
      slip_base64: S.pay === 'transfer' && S.slip ? S.slip.base64 : '', slip_mime: S.slip ? S.slip.mime : '',
      client_uid: S.pendingUid,
    }));
    if (!res.ok) throw new Error(res.error || 'ส่งออเดอร์ไม่สำเร็จ');
    S.pendingUid = '';
    S.lastOrder = res.order;
    S.profile = { name: customer.name, phone: customer.phone, address: customer.address, note: customer.note };
    S.orders = [res.order].concat((S.orders || []).filter(o => o.line_order_id !== res.order.line_order_id));
    S.cart = {};
    S.slip = null;
    saveJson(KEY('cart'), S.cart);
    renderMenu();
    renderDone();
    show('done');
    tellShopInChat(res.order);
  } catch (err) {
    toast(err.message);
  } finally {
    busy(false);
  }
}
function focusErr(id, msg) { toast(msg); $(id).focus(); }

/** Posts the order into the chat as the customer's own message, so the shop
 *  gets the usual LINE OA notification (free: it is not a push message).
 *  Only works when the page was opened from the chat; otherwise skipped. */
async function tellShopInChat(o) {
  if (DEV || !window.liff || !liff.isInClient()) return;
  try {
    const ctx = liff.getContext();
    if (!ctx || !['utou', 'room', 'group'].includes(ctx.type)) return;
    const pay = o.payment_method === 'โอน' ? (o.has_slip ? 'โอน (แนบสลิปแล้ว)' : 'โอน (ยังไม่แนบสลิป)') : 'เงินสด';
    const text = [`🛒 สั่งน้ำ #${shortId(o.line_order_id)}`, ...o.items.map(i => `• ${i.item_name} × ${i.qty}`),
      `รวม ฿${baht(o.total)} · ${pay}`, `ส่งที่: ${o.customer_address}`, `โทร: ${o.customer_phone}`].join('\n');
    await liff.sendMessages([{ type: 'text', text: text.slice(0, 4900) }]);
  } catch (err) { console.warn('sendMessages', err); }
}
const shortId = (id) => String(id || '').replace(/^LN-\d+?(\d{4})-(\d+)$/, '$1$2').slice(-6);

function renderDone() {
  const o = S.lastOrder;
  $('done-sub').textContent = `เลขออเดอร์ #${shortId(o.line_order_id)} · ร้านจะจัดส่งให้เร็วที่สุด`;
  $('done-card').innerHTML = o.items.map(i => `<div class="line"><span>${esc(i.item_name)} × ${i.qty}</span><b>฿${baht(i.line_total)}</b></div>`).join('')
    + `<div class="total-row"><span>รวม · ${esc(o.payment_method)}</span><b>฿${baht(o.total)}</b></div>`;
  $('done-pay').innerHTML = o.payment_method === 'โอน' && !o.has_slip
    ? `<div class="card"><div class="card-title">ยังไม่ได้แนบสลิป</div><div class="qr-box">${qrHtml(o.total)}</div>
       <button class="btn-outline" style="width:100%" data-slip-for="${esc(o.line_order_id)}">${ic('image')}แนบสลิป</button></div>`
    : '';
}

/* ---------------- history ---------------- */
const STATUS = { 'รอส่ง': ['wait', 'รอจัดส่ง'], 'ส่งแล้ว': ['done', 'ส่งแล้ว'], 'ยกเลิก': ['cancel', 'ยกเลิกแล้ว'] };
function renderHistory() {
  const el = $('hist-list');
  if (S.orders === null) { el.innerHTML = '<div class="empty"><span class="spinner"></span>กำลังโหลด...</div>'; return; }
  if (!S.orders.length) { el.innerHTML = '<div class="empty">ยังไม่มีออเดอร์ — เริ่มสั่งได้ที่แท็บ "สั่งน้ำ"</div>'; return; }
  el.innerHTML = S.orders.map(o => {
    const [cls, label] = STATUS[o.status] || ['wait', o.status];
    const waiting = o.status === 'รอส่ง';
    const slip = o.payment_method === 'โอน'
      ? (o.has_slip ? '<span class="slip-flag ok">แนบสลิปแล้ว</span>' : '<span class="slip-flag no">ยังไม่แนบสลิป</span>') : '<span class="slip-flag">เงินสด</span>';
    const view = o.has_slip ? `<button class="link" data-view-slip="${esc(o.line_order_id)}">${ic('image')}ดูสลิป</button>` : '';
    const actions = `<div class="hcard-actions">${view}
        ${waiting && o.payment_method === 'โอน' ? `<button class="link" data-slip-for="${esc(o.line_order_id)}">${o.has_slip ? 'แนบสลิปใหม่' : ic('image') + 'แนบสลิป'}</button>` : ''}
        ${waiting ? `<button class="link danger" data-cancel="${esc(o.line_order_id)}">ยกเลิก</button>` : ''}</div>`;
    return `<div class="hcard${o.status === 'ยกเลิก' ? ' cancelled' : ''}">
      <div class="hcard-top"><span class="hcard-when">#${esc(shortId(o.line_order_id))} · ${esc(o.created_at.slice(0, 16))}</span><span class="badge ${cls}">${esc(label)}</span></div>
      ${o.status === 'ยกเลิก' && o.cancel_reason ? `<div class="cancel-reason"><span>เหตุผลที่ยกเลิก</span>${esc(o.cancel_reason)}</div>` : ''}
      <div class="hcard-items">${o.items.map(i => `${esc(i.item_name)} × ${i.qty}`).join('<br>')}</div>
      <div class="hcard-foot"><span><b>฿${baht(o.total)}</b> · ${slip}</span>${actions}</div>
    </div>`;
  }).join('');
}

async function attachSlip(file) {
  if (!file) return;
  let slip;
  try { slip = await compressSlip(file); } catch (err) { toast(err.message); return; }
  if (!S.slipFor) { // checkout: keep it until the order is sent
    S.slip = slip;
    renderPay();
    return;
  }
  busy(true, 'กำลังแนบสลิป...');
  try {
    const res = await api('POST', 'lineAttachSlip', withToken({ line_order_id: S.slipFor, slip_base64: slip.base64, slip_mime: slip.mime }));
    if (!res.ok) throw new Error(res.error || 'แนบสลิปไม่สำเร็จ');
    S.orders = (S.orders || []).map(o => (o.line_order_id === res.order.line_order_id ? res.order : o));
    S.slipCache[res.order.line_order_id] = slip.dataUrl;
    if (S.viewing === res.order.line_order_id) showSlip(S.viewing);
    if (S.lastOrder && S.lastOrder.line_order_id === res.order.line_order_id) { S.lastOrder = res.order; renderDone(); }
    renderHistory();
    toast('แนบสลิปแล้ว ร้านจะตรวจสอบให้');
  } catch (err) {
    toast(err.message);
  } finally {
    busy(false);
    S.slipFor = '';
  }
}

/** The customer's own slip, so they can check what they sent. */
async function showSlip(id) {
  const o = (S.orders || []).find(x => x.line_order_id === id);
  S.viewing = id;
  $('slip-viewer').hidden = false;
  $('slip-viewer-title').textContent = `สลิปที่แนบไว้ · #${shortId(id)}`;
  $('btn-slip-replace').hidden = !(o && o.status === 'รอส่ง');
  const wrap = $('slip-view-wrap');
  if (S.slipCache[id]) { wrap.innerHTML = `<img alt="สลิป" src="${S.slipCache[id]}">`; return; }
  wrap.innerHTML = '<span class="spinner"></span>';
  try {
    const res = await api('POST', 'lineGetSlip', withToken({ line_order_id: id }));
    if (!res.ok) throw new Error(res.error || 'โหลดสลิปไม่สำเร็จ');
    S.slipCache[id] = res.slip;
    if (S.viewing === id) wrap.innerHTML = `<img alt="สลิป" src="${res.slip}">`;
  } catch (err) {
    if (S.viewing === id) wrap.innerHTML = `<div class="muted small">${esc(err.message)}</div>`;
  }
}
function closeSlip() { S.viewing = ''; $('slip-viewer').hidden = true; }

async function cancelOrder(id) {
  if (!confirm('ยกเลิกออเดอร์นี้ใช่ไหม?')) return;
  busy(true, 'กำลังยกเลิก...');
  try {
    const res = await api('POST', 'lineCancelOrder', withToken({ line_order_id: id }));
    if (!res.ok) throw new Error(res.error || 'ยกเลิกไม่สำเร็จ');
    S.orders = S.orders.map(o => (o.line_order_id === id ? res.order : o));
    renderHistory();
    toast('ยกเลิกออเดอร์แล้ว');
  } catch (err) { toast(err.message); } finally { busy(false); }
}

/* ---------------- events ---------------- */
function bind() {
  document.querySelector('.tabs').addEventListener('click', e => {
    const t = e.target.closest('.tab');
    if (!t) return;
    show(t.dataset.view);
    if (t.dataset.view === 'history' && S.token) loadMe();
  });
  $('cats').addEventListener('click', e => {
    const c = e.target.closest('.cat');
    if (c) { S.cat = c.dataset.cat; renderMenu(); }
  });
  $('grid').addEventListener('click', e => {
    const card = e.target.closest('.prod');
    if (!card) return;
    const act = e.target.closest('[data-act]');
    changeQty(card.dataset.id, act && act.dataset.act === 'dec' ? -1 : 1);
  });
  $('btn-checkout').addEventListener('click', () => show('checkout'));
  document.addEventListener('click', e => {
    const go = e.target.closest('[data-go]');
    if (go) { show(go.dataset.go); if (go.dataset.go === 'history' && S.token) loadMe(); }
    const sf = e.target.closest('[data-slip-for]');
    if (sf) { S.slipFor = sf.dataset.slipFor; $('input-slip').value = ''; $('input-slip').click(); }
    const vs = e.target.closest('[data-view-slip]');
    if (vs) showSlip(vs.dataset.viewSlip);
    const cn = e.target.closest('[data-cancel]');
    if (cn) cancelOrder(cn.dataset.cancel);
  });
  $('pay').addEventListener('click', e => {
    const b = e.target.closest('.pay-btn');
    if (b) { S.pay = b.dataset.pay; renderPay(); }
  });
  $('btn-slip-replace').addEventListener('click', () => { S.slipFor = S.viewing; $('input-slip').value = ''; $('input-slip').click(); });
  $('btn-slip-viewer-close').addEventListener('click', closeSlip);
  $('slip-viewer').addEventListener('click', e => { if (e.target.id === 'slip-viewer') closeSlip(); });
  $('btn-slip').addEventListener('click', () => { S.slipFor = ''; $('input-slip').value = ''; $('input-slip').click(); });
  $('input-slip').addEventListener('change', e => attachSlip(e.target.files[0]));
  $('btn-slip-remove').addEventListener('click', () => { S.slip = null; renderPay(); });
  $('btn-place').addEventListener('click', placeOrder);
  $('btn-hist-refresh').addEventListener('click', () => { S.orders = null; renderHistory(); loadMe(); });
  $('btn-close').addEventListener('click', () => {
    if (window.liff && liff.isInClient && liff.isInClient()) liff.closeWindow(); else show('menu');
  });
}

/* ---------------- start ---------------- */
async function start() {
  bind();
  const cached = loadJson(KEY('menu'), null);
  if (cached && cached.store) applyMenu(cached);
  show(START_VIEW === 'history' ? 'history' : 'menu');
  try {
    const m = await api('GET', 'lineMenu', { store_id: STORE_ID });
    if (!m.ok) throw new Error(m.error || 'โหลดเมนูไม่สำเร็จ');
    saveJson(KEY('menu'), m);
    applyMenu(m);
  } catch (err) {
    if (!cached) { $('grid').innerHTML = `<div class="empty">${esc(err.message)} — ลองเปิดใหม่อีกครั้ง</div>`; return; }
    toast(err.message);
  }
  try {
    if (await login()) await loadMe();
  } catch (err) {
    toast(err.message);
    S.orders = S.orders || [];
    if ($('view-history').classList.contains('active')) renderHistory();
  }
}
start();
