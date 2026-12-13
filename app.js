/** ===================================================================
 *  POS Multi-Store v2 — rider app
 *  Talks to the v2 Google Apps Script Web App (see Code.gs / README_v2.md).
 *  v2 adds: closed-shop warning, out-of-stock warning, the two labels on
 *  saved orders, and a ☰ menu (Dashboard link for Owner accounts).
 * =================================================================== */

// The v2 Apps Script Web App exec URL lives in config.js (shared with the
// dashboard), so it only ever has to be pasted in one place.
const GAS_URL = window.POS_CONFIG.GAS_URL;

const state = {
  clientId: null,
  user: null,       // { client_id, name, permission }
  stores: [],
  currentStore: null,
  inventory: [],
  inventoryByStore: {}, // store_id -> [items], filled by the bootstrap call so
                        // opening a store costs no extra request (see openStore)
  invById: {},      // item_id -> inventory row (has bundle_group / bundle_price)
  couriers: [],
  customers: [],      // customer directory, loaded once per session (see ensureCustomersLoaded)
  customersLoaded: false,
  cart: {},          // item_id -> { item_name, price, qty }
  orders: [],        // order history of the store currently open (newest first)
  historyScope: 'all', // 'all' = everyone's orders in this store, 'mine' = this device only
  lastSubmit: null,  // payload of the last save attempt, kept so a failed save can be retried safely
  pendingCourier: null,
  pendingCustomer: null,       // customer row picked from suggestions in the checkout popup, or null
  pendingCustomerFields: null, // resolved customer_* fields for the order about to be submitted
  pendingAvatar: null, // { base64, mime } chosen in the "new user" modal, before registering
  hours: { hours: [], holidays: [] }, // store opening hours, from the bootstrap call
};

/* ---------------- Client ID (identifies this browser/device) ---------------- */
function getOrCreateClientId() {
  let id = localStorage.getItem('pos_client_id');
  if (!id) {
    id = 'CID-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    localStorage.setItem('pos_client_id', id);
  }
  return id;
}

/* ---------------- API helpers ----------------
 * Every call to the Apps Script backend costs roughly 2.5-3 seconds, and because
 * the web app is deployed "Execute as: Me" all phones in the shop share ONE
 * execution queue — Apps Script runs the requests one after another, not in
 * parallel. A request that hangs therefore doesn't only block this phone, it
 * holds up everyone else's saves behind it.
 *
 * So each call gets:
 *   - a hard timeout, so a queued request can never be waited on forever;
 *   - a real status check, because Apps Script answers with an HTML error page
 *     (quota, transient 500, sign-in) rather than JSON when it fails — that used
 *     to blow up inside res.json() and get reported to the user as "ไม่มี
 *     อินเทอร์เน็ต", which sent everyone looking at the wrong problem;
 *   - one backoff retry, for the transient failures the queueing itself causes.
 *
 * Retrying a POST is safe for every action this app sends: submitOrder is
 * guarded by client_uid (see newClientUid), and registerUser / voidOrder /
 * resetCourierEarnings all converge on the same result when repeated. */
const API_TIMEOUT_MS = 25000;

/** How many requests are in flight; drives the moving bar at the top of the screen. */
let netBusyCount = 0;
function netBusy(delta) {
  netBusyCount = Math.max(0, netBusyCount + delta);
  document.body.classList.toggle('net-busy', netBusyCount > 0);
}

/** Spinner + text, for lists and boxes that are waiting on the server. */
function loadingHtml(text) {
  return `<div class="history-empty loading-row"><span class="spinner"></span>${escapeHtml(text || 'กำลังโหลด...')}</div>`;
}

async function apiFetch(url, options, opts) {
  netBusy(+1);
  try { return await apiFetchInner(url, options, opts); }
  finally { netBusy(-1); }
}

async function apiFetchInner(url, options, { timeoutMs = API_TIMEOUT_MS, retries = 1 } = {}) {
  let lastErr;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, Object.assign({ signal: ctrl.signal }, options));
      if (!res.ok) throw new Error(`เซิร์ฟเวอร์ตอบกลับผิดพลาด (HTTP ${res.status})`);
      const text = await res.text();
      try {
        return JSON.parse(text);
      } catch (parseErr) {
        throw new Error('เซิร์ฟเวอร์ไม่ได้ตอบกลับเป็นข้อมูลที่ถูกต้อง (Apps Script อาจติดโควตา)');
      }
    } catch (err) {
      lastErr = err && err.name === 'AbortError'
        ? new Error(`เซิร์ฟเวอร์ไม่ตอบกลับภายใน ${Math.round(timeoutMs / 1000)} วินาที`)
        : err;
      if (attempt === retries) break;
      await new Promise(r => setTimeout(r, 1000 * (attempt + 1))); // backoff
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastErr;
}

async function apiGet(action, params, opts) {
  const url = new URL(GAS_URL);
  url.searchParams.set('action', action);
  Object.entries(params || {}).forEach(([k, v]) => url.searchParams.set(k, v));
  return apiFetch(url.toString(), {}, opts);
}

async function apiPost(action, payload, opts) {
  return apiFetch(GAS_URL, {
    method: 'POST',
    // text/plain avoids a CORS preflight against Apps Script
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ action, ...payload }),
  }, opts);
}

/* ---------------- Toast ---------------- */
let toastTimer;
function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
}

/* ---------------- Page routing ---------------- */
/** History and the damage pages can be opened from the home page (☰) or from
 *  the order page; ← goes back to whichever one the user came from. */
function rememberBack() {
  const cur = (document.querySelector('.page.active') || {}).id;
  if (cur === 'page-login' || cur === 'page-order') state.backTo = cur;
}

function goBack() {
  const to = state.backTo || 'page-order';
  showPage(to);
  if (to === 'page-login') loadCourierEarnings(); // same refresh as the order page's ←
  window.scrollTo(0, 0);
}

function showPage(id) {
  document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
  document.getElementById(id).classList.add('active');
  updateDrawer(); // the tablet's permanent sidebar shows which page is open
}

/* ---------------- Init / identify user ----------------
 * Startup used to fire three separate backend calls (getUser, getStores,
 * getCourierEarnings) and then two or three more as the user walked through
 * placing an order. Since all phones in the shop queue behind a single Apps
 * Script execution slot (see the API helpers above), those calls were the main
 * reason the app felt slow and the reason a save could end up waiting behind
 * half a minute of other people's requests. It is now one call. */
async function init() {
  state.clientId = getOrCreateClientId();

  bindEvents();
  const slowTimer = setTimeout(() => { const s = document.getElementById('splash-slow'); if (s) s.hidden = false; }, 7000);
  try {
    await loadBootstrap();
  } finally {
    clearTimeout(slowTimer);
    hideSplash();
  }

  // Deliberately last and not awaited: this is the single heaviest query in the
  // app (it scans the whole Orders_shop_a sheet, 8-10s) and nothing on screen
  // depends on it, so it must never sit in front of anything the user is
  // waiting for.
  loadCourierEarnings();
}

function hideSplash() {
  const el = document.getElementById('app-splash');
  if (!el || el.classList.contains('gone')) return;
  el.classList.add('gone'); // fades out (style.css), then leaves the page
  setTimeout(() => el.remove(), 400);
}
// never let the splash trap anyone, whatever happens during start-up
setTimeout(hideSplash, 60000);

/** Pulls user + stores + couriers + all inventory + customers in one request. */
async function loadBootstrap() {
  try {
    const res = await apiGet('getBootstrap', { client_id: state.clientId });
    if (res && res.ok) {
      applyBootstrap(res);
      return;
    }
    // Apps Script answers { ok:false, error:'unknown action' } when Code.gs has
    // not been redeployed with getBootstrap yet. Fall back so that updating the
    // web files before redeploying the script degrades in speed rather than
    // breaking the app outright.
    console.warn('getBootstrap unavailable, using legacy calls:', res && res.error);
  } catch (err) {
    console.error(err);
    showToast('เชื่อมต่อเซิร์ฟเวอร์ไม่สำเร็จ: ' + (err.message || err));
  }
  await legacyBootstrap();
}

function applyBootstrap(res) {
  state.stores = res.stores || [];
  state.couriers = res.couriers || [];
  state.customers = res.customers || [];
  state.customersLoaded = true;
  state.inventoryByStore = res.inventory || {};
  state.hours = res.hours || { hours: [], holidays: [] };
  state.myCourier = res.my_courier || '';
  state.courierChoices = res.courier_choices || [];
  state.storeDevice = !!res.store_device; // the shared shop tablet (permission "Store")
  if (state.storeDevice && !pinToken()) renderEarningsLocked();

  renderStoreGrid();

  if (res.user) {
    state.user = res.user;
    renderProfile();
  } else {
    openNewUserModal();
  }
}

/** The pre-getBootstrap call sequence, kept only as a fallback path. */
async function legacyBootstrap() {
  try {
    const { user } = await apiGet('getUser', { client_id: state.clientId });
    if (user) {
      state.user = user;
      renderProfile();
    } else {
      openNewUserModal();
    }
  } catch (err) {
    console.error(err);
  }
  await loadStores();
}

/* ---------------- Courier commission summary (shop_a only) ----------------
 * Purely additive/read-only: a separate API call + a separate DOM section,
 * doesn't touch the store-picker or order-entry flow at all. If the call
 * fails for any reason the panel just silently stays hidden.
 *
 * It is also the most expensive query in the system: it reads every row ever
 * written to Orders_shop_a and JSON.parses each one, taking 8-10s on its own.
 * It used to be re-run immediately after every successful save, which meant
 * each completed order injected the slowest possible request into the shared
 * execution queue at exactly the moment other staff were trying to save theirs.
 * It now runs on startup and when the store picker is reopened, throttled, and
 * is only forced when something actually changed the numbers. */
let lastEarningsLoad = 0;
const EARNINGS_MIN_INTERVAL_MS = 60000;

async function loadCourierEarnings({ force = false } = {}) {
  if (!force && Date.now() - lastEarningsLoad < EARNINGS_MIN_INTERVAL_MS) return;
  lastEarningsLoad = Date.now();
  const panel = document.getElementById('courier-earnings');
  if (state.storeDevice && !pinToken()) { renderEarningsLocked(); return; }
  if (panel.hidden) { // first load: show where the numbers will appear
    document.getElementById('courier-earnings-title').textContent = 'กำลังโหลดค่าส่ง...';
    document.getElementById('courier-earnings-lines').innerHTML = '<i class="sk sk-line"></i><i class="sk sk-line short"></i>';
    panel.hidden = false;
    panel.dataset.loading = '1';
  }
  try {
    const { earnings } = await apiGet('getCourierEarnings', { client_id: state.clientId, pin_token: pinToken() });
    renderCourierEarnings(earnings || []);
  } catch (err) {
    console.warn('courier earnings unavailable', err);
    if (panel.dataset.loading) panel.hidden = true;
  } finally {
    delete panel.dataset.loading;
  }
}

function renderCourierEarnings(earnings) {
  const panel = document.getElementById('courier-earnings');
  const linesEl = document.getElementById('courier-earnings-lines');
  if (!earnings.length) {
    panel.hidden = true;
    return;
  }
  const owner = hasOwnerRights();
  document.getElementById('courier-earnings-title').textContent = owner
    ? 'รายได้คนส่งที่ยังไม่จ่าย (ผู้ชายขายน้ำ)'
    : 'ค่าส่งของฉันที่ยังไม่ได้รับ (ผู้ชายขายน้ำ)';
  linesEl.innerHTML = earnings.map(e => `
    <div class="courier-earnings-line">
      <span class="courier-earnings-name">${escapeHtml(e.courier)}</span>
      <span class="courier-earnings-amt">${e.total.toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} บาท</span>
      <button class="courier-info-btn" data-info="${escapeHtml(e.courier)}" aria-label="ดูที่มาของค่าส่ง ${escapeHtml(e.courier)}">i</button>
      ${owner ? `<button class="courier-reset-btn" data-courier="${escapeHtml(e.courier)}">จ่ายแล้ว/รีเซ็ต</button>` : ''}
    </div>
  `).join('');
  panel.hidden = false;
}

/** Shop tablet without the PIN: the courier money stays hidden behind a lock. */
function renderEarningsLocked() {
  const panel = document.getElementById('courier-earnings');
  document.getElementById('courier-earnings-title').textContent = 'รายได้คนส่ง (เฉพาะเจ้าของร้าน)';
  document.getElementById('courier-earnings-lines').innerHTML =
    '<button type="button" class="pin-unlock-btn" data-unlock-earnings>🔒 ใส่ PIN เพื่อดู / จ่ายค่าส่ง</button>';
  panel.hidden = false;
}

async function resetCourierEarnings(courierName) {
  if (!(await ensureOwner('ใส่ PIN เพื่อกดจ่ายค่าส่ง'))) return;
  const ok = confirm(`ยืนยันว่าจ่ายค่าส่งให้ "${courierName}" แล้ว?\nยอดคงเหลือของคนส่งคนนี้จะรีเซ็ตเป็น 0.- (ออเดอร์เก่ายังอยู่ในชีตครบ ไม่มีอะไรถูกลบ)`);
  if (!ok) return;

  try {
    const res = await apiPost('resetCourierEarnings', { courier: courierName, client_id: state.clientId, pin_token: pinToken() });
    if (res.need_pin) { clearPin(); showToast('PIN หมดเวลา ใส่ใหม่อีกครั้ง'); return; }
    if (res.ok) {
      showToast(`รีเซ็ตยอดของ ${courierName} แล้ว`);
      loadCourierEarnings({ force: true }); // the numbers really did just change
    } else {
      showToast('รีเซ็ตไม่สำเร็จ: ' + res.error);
    }
  } catch (err) {
    showToast('รีเซ็ตไม่สำเร็จ ตรวจสอบการเชื่อมต่อ');
    console.error(err);
  }
}

function renderProfile() {
  document.getElementById('profile-name').textContent = state.user.name;
  document.getElementById('profile-permission').textContent = state.user.permission;
  const avatarEl = document.getElementById('profile-avatar');
  avatarEl.style.backgroundImage = state.user.avatar_url ? `url("${state.user.avatar_url}")` : '';
  // The Dashboard link lives only in the ☰ menu (owner-only item).
  updateDrawer();
}

function openNewUserModal() {
  document.getElementById('modal-newuser').classList.add('active');
}

async function confirmNewUser() {
  const name = document.getElementById('input-username').value.trim();
  if (!name) return;
  const payload = { client_id: state.clientId, name, permission: 'Staff' };
  if (state.pendingAvatar) {
    payload.avatar_base64 = state.pendingAvatar.base64;
    payload.avatar_mime = state.pendingAvatar.mime;
  }
  const { user } = await apiPost('registerUser', payload);
  state.user = user;
  renderProfile();
  document.getElementById('modal-newuser').classList.remove('active');
}

/* ---------------- Profile / avatar photo picking ---------------- */

/** Downscales + compresses a chosen photo client-side before upload, so avatar
 * uploads stay fast on mobile data (phone photos can be several MB otherwise). */
// Small on purpose: the photo is now stored as a data: URI directly inside a
// Google Sheets cell (see README/Code.gs), which has a ~50,000 character limit
// per cell — 280px keeps the base64 string comfortably under that with margin.
function resizeImageFile(file, maxDim = 280, quality = 0.75) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reject;
    reader.onload = (e) => {
      const img = new Image();
      img.onerror = reject;
      img.onload = () => {
        let { width, height } = img;
        if (width > height) {
          if (width > maxDim) { height = Math.round(height * (maxDim / width)); width = maxDim; }
        } else if (height > maxDim) {
          width = Math.round(width * (maxDim / height)); height = maxDim;
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        canvas.getContext('2d').drawImage(img, 0, 0, width, height);
        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        resolve({ base64: dataUrl.split(',')[1], mime: 'image/jpeg' });
      };
      img.src = e.target.result;
    };
    reader.readAsDataURL(file);
  });
}

async function handleNewAvatarChosen(file) {
  if (!file) return;
  const resized = await resizeImageFile(file);
  state.pendingAvatar = resized;
  document.getElementById('new-avatar-preview').style.backgroundImage = `url("data:${resized.mime};base64,${resized.base64}")`;
}

async function handleExistingAvatarChosen(file) {
  if (!file || !state.user) return;
  showToast('กำลังอัพโหลดรูป...');
  try {
    const resized = await resizeImageFile(file);
    const { user } = await apiPost('registerUser', {
      client_id: state.clientId,
      name: state.user.name,
      permission: state.user.permission,
      avatar_base64: resized.base64,
      avatar_mime: resized.mime,
    });
    state.user = user;
    renderProfile();
    showToast('เปลี่ยนรูปโปรไฟล์แล้ว');
  } catch (err) {
    showToast('อัพโหลดรูปไม่สำเร็จ');
    console.error(err);
  }
}

/* ---------------- Store picker (Page A) ---------------- */
async function loadStores() {
  try {
    const { stores } = await apiGet('getStores');
    state.stores = stores || [];
    renderStoreGrid();
  } catch (err) {
    console.error(err);
  }
}

/* ---------------- Product / store images ----------------
 * The Inventory and Stores sheets point at the ORIGINAL photos under images/ —
 * 1000x1000 px files of 350-800 KB each, nearly 7 MB for one store's grid — but
 * the tiles they fill are only about 111 px wide and the store logo only 56 px.
 * Beyond the download, each 1000x1000 image also costs ~4 MB of decoded bitmap
 * in memory, so nine of them made the grid stutter on a mid-range phone.
 *
 * tools/optimize-images.py pre-builds a small version of every photo under
 * images/opt/, keeping the same folder and file name and changing only the
 * extension, so this can swap the path at render time. That matters because the
 * sheet's image_url values include spaces and Thai characters — renaming the
 * real files would have meant hand-editing every row in Google Sheets. Anything
 * without an optimized twin falls through to its original path unchanged. */
function optimizedImageUrl(url) {
  const src = String(url || '');
  const m = src.match(/^images\/(.+)\.(png|jpe?g)$/i);
  return m ? `images/opt/${m[1]}.jpg` : src;
}

function renderStoreGrid() {
  const grid = document.getElementById('store-grid');
  grid.innerHTML = '';
  state.stores.forEach(store => {
    const tile = document.createElement('button');
    tile.className = 'store-tile';
    const logoStyle = store.logo_url
      ? `background-image:url('${optimizedImageUrl(store.logo_url)}')`
      : `background:${store.color || '#8B7FD6'}`;
    tile.innerHTML = `
      <div class="store-logo" style="${logoStyle}">${store.logo_url ? '' : (store.logo_emoji || '')}</div>
      <div class="store-name">${store.name}</div>
    `;
    tile.addEventListener('click', () => openStore(store));
    grid.appendChild(tile);
  });
}

/* ---------------- Order entry (Page B) ---------------- */
async function openStore(store, opts = {}) {
  state.currentStore = store;
  state.damageCart = {}; // a damage report belongs to one store
  updateDrawer();
  state.cart = {};
  document.getElementById('order-store-name').textContent = store.name;
  document.getElementById('order-user-name').textContent = state.user ? state.user.name : '';
  if (!opts.stay) showPage('page-order'); // the ☰ store picker goes straight to its own page

  // The bootstrap call already brought every store's inventory back, so entering
  // a store is normally instant and costs no request at all. The fetch below is
  // only reached when bootstrap fell back to the legacy path.
  const cached = state.inventoryByStore[store.store_id];
  if (cached && cached.length) {
    applyInventory(cached);
    return;
  }

  try {
    const { items } = await apiGet('getInventory', { store_id: store.store_id });
    state.inventoryByStore[store.store_id] = items || [];
    applyInventory(items || []);
  } catch (err) {
    showToast('โหลดสินค้าไม่สำเร็จ');
    console.error(err);
  }
}

function applyInventory(items) {
  state.inventory = items;
  state.invById = {};
  state.inventory.forEach(i => (state.invById[i.item_id] = i));
  state.activeCategory = 'all';
  renderCategoryTabs();
  renderProductGrid();
  renderSummary();
}

/* ---------------- Brand tabs (tablet layout) ----------------
 * Inventory.category wins; when it is blank the brand is read from the item
 * name, so the tabs work without anyone filling the sheet in. */
const CATEGORY_GUESS = [
  [/ammarit|อำมฤต/i, 'อำมฤต'],
  [/crystal|คริสตัล/i, 'คริสตัล'],
  [/singha|สิงห์/i, 'สิงห์'],
  [/all\s*-?\s*spring|ออลสปริง/i, 'ออลสปริง'],
];
function categoryOf(item) {
  const set = String(item.category || '').trim();
  if (set) return set;
  const name = String(item.item_name || '');
  const hit = CATEGORY_GUESS.find(([re]) => re.test(name));
  return hit ? hit[1] : 'อื่นๆ';
}

function renderCategoryTabs() {
  const nav = document.getElementById('category-tabs');
  const cats = [];
  state.inventory.forEach(i => { const c = categoryOf(i); if (cats.indexOf(c) === -1) cats.push(c); });
  if (cats.length < 2) { nav.hidden = true; nav.innerHTML = ''; return; }
  nav.hidden = false;
  nav.innerHTML = [['all', 'ทั้งหมด']].concat(cats.map(c => [c, c])).map(([id, label]) =>
    `<button type="button" class="category-tab${state.activeCategory === id ? ' active' : ''}" data-cat="${escapeHtml(id)}">${escapeHtml(label)}</button>`).join('');
}

function setCategory(cat) {
  state.activeCategory = cat;
  document.querySelectorAll('#category-tabs .category-tab').forEach(b => b.classList.toggle('active', b.dataset.cat === cat));
  // the filter only bites on the tablet layout (style.css): phones keep the full list
  document.querySelectorAll('#product-grid .product-tile').forEach(t => {
    t.classList.toggle('cat-hidden', cat !== 'all' && t.dataset.cat !== cat);
  });
  document.getElementById('product-grid').scrollTop = 0;
}

function stockText(item) {
  // same rule as planStock: "x3" sets draw stock_per_unit packs from the linked single item
  const link = String(item.stock_item_id || '').trim();
  const base = link && state.invById[link] ? state.invById[link] : item;
  if (!isTrackedStock(base)) return '';
  const per = Number(item.stock_per_unit) > 0 ? Number(item.stock_per_unit) : 1;
  const left = Math.floor(Number(base.stock_qty) / per);
  return left > 0 ? `เหลือ ${left}` : 'หมด';
}

/** After a save the server reports new stock: refresh the "เหลือ N" labels in place. */
function refreshStockLabels() {
  document.querySelectorAll('#product-grid .product-tile').forEach(tile => {
    const box = tile.querySelector('.product-box');
    const item = box && state.invById[box.dataset.id];
    const el = tile.querySelector('.product-stock');
    if (!item || !el) return;
    const t = stockText(item);
    el.textContent = t;
    el.classList.toggle('out', t === 'หมด');
  });
}

function renderProductGrid() {
  const grid = document.getElementById('product-grid');
  grid.innerHTML = '';
  state.inventory.forEach(item => {
    const tile = document.createElement('div');
    tile.className = 'product-tile';
    tile.dataset.cat = categoryOf(item);
    if (state.activeCategory && state.activeCategory !== 'all' && tile.dataset.cat !== state.activeCategory) tile.classList.add('cat-hidden');
    const boxStyle = item.image_url ? ` style="background-image:url('${optimizedImageUrl(item.image_url)}')"` : '';
    const stock = stockText(item);
    tile.innerHTML = `
      <div class="product-box" data-id="${item.item_id}"${boxStyle}>
        <div class="product-qty-badge">0</div>
      </div>
      <div class="product-name">${item.item_name}</div>
      <div class="product-price">${item.price}.-</div>
      ${stock ? `<div class="product-stock${stock === 'หมด' ? ' out' : ''}">${stock}</div>` : ''}
      <div class="product-stepper">
        <button class="stepper-btn" data-action="dec" data-id="${item.item_id}">−</button>
        <span class="stepper-qty" data-qty-for="${item.item_id}">0</span>
        <button class="stepper-btn" data-action="inc" data-id="${item.item_id}">+</button>
      </div>
    `;
    grid.appendChild(tile);
  });
}

function changeQty(itemId, delta) {
  const item = state.inventory.find(i => i.item_id === itemId);
  if (!item) return;
  const current = state.cart[itemId]?.qty || 0;
  const next = Math.max(0, current + delta);

  if (next === 0) {
    delete state.cart[itemId];
  } else {
    state.cart[itemId] = { item_id: itemId, item_name: item.item_name, price: Number(item.price), qty: next };
  }

  // update product box UI
  const box = document.querySelector(`.product-box[data-id="${itemId}"]`);
  const badge = box.querySelector('.product-qty-badge');
  box.classList.toggle('selected', next > 0);
  badge.textContent = next;
  document.querySelector(`[data-qty-for="${itemId}"]`).textContent = next;

  renderSummary();
}

/* ---------------- Bundle pricing (mirrors Code.gs so the on-screen total
 * matches exactly what gets saved to the sheet) ---------------- */
function calcBundleTotal(qty, singlePrice, bundlePrice) {
  if (!bundlePrice) return qty * singlePrice;
  const bundles = Math.floor(qty / 3);
  const rem = qty % 3;
  return bundles * bundlePrice + rem * singlePrice;
}

function calcLineTotals(items, invById) {
  const groups = {}; // key -> { qty, indices, singlePrice, bundlePrice }

  items.forEach((it, idx) => {
    const inv = invById[String(it.item_id)] || {};
    const singlePrice = Number(it.price || 0);
    const bundleGroup = inv.bundle_group ? String(inv.bundle_group) : '';
    const bundlePrice = bundleGroup ? Number(inv.bundle_price || 0) : 0;
    const key = bundleGroup || ('__single__' + it.item_id);

    if (!groups[key]) groups[key] = { qty: 0, indices: [], singlePrice, bundlePrice };
    groups[key].qty += Number(it.qty || 0);
    groups[key].indices.push(idx);
  });

  const lineTotals = new Array(items.length).fill(0);

  Object.keys(groups).forEach(key => {
    const g = groups[key];
    const groupTotal = calcBundleTotal(g.qty, g.singlePrice, g.bundlePrice);
    let allocated = 0;
    g.indices.forEach((idx, i) => {
      const qty = Number(items[idx].qty || 0);
      let lt;
      if (i === g.indices.length - 1) {
        lt = Number((groupTotal - allocated).toFixed(2));
      } else {
        lt = Number(((groupTotal * qty) / g.qty).toFixed(2));
        allocated += lt;
      }
      lineTotals[idx] = lt;
    });
  });

  return lineTotals;
}

function renderSummary() {
  const linesEl = document.getElementById('summary-lines');
  const items = Object.values(state.cart);

  if (items.length === 0) {
    linesEl.innerHTML = '<div class="summary-empty">ยังไม่ได้เลือกสินค้า</div>';
    document.getElementById('summary-total').textContent = 0;
    return;
  }

  const lineTotals = calcLineTotals(items, state.invById);

  linesEl.innerHTML = items.map((it, i) => `
    <div class="summary-line">
      <span class="summary-line-name">${escapeHtml(it.item_name)}<span class="sum-x"> x${it.qty}</span></span>
      <span class="summary-line-ctrl">
        <button type="button" class="sum-btn" data-sum="dec" data-id="${escapeHtml(it.item_id)}" aria-label="ลด">−</button>
        <b class="sum-qty">${it.qty}</b>
        <button type="button" class="sum-btn" data-sum="inc" data-id="${escapeHtml(it.item_id)}" aria-label="เพิ่ม">+</button>
      </span>
      <span class="summary-line-amt">${lineTotals[i]}.-</span>
      <button type="button" class="sum-del" data-sum="del" data-id="${escapeHtml(it.item_id)}" aria-label="ลบ">✕</button>
    </div>
  `).join('');

  const total = lineTotals.reduce((s, v) => s + v, 0);
  document.getElementById('summary-total').textContent = total;
  renderStockWarning(items);
}

/* ---------------- Stock warning (v2) ----------------
 * Mirrors planOrderStock_ in Code.gs: units are packs, "<name> x3" draws 3
 * packs from "<name>", and an item whose stock_qty is blank isn't tracked.
 * This is only a heads-up — the save is never blocked. The numbers come from
 * the bootstrap call and can be a little stale; the server decides for real
 * and labels the order line "ซื้อจากร้านอื่น" if stock really is short. */
function isTrackedStock(o) {
  return !!o && o.stock_qty !== '' && o.stock_qty !== null && o.stock_qty !== undefined && !isNaN(Number(o.stock_qty));
}

function planStock(items) {
  const avail = {};
  const short = [];
  items.forEach((it) => {
    const item = state.invById[it.item_id];
    if (!item) return;
    const link = String(item.stock_item_id || '').trim();
    const key = link && state.invById[link] ? link : String(item.item_id);
    const s = state.invById[key];
    if (!isTrackedStock(s)) return;
    if (!(key in avail)) avail[key] = Number(s.stock_qty);
    const per = Number(item.stock_per_unit) > 0 ? Number(item.stock_per_unit) : 1;
    const need = Number(it.qty || 0) * per;
    if (avail[key] >= need) avail[key] -= need;
    else short.push({ name: it.item_name, qty: it.qty, left: avail[key] });
  });
  return short;
}

function renderStockWarning(items) {
  const el = document.getElementById('stock-warning');
  const short = items && items.length ? planStock(items) : [];
  if (!short.length) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  el.innerHTML = `
    <b>⚠️ สต็อกในร้านไม่พอ</b>
    ${short.map(s => `<div>${escapeHtml(s.name)} x${escapeHtml(String(s.qty))} (เหลือ ${escapeHtml(String(s.left))} แพ็ค)</div>`).join('')}
    <div class="muted">บันทึกได้ตามปกติ — รายการนี้จะติดป้าย "ซื้อจากร้านอื่น"</div>`;
}

/* ---------------- Store hours (v2) ----------------
 * Same rule as storeOpenState_ in Code.gs, evaluated in Thai time whatever the
 * phone's own time zone is. Only used for the warning banner; the server
 * decides whether the saved order gets the "บันทึกตอนร้านปิด" label. */
function bangkokNow() {
  const parts = {};
  new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', weekday: 'short', hour12: false,
  }).formatToParts(new Date()).forEach(p => (parts[p.type] = p.value));
  const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday);
  const hour = parts.hour === '24' ? '00' : parts.hour;
  return { ymd: `${parts.year}-${parts.month}-${parts.day}`, hm: `${hour}:${parts.minute}`, dow };
}

function storeOpenState(storeId) {
  const cfg = state.hours || { hours: [], holidays: [] };
  const t = bangkokNow();
  const hol = (cfg.holidays || []).find(x => x.date === t.ymd && (x.store_id === '*' || x.store_id === String(storeId)));
  if (hol) return { open: false, reason: 'holiday', note: hol.note };
  const rows = (cfg.hours || []).filter(r => r.store_id === String(storeId));
  if (!rows.length) return { open: true };
  const today = rows.find(r => r.day === t.dow);
  const yest = rows.find(r => r.day === (t.dow + 6) % 7);
  if (today && !today.closed && today.open_time && today.close_time) {
    if (today.close_time > today.open_time) {
      if (t.hm >= today.open_time && t.hm < today.close_time) return { open: true };
    } else if (t.hm >= today.open_time) {
      return { open: true };
    }
  }
  if (yest && !yest.closed && yest.open_time && yest.close_time && yest.close_time <= yest.open_time && t.hm < yest.close_time) {
    return { open: true };
  }
  return { open: false, reason: 'hours', today };
}

function renderClosedBanner() {
  const el = document.getElementById('closed-banner');
  if (!state.currentStore) { el.hidden = true; return; }
  const st = storeOpenState(state.currentStore.store_id);
  if (st.open) { el.hidden = true; return; }
  let why = 'นอกเวลาทำการ';
  if (st.reason === 'holiday') why = 'วันหยุดร้าน' + (st.note ? ` (${st.note})` : '');
  else if (st.today && st.today.closed) why = 'วันนี้ร้านปิด';
  else if (st.today && st.today.open_time) why = `นอกเวลาทำการ (วันนี้เปิด ${st.today.open_time}–${st.today.close_time})`;
  el.hidden = false;
  el.innerHTML = `🌙 <b>ร้านปิดอยู่ตอนนี้</b> — ${escapeHtml(why)}<br><span class="muted">บันทึกได้ตามปกติ แต่ออเดอร์จะติดป้าย "บันทึกตอนร้านปิด"</span>`;
}

/* ---------------- Save order -> pick courier -> submit ---------------- */
function openCourierModal() {
  const items = Object.values(state.cart);
  if (items.length === 0) {
    showToast('กรุณาเลือกสินค้าก่อน');
    return;
  }
  resetCustomerSection();
  ensureCustomersLoaded();
  renderClosedBanner();
  renderCourierOptions();
  document.getElementById('modal-courier').classList.add('active');
}

/* ---------------- Customer search (inside the checkout popup) ----------------
 * Typing a name/phone that matches a row in the Customers sheet auto-fills
 * address/phone/note (read-only card, "เปลี่ยน" to search again). Typing one
 * that doesn't match offers an optional "+ เพิ่มที่อยู่/เบอร์โทร/หมายเหตุ" - left
 * collapsed, this is just a walk-in order with a name and nothing else saved. */
async function ensureCustomersLoaded() {
  // a flag rather than `if (state.customers.length)`, so a shop that genuinely
  // has no customers yet doesn't re-request the empty list every checkout
  if (state.customersLoaded) return;
  state.customersLoaded = true;
  try {
    const { customers } = await apiGet('getCustomers');
    state.customers = customers || [];
  } catch (err) {
    state.customersLoaded = false; // let the next checkout try again
    console.warn('customers unavailable', err);
  }
}

function resetCustomerSection() {
  state.pendingCustomer = null;
  state.pendingCustomerFields = null;

  const search = document.getElementById('customer-search');
  search.value = '';
  search.disabled = false;

  document.getElementById('customer-suggestions').hidden = true;
  document.getElementById('customer-suggestions').innerHTML = '';
  document.getElementById('customer-picked-card').hidden = true;
  document.getElementById('customer-new-hint').hidden = true;
  document.getElementById('customer-new-fields').hidden = true;
  document.getElementById('customer-new-phone').value = '';
  document.getElementById('customer-new-address').value = '';
  document.getElementById('customer-new-note').value = '';
  document.getElementById('customer-new-save').checked = true;
}

function filterCustomers(query) {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  return state.customers.filter(c =>
    String(c.name || '').toLowerCase().includes(q) ||
    String(c.phone || '').includes(q)
  ).slice(0, 8);
}

function renderCustomerSuggestions() {
  if (state.pendingCustomer) return; // locked onto a picked customer - typing is disabled anyway

  const search = document.getElementById('customer-search');
  const wrap = document.getElementById('customer-suggestions');
  const hint = document.getElementById('customer-new-hint');
  const query = search.value;

  if (!query.trim()) {
    wrap.hidden = true;
    hint.hidden = true;
    return;
  }

  const matches = filterCustomers(query);
  if (matches.length) {
    wrap.hidden = false;
    hint.hidden = true;
    wrap.innerHTML = matches.map(c => `
      <button type="button" class="customer-suggestion-item">
        <span class="cs-name">${escapeHtml(c.name)}</span>
        ${c.phone ? `<span class="cs-phone">${escapeHtml(String(c.phone))}</span>` : ''}
      </button>
    `).join('');
    wrap.querySelectorAll('.customer-suggestion-item').forEach((btn, i) => {
      // mousedown (not click) fires before the input's blur handler hides the list
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        pickCustomer(matches[i]);
      });
    });
  } else {
    wrap.hidden = true;
    wrap.innerHTML = '';
    hint.hidden = false;
  }
}

function pickCustomer(cust) {
  state.pendingCustomer = cust;

  const search = document.getElementById('customer-search');
  search.value = cust.name;
  search.disabled = true;

  document.getElementById('customer-suggestions').hidden = true;
  document.getElementById('customer-new-hint').hidden = true;
  document.getElementById('customer-new-fields').hidden = true;

  const card = document.getElementById('customer-picked-card');
  card.hidden = false;
  document.getElementById('customer-picked-name').textContent = cust.name;

  const phoneEl = document.getElementById('customer-picked-phone');
  phoneEl.textContent = cust.phone ? `โทร: ${cust.phone}` : '';
  phoneEl.hidden = !cust.phone;

  const addrEl = document.getElementById('customer-picked-address');
  addrEl.textContent = cust.address ? `ที่อยู่: ${cust.address}` : '';
  addrEl.hidden = !cust.address;

  const noteEl = document.getElementById('customer-picked-note');
  noteEl.textContent = cust.note ? `หมายเหตุ: ${cust.note}` : '';
  noteEl.hidden = !cust.note;
}

function clearPickedCustomer() {
  state.pendingCustomer = null;
  const search = document.getElementById('customer-search');
  search.disabled = false;
  search.value = '';
  document.getElementById('customer-picked-card').hidden = true;
  search.focus();
}

/** Reads the checkout popup's customer section into the fields submitOrder
 * needs. { valid: false } if the required name is blank - the caller shows
 * a toast and keeps the popup open rather than saving an order with nobody
 * attached to it. */
function readCustomerFormState() {
  const name = document.getElementById('customer-search').value.trim();
  if (!name) return { valid: false };

  if (state.pendingCustomer) {
    const c = state.pendingCustomer;
    return {
      valid: true,
      fields: {
        customer_id: c.customer_id || '',
        customer_name: c.name || name,
        customer_phone: c.phone || '',
        customer_address: c.address || '',
        customer_note: c.note || '',
        save_customer: false, // already in the Customers sheet - nothing new to save
      },
    };
  }

  const fieldsOpen = !document.getElementById('customer-new-fields').hidden;
  return {
    valid: true,
    fields: {
      customer_id: '',
      customer_name: name,
      customer_phone: fieldsOpen ? document.getElementById('customer-new-phone').value.trim() : '',
      customer_address: fieldsOpen ? document.getElementById('customer-new-address').value.trim() : '',
      customer_note: fieldsOpen ? document.getElementById('customer-new-note').value.trim() : '',
      save_customer: fieldsOpen ? document.getElementById('customer-new-save').checked : false,
    },
  };
}

/* The courier is the app user saving the order (their Users.courier_name, or
 * their name). Owner/Admin get a picker to record an order for someone else —
 * the server enforces both rules, this only shows them. No request needed. */
function myCourierName() {
  return state.myCourier || (state.user ? state.user.name : '');
}

function renderCourierOptions() {
  const self = document.getElementById('courier-self');
  const select = document.getElementById('courier-select');
  const chips = document.getElementById('courier-chips');
  chips.hidden = true;
  if (state.storeDevice) {
    // shop tablet: whoever delivers must be picked, every order
    state.pickedCourierId = '';
    select.hidden = true;
    self.hidden = false;
    self.innerHTML = '<span class="muted">ใครเป็นคนส่งออเดอร์นี้? <span class="required-star">*</span></span>';
    chips.hidden = false;
    chips.innerHTML = (state.courierChoices || []).map(c =>
      `<button type="button" class="courier-chip" data-courier-id="${escapeHtml(c.client_id)}">🛵 ${escapeHtml(c.courier)}</button>`).join('')
      || '<div class="muted">ยังไม่มีคนส่งในระบบ</div>';
    return;
  }
  const choices = isOwnerUser() ? (state.courierChoices || []) : [];
  if (!choices.length) {
    self.hidden = false;
    self.innerHTML = `🛵 <b>${escapeHtml(myCourierName() || '-')}</b> <span class="muted">(คุณ)</span>`;
    select.hidden = true;
    return;
  }
  self.hidden = false;
  self.innerHTML = '<span class="muted">บันทึกในชื่อคนส่ง:</span>';
  select.hidden = false;
  const mine = myCourierName();
  const opts = [{ client_id: '', courier: mine + ' (ฉันเอง)' }]
    .concat(choices.filter(c => c.courier !== mine));
  select.innerHTML = opts.map(c => `<option value="${escapeHtml(c.client_id)}">${escapeHtml(c.courier)}</option>`).join('');
}

function confirmOrder() {
  const customerForm = readCustomerFormState();
  if (!customerForm.valid) {
    showToast('กรุณาใส่ชื่อลูกค้าก่อน');
    document.getElementById('customer-search').focus();
    return;
  }
  const select = document.getElementById('courier-select');
  if (state.storeDevice && !state.pickedCourierId) {
    showToast('เลือกคนส่งก่อน');
    return;
  }
  const pickedId = state.storeDevice ? state.pickedCourierId : (select.hidden ? '' : select.value);
  const picked = pickedId ? (state.courierChoices || []).find(c => c.client_id === pickedId) : null;
  state.pendingCourier = picked ? picked.courier : myCourierName();
  state.pendingCourierClientId = pickedId;
  state.pendingCustomerFields = customerForm.fields;
  submitOrder();
}

/** A one-off id for each save attempt. If the connection drops halfway, the
 * retry carries the SAME id, and the backend recognises it and reports the
 * already-saved order instead of writing a second copy. */
function newClientUid() {
  return 'U-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

async function submitOrder(retryPayload) {
  document.getElementById('modal-courier').classList.remove('active');

  const payload = retryPayload || Object.assign({
    store_id: state.currentStore.store_id,
    client_id: state.clientId,
    user_name: state.user ? state.user.name : '',
    items: Object.values(state.cart),
    courier: state.pendingCourier,
    courier_client_id: state.pendingCourierClientId || '',
    client_uid: newClientUid(),
  }, state.pendingCustomerFields || {});
  state.lastSubmit = payload;

  const btn = document.getElementById('btn-save-order');
  const btnLabel = btn.textContent;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner spinner-btn"></span>กำลังบันทึก...';

  try {
    // Saving is the one thing that must not give up early, and retrying is safe
    // because client_uid makes a repeat of the same order a no-op server-side.
    const res = await apiPost('submitOrder', payload, { timeoutMs: 30000, retries: 2 });
    if (res.ok) {
      state.lastSubmit = null;
      applyStockAfter(res.stock_after);
      state.cart = {};
      resetProductQuantities();
      renderSummary();
      showResultModal(true, res, payload);
    } else {
      showResultModal(false, res, payload);
    }
  } catch (err) {
    console.error(err);
    // report what actually went wrong — this used to always claim the phone had
    // no internet, even when the real cause was an Apps Script timeout or error
    showResultModal(false, { error: err.message || 'เชื่อมต่ออินเทอร์เน็ตไม่ได้' }, payload);
  } finally {
    btn.disabled = false;
    btn.textContent = btnLabel;
  }
}

/** Clears the on-screen quantities without tearing the grid down.
 * renderProductGrid() used to be called here, which wipes every tile and builds
 * them again from scratch — forcing the browser to re-decode all nine product
 * photos immediately after a save. Only the numbers change when a cart is
 * emptied, so only the numbers are touched. */
/** Keeps the phone's copy of the stock numbers in step with what the server
 * just deducted, so the next order's warning isn't based on stale numbers. */
function applyStockAfter(stockAfter) {
  if (!stockAfter) return;
  Object.keys(stockAfter).forEach(id => {
    Object.values(state.inventoryByStore).forEach(list => {
      (list || []).forEach(it => { if (String(it.item_id) === id) it.stock_qty = stockAfter[id]; });
    });
  });
  refreshStockLabels();
}

function resetProductQuantities() {
  document.querySelectorAll('.product-box').forEach(box => {
    box.classList.remove('selected');
    const badge = box.querySelector('.product-qty-badge');
    if (badge) badge.textContent = '0';
  });
  document.querySelectorAll('.stepper-qty').forEach(el => (el.textContent = '0'));
}

/* ---------------- Save result modal ----------------
 * Replaces the old toast-only feedback: a save is never ambiguous again — it
 * either shows a green tick with the order id/total that landed in the sheet,
 * or a red cross with a retry button that re-sends the SAME order (no
 * duplicate risk, see newClientUid / client_uid in Code.gs). */
function showResultModal(ok, res, payload) {
  const modal = document.getElementById('modal-result');
  const icon = document.getElementById('result-icon');
  const title = document.getElementById('result-title');
  const sub = document.getElementById('result-sub');
  const detail = document.getElementById('result-detail');
  const retryBtn = document.getElementById('btn-result-retry');

  icon.textContent = ok ? '✓' : '✕';
  icon.className = 'result-icon ' + (ok ? 'ok' : 'fail');
  retryBtn.hidden = ok;

  if (ok) {
    title.textContent = res.duplicate ? 'ออเดอร์นี้บันทึกไว้แล้ว' : 'บันทึกออเดอร์สำเร็จ';
    sub.textContent = res.duplicate
      ? 'ระบบตรวจพบว่าออเดอร์เดิมเข้าชีตไปเรียบร้อยแล้ว จึงไม่บันทึกซ้ำ'
      : 'ข้อมูลเข้า Google Sheet เรียบร้อยแล้ว';
    const customerName = res.customer_name || payload.customer_name || '';
    const flags = [];
    if (res.after_hours) flags.push('<div class="order-flag flag-closed">🌙 บันทึกตอนร้านปิด</div>');
    if (res.outsourced_items && res.outsourced_items.length) {
      flags.push(`<div class="order-flag flag-outsourced">🛒 ซื้อจากร้านอื่น: ${escapeHtml(res.outsourced_items.join(', '))}</div>`);
    }
    detail.innerHTML = flags.join('') + `
      ${customerName ? `<div class="result-line"><span>ลูกค้า</span><b>${escapeHtml(customerName)}</b></div>` : ''}
      <div class="result-line"><span>ยอดรวม</span><b>${res.total} บาท</b></div>
      <div class="result-line"><span>คนส่ง</span><b>${escapeHtml(res.courier || payload.courier || '-')}</b></div>
      <div class="result-line"><span>เวลา</span><b>${escapeHtml(res.timestamp || nowLocalString())}</b></div>
      <div class="result-line"><span>เลขที่</span><b>${escapeHtml(String(res.order_id || '-'))}</b></div>
    `;
  } else {
    title.textContent = 'บันทึกไม่สำเร็จ';
    sub.textContent = 'ออเดอร์ยังไม่เข้าชีต ของในตะกร้ายังอยู่ครบ กดลองอีกครั้งได้เลย';
    detail.innerHTML = `<div class="result-error">${escapeHtml(String(res.error || 'ไม่ทราบสาเหตุ'))}</div>`;
  }
  modal.classList.add('active');
}

function closeResultModal() {
  document.getElementById('modal-result').classList.remove('active');
}

function nowLocalString() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

/* ================================================================
 *  ORDER HISTORY (Page C)
 *  Read-only view of what actually got saved into Orders_<store_id>,
 *  so there's never a reason to open Google Sheets on the phone just to
 *  confirm a save. Cancelling an order marks it "ยกเลิก" in the sheet —
 *  the row is never deleted, and a cancelled order stops counting toward
 *  the courier commission.
 * ================================================================ */
async function openHistory() {
  rememberBack();
  if (!state.currentStore) return;
  document.getElementById('history-store-name').textContent = 'ประวัติ · ' + state.currentStore.name;
  showPage('page-history');
  loadOrders();
}

async function loadOrders() {
  const listEl = document.getElementById('history-list');
  listEl.innerHTML = loadingHtml('กำลังโหลดออเดอร์...');
  document.getElementById('history-stats').innerHTML = '';
  try {
    const res = await apiGet('getOrders', { store_id: state.currentStore.store_id, limit: 100 });
    if (!res.ok) throw new Error(res.error || 'load failed');
    state.orders = res.orders || [];
    renderHistory();
  } catch (err) {
    console.error(err);
    listEl.innerHTML = '<div class="history-empty">โหลดประวัติไม่สำเร็จ — ตรวจสอบการเชื่อมต่อแล้วกด ⟳ อีกครั้ง</div>';
  }
}

function visibleOrders() {
  if (state.historyScope === 'mine') {
    return state.orders.filter(o => String(o.client_id) === String(state.clientId));
  }
  return state.orders;
}

function isVoided(order) {
  return String(order.status || '').trim() === 'ยกเลิก';
}

function renderHistory() {
  const listEl = document.getElementById('history-list');
  const statsEl = document.getElementById('history-stats');
  const orders = visibleOrders();

  const today = nowLocalString().slice(0, 10);
  const todayOrders = orders.filter(o => String(o.timestamp || '').slice(0, 10) === today && !isVoided(o));
  const todayTotal = todayOrders.reduce((s, o) => s + Number(o.total || 0), 0);
  statsEl.innerHTML = `
    <div class="history-stat"><span>ออเดอร์วันนี้</span><b>${todayOrders.length} รายการ</b></div>
    <div class="history-stat"><span>ยอดรวมวันนี้</span><b>${todayTotal.toLocaleString('th-TH')} บาท</b></div>
  `;

  if (!orders.length) {
    listEl.innerHTML = '<div class="history-empty">ยังไม่มีออเดอร์</div>';
    return;
  }

  let html = '';
  let lastDate = '';
  orders.forEach(o => {
    const ts = String(o.timestamp || '');
    const date = ts.slice(0, 10);
    const time = ts.slice(11, 16);
    if (date !== lastDate) {
      lastDate = date;
      html += `<div class="history-date">${escapeHtml(date === today ? 'วันนี้ · ' + date : date)}</div>`;
    }

    const voided = isVoided(o);
    const lines = (o.items || []).map(it => `
      <div class="history-item-line">
        <span>${escapeHtml(it.item_name)} x${escapeHtml(String(it.qty))}</span>
        <span>${escapeHtml(String(it.line_total !== undefined ? it.line_total : (Number(it.price || 0) * Number(it.qty || 0))))}.-</span>
      </div>`).join('') || '<div class="history-item-line"><span>ไม่มีรายละเอียดสินค้า</span></div>';

    html += `
      <div class="history-card${voided ? ' voided' : ''}" data-order-id="${escapeHtml(String(o.order_id))}">
        <div class="history-card-head">
          <span class="history-time">${escapeHtml(time)}</span>
          <span class="history-badge${voided ? ' void' : ''}">${escapeHtml(voided ? 'ยกเลิกแล้ว' : 'บันทึกแล้ว')}</span>
          <span class="history-total">${Number(o.total || 0).toLocaleString('th-TH')}.-</span>
        </div>
        <div class="history-meta">${escapeHtml(o.user_name || '-')} · ส่งโดย ${escapeHtml(o.courier || '-')}${o.customer_name ? ` · ลูกค้า ${escapeHtml(o.customer_name)}` : ''}</div>
        ${o.after_hours || o.outsourced ? `<div class="history-flags">
          ${o.after_hours ? '<span class="order-flag flag-closed">🌙 บันทึกตอนร้านปิด</span>' : ''}
          ${o.outsourced ? `<span class="order-flag flag-outsourced">🛒 ซื้อจากร้านอื่น: ${escapeHtml(o.outsourced)}</span>` : ''}
        </div>` : ''}
        <div class="history-summary">${escapeHtml(o.item_summary || '')}</div>
        <div class="history-detail" hidden>
          ${lines}
          <div class="history-order-id">เลขที่ ${escapeHtml(String(o.order_id))}</div>
          ${voided ? '' : `<button class="history-void-btn" data-void="${escapeHtml(String(o.order_id))}">ยกเลิกออเดอร์นี้</button>`}
        </div>
      </div>`;
  });

  listEl.innerHTML = html;
}

async function voidOrder(orderId) {
  const ok = confirm('ยืนยันยกเลิกออเดอร์นี้?\nแถวในชีตจะไม่ถูกลบ แต่จะถูกทำเครื่องหมายว่า "ยกเลิก" และไม่ถูกนับเป็นยอดขาย/ค่าส่งอีก');
  if (!ok) return;
  showToast('กำลังยกเลิก...');
  try {
    const res = await apiPost('voidOrder', { store_id: state.currentStore.store_id, order_id: orderId });
    if (res.ok) {
      showToast('ยกเลิกออเดอร์แล้ว (คืนสต็อกให้แล้ว)');
      loadOrders();
      loadCourierEarnings({ force: true }); // a voided order drops out of the totals
    } else {
      showToast('ยกเลิกไม่สำเร็จ: ' + res.error);
    }
  } catch (err) {
    console.error(err);
    showToast('ยกเลิกไม่สำเร็จ ตรวจสอบการเชื่อมต่อ');
  }
}

/* ---------------- Event bindings ---------------- */
function bindEvents() {
  document.getElementById('btn-confirm-name').addEventListener('click', confirmNewUser);

  // tablet layout: brand tabs, − / + / ✕ in the bill, courier buttons, PIN lock
  document.getElementById('category-tabs').addEventListener('click', e => {
    const b = e.target.closest('[data-cat]');
    if (b) setCategory(b.dataset.cat);
  });
  document.getElementById('summary-lines').addEventListener('click', e => {
    const b = e.target.closest('[data-sum]');
    if (!b) return;
    const id = b.dataset.id;
    if (b.dataset.sum === 'inc') changeQty(id, 1);
    else if (b.dataset.sum === 'dec') changeQty(id, -1);
    else if (b.dataset.sum === 'del') changeQty(id, -((state.cart[id] && state.cart[id].qty) || 0));
  });
  document.getElementById('courier-chips').addEventListener('click', e => {
    const b = e.target.closest('[data-courier-id]');
    if (!b) return;
    state.pickedCourierId = b.dataset.courierId;
    document.querySelectorAll('#courier-chips .courier-chip').forEach(c => c.classList.toggle('active', c === b));
  });
  document.getElementById('courier-earnings').addEventListener('click', async e => {
    if (!e.target.closest('[data-unlock-earnings]')) return;
    if (await ensureOwner('ใส่ PIN เพื่อดูค่าส่งของคนส่ง')) loadCourierEarnings({ force: true });
  });
  document.getElementById('btn-store-pick-close').addEventListener('click', closeStorePick);
  document.getElementById('modal-store-pick').addEventListener('click', e => {
    if (e.target.id === 'modal-store-pick') closeStorePick(); // tap outside the box
  });

  // courier earnings panel - "จ่ายแล้ว/รีเซ็ต" buttons (delegated since the
  // panel's content is re-rendered each time earnings load)
  document.getElementById('courier-earnings-lines').addEventListener('click', (e) => {
    const btn = e.target.closest('.courier-reset-btn');
    if (btn) resetCourierEarnings(btn.dataset.courier);
  });

  // avatar picker inside the "new user" welcome modal
  document.getElementById('avatar-picker-new').addEventListener('click', () => {
    document.getElementById('input-avatar-new').click();
  });
  document.getElementById('input-avatar-new').addEventListener('change', (e) => {
    handleNewAvatarChosen(e.target.files[0]);
  });

  // tap the profile avatar on the store-picker page anytime to change it
  document.getElementById('profile-avatar').addEventListener('click', () => {
    document.getElementById('input-avatar-existing').click();
  });
  document.getElementById('input-avatar-existing').addEventListener('change', (e) => {
    handleExistingAvatarChosen(e.target.files[0]);
  });

  document.getElementById('btn-back').addEventListener('click', () => {
    showPage('page-login');
    // the earnings panel lives on this page, so refresh it on the way in rather
    // than after every save (throttled inside loadCourierEarnings)
    loadCourierEarnings();
  });

  document.getElementById('product-grid').addEventListener('click', (e) => {
    const stepBtn = e.target.closest('.stepper-btn');
    if (stepBtn) {
      const id = stepBtn.dataset.id;
      changeQty(id, stepBtn.dataset.action === 'inc' ? 1 : -1);
      return;
    }
    const box = e.target.closest('.product-box');
    if (box) {
      changeQty(box.dataset.id, 1);
    }
  });

  // ----- order history -----
  document.getElementById('btn-history').addEventListener('click', openHistory);
  document.getElementById('btn-history-back').addEventListener('click', goBack);
  document.getElementById('btn-history-refresh').addEventListener('click', loadOrders);

  document.querySelector('.history-toggle').addEventListener('click', (e) => {
    const tab = e.target.closest('.history-tab');
    if (!tab) return;
    state.historyScope = tab.dataset.scope;
    document.querySelectorAll('.history-tab').forEach(t => t.classList.toggle('active', t === tab));
    renderHistory();
  });

  document.getElementById('history-list').addEventListener('click', (e) => {
    const voidBtn = e.target.closest('.history-void-btn');
    if (voidBtn) {
      voidOrder(voidBtn.dataset.void);
      return;
    }
    const card = e.target.closest('.history-card');
    if (card) {
      const detail = card.querySelector('.history-detail');
      detail.hidden = !detail.hidden;
      card.classList.toggle('open', !detail.hidden);
    }
  });

  // ----- save result modal -----
  document.getElementById('btn-result-close').addEventListener('click', closeResultModal);
  document.getElementById('btn-result-history').addEventListener('click', () => {
    closeResultModal();
    openHistory();
  });
  document.getElementById('btn-result-retry').addEventListener('click', () => {
    closeResultModal();
    if (state.lastSubmit) submitOrder(state.lastSubmit);
  });

  document.getElementById('btn-save-order').addEventListener('click', openCourierModal);
  document.getElementById('btn-cancel-courier').addEventListener('click', () => {
    document.getElementById('modal-courier').classList.remove('active');
  });

  // ----- customer section inside the checkout popup -----
  document.getElementById('customer-search').addEventListener('input', renderCustomerSuggestions);
  document.getElementById('customer-search').addEventListener('blur', () => {
    // delay so a suggestion's mousedown still registers before the list hides
    setTimeout(() => { document.getElementById('customer-suggestions').hidden = true; }, 150);
  });
  document.getElementById('btn-customer-clear').addEventListener('click', clearPickedCustomer);
  document.getElementById('btn-toggle-newcustomer').addEventListener('click', () => {
    const fields = document.getElementById('customer-new-fields');
    fields.hidden = !fields.hidden;
  });

  bindDrawerAndDamage();
}


/* ================================================================
 *  SIDE DRAWER MENU
 *  One menu reachable from every page (☰). The old buttons (←, 🧾,
 *  📊) stay where they were, so nobody has to relearn anything.
 * ================================================================ */
function isOwnerUser() {
  const perm = String((state.user && state.user.permission) || '').trim().toLowerCase();
  return perm === 'owner' || perm === 'admin'; // same rule as isOwner_ in Code.gs
}

/* ---------------- Owner PIN (shop tablet) ----------------
 * The tablet (permission "Store") gets owner powers only for 5 minutes after
 * the owner types the PIN. The server checks the PIN and hands back a token;
 * the token is what every owner request carries (the PIN never is stored).
 * sessionStorage, namespaced by environment, so dashboard.html in the same tab
 * picks it up and it is gone when the tab closes. */
const PIN_KEY = 'pos_pin_' + ((window.POS_CONFIG && POS_CONFIG.ENV) || 'x');
function pinToken() {
  try {
    const p = JSON.parse(sessionStorage.getItem(PIN_KEY) || 'null');
    return p && p.exp > Date.now() ? p.token : '';
  } catch (e) { return ''; }
}
function clearPin() { try { sessionStorage.removeItem(PIN_KEY); } catch (e) { /* ignore */ } }
// auto-lock: when the 5 minutes are up, put the 🔒 back and hide the courier money again
setInterval(() => {
  if (!state.storeDevice) return;
  let p = null;
  try { p = JSON.parse(sessionStorage.getItem(PIN_KEY) || 'null'); } catch (e) { /* ignore */ }
  if (!p || p.exp > Date.now()) return;
  clearPin();
  updateDrawer();
  if (!document.getElementById('courier-earnings').hidden) renderEarningsLocked();
  document.getElementById('modal-earning').classList.remove('active');
}, 5000);
function hasOwnerRights() { return isOwnerUser() || (state.storeDevice && !!pinToken()); }

/** Resolves true when the user may do an owner thing right now (asks for the PIN on the tablet). */
async function ensureOwner(why) {
  if (isOwnerUser()) return true;
  if (!state.storeDevice) { showToast('เฉพาะเจ้าของร้านเท่านั้น'); return false; }
  if (pinToken()) return true;
  return askPin(why);
}

function askPin(why) {
  return new Promise(resolve => {
    const modal = document.getElementById('modal-pin');
    let digits = '';
    let busy = false;
    const dots = () => document.querySelectorAll('#pin-dots i').forEach((d, i) => d.classList.toggle('on', i < digits.length));
    const msg = t => { document.getElementById('pin-msg').textContent = t || ''; };
    document.getElementById('pin-sub').textContent = why || 'ส่วนนี้สำหรับเจ้าของร้านเท่านั้น';
    msg(''); dots();
    const done = ok => { modal.classList.remove('active'); pad.onclick = null; cancel.onclick = null; document.removeEventListener('keydown', onKey); resolve(ok); };
    const submit = async () => {
      if (busy || digits.length < 4) { if (digits.length < 4) msg('PIN อย่างน้อย 4 หลัก'); return; }
      busy = true; msg('กำลังตรวจ...');
      try {
        const res = await apiPost('verifyOwnerPin', { client_id: state.clientId, pin: digits }, { timeoutMs: 25000, retries: 1 });
        if (res.ok && res.pin_token) {
          sessionStorage.setItem(PIN_KEY, JSON.stringify({ token: res.pin_token, exp: Date.now() + (res.expires_in || 300) * 1000 - 5000 }));
          updateDrawer();
          done(true);
        } else if (res.ok && res.owner) { done(true); }
        else { digits = ''; dots(); msg(res.error || 'PIN ไม่ถูกต้อง'); modal.querySelector('.pin-box').classList.add('shake'); setTimeout(() => modal.querySelector('.pin-box').classList.remove('shake'), 400); }
      } catch (err) { msg('ตรวจ PIN ไม่สำเร็จ: ' + (err.message || err)); }
      busy = false;
    };
    const key = k => {
      if (k === 'del') digits = digits.slice(0, -1);
      else if (k === 'ok') { submit(); return; }
      else if (/^\d$/.test(k) && digits.length < 6) digits += k;
      msg(''); dots();
      if (digits.length === 6) submit();
    };
    const pad = document.getElementById('pin-pad');
    const cancel = document.getElementById('btn-pin-cancel');
    const onKey = e => {
      if (/^\d$/.test(e.key)) key(e.key);
      else if (e.key === 'Backspace') key('del');
      else if (e.key === 'Enter') key('ok');
      else if (e.key === 'Escape') done(false);
    };
    pad.onclick = e => { const b = e.target.closest('[data-k]'); if (b) key(b.dataset.k); };
    cancel.onclick = () => done(false);
    document.addEventListener('keydown', onKey);
    modal.classList.add('active');
  });
}

function updateDrawer() {
  const nameEl = document.getElementById('drawer-name');
  if (!nameEl) return;
  nameEl.textContent = state.user ? state.user.name : '-';
  document.getElementById('drawer-store').textContent = state.currentStore ? '🏪 ' + state.currentStore.name : 'ยังไม่ได้เลือกร้าน';
  const av = document.getElementById('drawer-avatar');
  av.style.backgroundImage = state.user && state.user.avatar_url ? `url("${state.user.avatar_url}")` : '';
  // owner items: always for Owner/Admin; on the shop tablet too, behind the PIN (🔒)
  document.querySelectorAll('[data-owner-only]').forEach(el => {
    el.hidden = !(isOwnerUser() || state.storeDevice);
    el.classList.toggle('locked', !!state.storeDevice && !pinToken());
  });
  const current = (document.querySelector('.page.active') || {}).id;
  const pageOf = { stores: 'page-login', order: 'page-order', history: 'page-history', damage: 'page-damage', 'damage-report': 'page-damage-report' };
  document.querySelectorAll('.drawer-nav [data-nav]').forEach(b => b.classList.toggle('current', pageOf[b.dataset.nav] === current));
}

function openDrawer() {
  updateDrawer();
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

function requireStore() {
  if (state.currentStore) return true;
  showToast('เลือกร้านก่อน');
  showPage('page-login');
  return false;
}

const NAV_LABEL = { order: 'บันทึกออเดอร์', history: 'ดูประวัติออเดอร์', damage: 'แจ้งสินค้าเสียหาย', 'damage-report': 'ดูรายงานสินค้าเสียหาย' };

/** No store chosen yet: ask which one in a popup, then carry on to `target`. */
function askStoreThen(target) {
  if (!state.stores || !state.stores.length) { requireStore(); return; }
  document.getElementById('store-pick-sub').textContent = `ต้องการ${NAV_LABEL[target] || ''}ของร้านไหน?`;
  const grid = document.getElementById('store-pick-grid');
  grid.innerHTML = '';
  state.stores.forEach(store => {
    const tile = document.createElement('button');
    tile.type = 'button';
    tile.className = 'store-tile';
    const logoStyle = store.logo_url
      ? `background-image:url('${optimizedImageUrl(store.logo_url)}')`
      : `background:${store.color || '#8B7FD6'}`;
    tile.innerHTML = `
      <div class="store-logo" style="${logoStyle}">${store.logo_url ? '' : escapeHtml(store.logo_emoji || '')}</div>
      <div class="store-name">${escapeHtml(store.name)}</div>`;
    tile.addEventListener('click', async () => {
      closeStorePick();
      await openStore(store, { stay: target !== 'order' });
      navTo(target);
    });
    grid.appendChild(tile);
  });
  document.getElementById('modal-store-pick').classList.add('active');
}

function closeStorePick() {
  document.getElementById('modal-store-pick').classList.remove('active');
}

function navTo(target) {
  closeDrawer();
  if (target === 'stores') { showPage('page-login'); loadCourierEarnings(); return; }
  if (target === 'dashboard') {
    ensureOwner('ใส่ PIN เพื่อเข้า Dashboard').then(ok => { if (ok) window.location.href = 'dashboard.html'; });
    return;
  }
  if (target === 'back') { goBack(); return; }
  if (!state.currentStore) { askStoreThen(target); return; }
  if (target === 'order') showPage('page-order');
  else if (target === 'history') openHistory();
  else if (target === 'damage') openDamage();
  else if (target === 'damage-report') openDamageReport();
  window.scrollTo(0, 0);
}

/* ================================================================
 *  REPORT DAMAGED GOODS (staff)
 *  Picks items in PACKS. "x3" sets are left out on purpose: a broken
 *  set is reported as its single packs. Nothing touches stock until
 *  the owner approves the report in the dashboard.
 * ================================================================ */
const DAMAGE_REASONS = ['แตก / รั่ว', 'หมดอายุ', 'บุบ / ฉลากเสีย', 'หาย', 'อื่นๆ'];
state.damageCart = {};     // item_id -> qty
state.damageReasons = []; // several can be ticked
state.damagePhoto = null;  // { base64, mime, dataUrl }
state.lastDamageSubmit = null;
state.damageReports = [];
state.damageScope = 'all';
state.damagePhotoCache = {}; // report_id -> data URI

function damageItems() {
  const byId = {};
  state.inventory.forEach(i => (byId[String(i.item_id)] = i));
  return state.inventory.filter(i => {
    const link = String(i.stock_item_id || '').trim();
    return !(link && link !== String(i.item_id) && byId[link]); // hide "x3" sets
  });
}

function openDamage() {
  rememberBack();
  document.getElementById('damage-store-name').textContent = 'แจ้งเสียหาย · ' + state.currentStore.name;
  showPage('page-damage');
  renderDamageGrid();
  renderDamageReasons();
  renderDamageSummary();
}

function renderDamageGrid() {
  const grid = document.getElementById('damage-grid');
  grid.innerHTML = damageItems().map(item => {
    const qty = state.damageCart[item.item_id] || 0;
    const boxStyle = item.image_url ? ` style="background-image:url('${optimizedImageUrl(item.image_url)}')"` : '';
    return `
      <div class="product-tile">
        <div class="product-box${qty ? ' selected' : ''}" data-dmg-id="${escapeHtml(item.item_id)}"${boxStyle}>
          <div class="product-qty-badge">${qty}</div>
        </div>
        <div class="product-name">${escapeHtml(item.item_name)}</div>
        <div class="product-stepper">
          <button class="stepper-btn" data-dmg-action="dec" data-dmg-id="${escapeHtml(item.item_id)}">−</button>
          <span class="stepper-qty">${qty}</span>
          <button class="stepper-btn" data-dmg-action="inc" data-dmg-id="${escapeHtml(item.item_id)}">+</button>
        </div>
      </div>`;
  }).join('') || '<div class="history-empty">ร้านนี้ยังไม่มีสินค้า</div>';
}

function changeDamageQty(itemId, delta) {
  const next = Math.max(0, (state.damageCart[itemId] || 0) + delta);
  if (next) state.damageCart[itemId] = next; else delete state.damageCart[itemId];
  const tile = document.querySelector(`.product-box[data-dmg-id="${CSS.escape(itemId)}"]`);
  if (tile) {
    tile.classList.toggle('selected', next > 0);
    tile.querySelector('.product-qty-badge').textContent = next;
    tile.closest('.product-tile').querySelector('.stepper-qty').textContent = next;
  }
  renderDamageSummary();
}

function renderDamageReasons() {
  document.getElementById('damage-reasons').innerHTML = DAMAGE_REASONS.map(r =>
    `<button type="button" class="reason-chip${state.damageReasons.includes(r) ? ' active' : ''}" aria-pressed="${state.damageReasons.includes(r)}" data-reason="${escapeHtml(r)}">${state.damageReasons.includes(r) ? '✓ ' : ''}${escapeHtml(r)}</button>`).join('');
}

function renderDamageSummary() {
  const el = document.getElementById('damage-summary');
  const ids = Object.keys(state.damageCart);
  if (!ids.length) {
    el.innerHTML = '<div class="summary-empty">ยังไม่ได้เลือกสินค้า</div>';
    return;
  }
  el.innerHTML = ids.map(id => {
    const it = state.inventory.find(i => String(i.item_id) === id) || { item_name: id };
    return `<div class="summary-line"><span class="summary-line-name">${escapeHtml(it.item_name)}</span><span class="summary-line-amt">${state.damageCart[id]} แพ็ค</span></div>`;
  }).join('');
}

/** Phone photos are several MB; a sheet cell holds ~50,000 characters. Shrink
 *  until the base64 fits comfortably (still sharp enough to see a crack). */
async function prepareDamagePhoto(file) {
  const steps = [[720, 0.6], [560, 0.55], [440, 0.5], [340, 0.45]];
  let out = null;
  for (const [dim, q] of steps) {
    out = await resizeImageFile(file, dim, q);
    if (out.base64.length < 45000) break;
  }
  if (!out || out.base64.length >= 45000) throw new Error('รูปใหญ่เกินไป');
  out.dataUrl = `data:${out.mime};base64,${out.base64}`;
  return out;
}

async function handleDamagePhoto(file) {
  if (!file) return;
  try {
    state.damagePhoto = await prepareDamagePhoto(file);
    document.getElementById('damage-photo-img').src = state.damagePhoto.dataUrl;
    document.getElementById('damage-photo-preview').hidden = false;
    document.getElementById('btn-damage-photo').textContent = '📷 เปลี่ยนรูป';
  } catch (err) {
    showToast('ใช้รูปนี้ไม่ได้ ลองถ่ายใหม่');
  }
}

function clearDamagePhoto() {
  state.damagePhoto = null;
  document.getElementById('input-damage-photo').value = '';
  document.getElementById('damage-photo-preview').hidden = true;
  document.getElementById('btn-damage-photo').textContent = '📷 ถ่ายรูป / เลือกรูป';
}

function resetDamageForm() {
  state.damageCart = {};
  state.damageReasons = [];
  document.getElementById('damage-note').value = '';
  clearDamagePhoto();
  renderDamageGrid();
  renderDamageReasons();
  renderDamageSummary();
}

async function submitDamage(retryPayload) {
  let payload = retryPayload;
  if (!payload) {
    const items = Object.keys(state.damageCart).map(id => ({ item_id: id, qty: state.damageCart[id] }));
    if (!items.length) { showToast('เลือกสินค้าที่เสียหายก่อน'); return; }
    if (!state.damageReasons.length) { showToast('เลือกสาเหตุอย่างน้อย 1 อย่าง'); return; }
    payload = {
      store_id: state.currentStore.store_id,
      client_id: state.clientId,
      items,
      reasons: state.damageReasons.slice(),
      reason: state.damageReasons.join(', '),
      note: document.getElementById('damage-note').value.trim(),
      client_uid: newClientUid(), // retry with the same uid can never save twice
    };
    if (state.damagePhoto) {
      payload.photo_base64 = state.damagePhoto.base64;
      payload.photo_mime = state.damagePhoto.mime;
    }
  }
  state.lastDamageSubmit = payload;

  const btn = document.getElementById('btn-damage-submit');
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner spinner-btn"></span>กำลังส่ง...';
  try {
    const res = await apiPost('reportDamage', payload, { timeoutMs: 40000, retries: 2 });
    if (!res.ok) throw new Error(res.error || 'ส่งไม่สำเร็จ');
    state.lastDamageSubmit = null;
    resetDamageForm();
    showDamageResult(true, res, payload);
  } catch (err) {
    showDamageResult(false, { error: err.message || String(err) }, payload);
  } finally {
    btn.disabled = false;
    btn.textContent = 'ส่งรายงานสินค้าเสียหาย';
  }
}

function showDamageResult(ok, res, payload) {
  const icon = document.getElementById('damage-result-icon');
  icon.textContent = ok ? '✓' : '✕';
  icon.className = 'result-icon ' + (ok ? 'ok' : 'fail');
  document.getElementById('damage-result-title').textContent = ok ? (res.duplicate ? 'รายงานนี้ส่งไปแล้ว' : 'ส่งรายงานแล้ว') : 'ส่งไม่สำเร็จ';
  document.getElementById('damage-result-sub').textContent = ok
    ? 'รอเจ้าของร้านตรวจและยืนยัน (ยังไม่ตัดสต็อก)'
    : 'ข้อมูลที่กรอกยังอยู่ครบ กดลองอีกครั้งได้เลย ไม่ส่งซ้ำ';
  const lines = (payload.items || []).map(it => {
    const inv = state.inventory.find(i => String(i.item_id) === String(it.item_id)) || { item_name: it.item_id };
    return `<div class="result-line"><span>${escapeHtml(inv.item_name)}</span><b>${it.qty} แพ็ค</b></div>`;
  }).join('');
  document.getElementById('damage-result-detail').innerHTML = ok
    ? `${lines}<div class="result-line"><span>สาเหตุ</span><b>${escapeHtml(payload.reason)}</b></div>${payload.photo_base64 ? '<div class="result-line"><span>รูป</span><b>แนบแล้ว</b></div>' : ''}`
    : `<div class="result-error">${escapeHtml(String(res.error || 'ไม่ทราบสาเหตุ'))}</div>`;
  document.getElementById('btn-damage-result-retry').hidden = ok;
  document.getElementById('modal-damage-result').classList.add('active');
}

/* ================================================================
 *  DAMAGED GOODS REPORT (list)
 * ================================================================ */
function openDamageReport() {
  rememberBack();
  document.getElementById('damage-report-store-name').textContent = 'รายงานเสียหาย · ' + state.currentStore.name;
  showPage('page-damage-report');
  loadDamageReports();
}

async function loadDamageReports() {
  const list = document.getElementById('damage-list');
  list.innerHTML = loadingHtml('กำลังโหลดรายงาน...');
  document.getElementById('damage-stats').innerHTML = '';
  try {
    const res = await apiGet('getDamageReports', { client_id: state.clientId, store_id: state.currentStore.store_id });
    if (!res.ok) throw new Error(res.error || 'load failed');
    state.damageReports = res.reports || [];
    renderDamageReports();
  } catch (err) {
    list.innerHTML = '<div class="history-empty">โหลดรายงานไม่สำเร็จ — กด ⟳ อีกครั้ง</div>';
  }
}

const DAMAGE_STATUS = {
  'รอตรวจ': { cls: 'pending', label: '⏳ รอตรวจ' },
  'บันทึกแล้ว': { cls: 'ok', label: '✓ ยืนยันแล้ว' },
  'ไม่อนุมัติ': { cls: 'void', label: '✕ ไม่อนุมัติ' },
  'ยกเลิก': { cls: 'void', label: '✕ ยกเลิก' },
};

function renderDamageReports() {
  const listEl = document.getElementById('damage-list');
  const rows = state.damageReports.filter(r => state.damageScope === 'all' || r.mine);
  const counted = rows.filter(r => r.status === 'รอตรวจ' || r.status === 'บันทึกแล้ว');
  const today = bangkokNow().ymd;
  const sum = list => list.reduce((s, r) => s + Number(r.qty || 0), 0);
  const pending = rows.filter(r => r.status === 'รอตรวจ').length;
  document.getElementById('damage-stats').innerHTML = `
    <div class="history-stat"><span>วันนี้</span><b>${sum(counted.filter(r => r.timestamp.slice(0, 10) === today))} แพ็ค</b></div>
    <div class="history-stat"><span>30 วัน</span><b>${sum(counted)} แพ็ค</b></div>
    <div class="history-stat"><span>รอตรวจ</span><b>${pending} รายการ</b></div>`;

  if (!rows.length) {
    listEl.innerHTML = `<div class="history-empty">${state.damageScope === 'mine' ? 'คุณยังไม่เคยแจ้งในร้านนี้ (30 วัน)' : 'ยังไม่มีรายงานใน 30 วันที่ผ่านมา'}</div>`;
    return;
  }

  // one card per report (a report can hold several items)
  const groups = [];
  const byKey = {};
  rows.forEach(r => {
    const key = r.report_id || r.damage_id;
    if (!byKey[key]) { byKey[key] = { key, first: r, lines: [] }; groups.push(byKey[key]); }
    byKey[key].lines.push(r);
  });

  let html = '';
  let lastDate = '';
  groups.forEach(g => {
    const r = g.first;
    const date = r.timestamp.slice(0, 10);
    if (date !== lastDate) {
      lastDate = date;
      html += `<div class="history-date">${escapeHtml(date === today ? 'วันนี้ · ' + date : date)}</div>`;
    }
    const lines = g.lines.map(l => {
      const st = DAMAGE_STATUS[l.status] || { cls: 'pending', label: l.status };
      return `<div class="damage-line"><span>${escapeHtml(l.item_name)} × ${escapeHtml(String(l.qty))}</span><span class="damage-status ${st.cls}">${escapeHtml(st.label)}</span></div>`;
    }).join('');
    html += `
      <div class="history-card damage-card">
        <div class="history-card-head">
          <span class="history-time">${escapeHtml(r.timestamp.slice(11, 16))}</span>
          <span class="damage-reason">${escapeHtml(r.reason || '')}</span>
          ${g.lines.some(l => l.has_photo) ? `<button class="damage-photo-btn" data-photo="${escapeHtml(r.damage_id)}" data-report="${escapeHtml(g.key)}">📷 รูป</button>` : ''}
        </div>
        <div class="history-meta">แจ้งโดย ${escapeHtml(r.user_name || '-')}${r.mine ? ' (คุณ)' : ''}${r.note ? ' · ' + escapeHtml(r.note) : ''}</div>
        ${lines}
      </div>`;
  });
  listEl.innerHTML = html;
}

async function showDamagePhoto(damageId, reportKey) {
  const modal = document.getElementById('modal-photo');
  const img = document.getElementById('photo-view');
  const status = document.getElementById('photo-view-status');
  img.removeAttribute('src');
  status.innerHTML = '<span class="loading-row"><span class="spinner"></span>กำลังโหลดรูป...</span>';
  modal.classList.add('active');
  try {
    let uri = state.damagePhotoCache[reportKey];
    if (!uri) {
      const res = await apiGet('getDamagePhoto', { client_id: state.clientId, damage_id: damageId });
      if (!res.ok) throw new Error(res.error);
      uri = state.damagePhotoCache[reportKey] = res.photo;
    }
    img.src = uri;
    status.textContent = '';
  } catch (err) {
    status.textContent = 'โหลดรูปไม่สำเร็จ';
  }
}

function bindDrawerAndDamage() {
  document.querySelectorAll('[data-open-drawer]').forEach(b => b.addEventListener('click', openDrawer));
  document.getElementById('drawer-overlay').addEventListener('click', closeDrawer);
  document.getElementById('btn-drawer-close').addEventListener('click', closeDrawer);
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeDrawer(); });
  document.addEventListener('click', e => {
    const nav = e.target.closest('[data-nav]');
    if (nav) navTo(nav.dataset.nav);
  });
  // swipe the drawer to the left to close it
  const drawer = document.getElementById('drawer');
  let startX = null;
  drawer.addEventListener('touchstart', e => { startX = e.touches[0].clientX; }, { passive: true });
  drawer.addEventListener('touchmove', e => {
    if (startX !== null && e.touches[0].clientX - startX < -60) { startX = null; closeDrawer(); }
  }, { passive: true });

  document.getElementById('damage-grid').addEventListener('click', e => {
    const step = e.target.closest('[data-dmg-action]');
    if (step) { changeDamageQty(step.dataset.dmgId, step.dataset.dmgAction === 'inc' ? 1 : -1); return; }
    const box = e.target.closest('.product-box[data-dmg-id]');
    if (box) changeDamageQty(box.dataset.dmgId, 1);
  });
  document.getElementById('damage-reasons').addEventListener('click', e => {
    const chip = e.target.closest('[data-reason]');
    if (!chip) return;
    const r = chip.dataset.reason;
    const i = state.damageReasons.indexOf(r);
    if (i > -1) state.damageReasons.splice(i, 1); else state.damageReasons.push(r);
    renderDamageReasons();
  });
  document.getElementById('btn-damage-photo').addEventListener('click', () => document.getElementById('input-damage-photo').click());
  document.getElementById('input-damage-photo').addEventListener('change', e => handleDamagePhoto(e.target.files[0]));
  document.getElementById('btn-damage-photo-remove').addEventListener('click', clearDamagePhoto);
  document.getElementById('btn-damage-submit').addEventListener('click', () => submitDamage());

  document.getElementById('btn-damage-result-close').addEventListener('click', () => document.getElementById('modal-damage-result').classList.remove('active'));
  document.getElementById('btn-damage-result-list').addEventListener('click', () => {
    document.getElementById('modal-damage-result').classList.remove('active');
    openDamageReport();
  });
  document.getElementById('btn-damage-result-retry').addEventListener('click', () => {
    document.getElementById('modal-damage-result').classList.remove('active');
    if (state.lastDamageSubmit) submitDamage(state.lastDamageSubmit);
  });

  document.getElementById('btn-damage-refresh').addEventListener('click', loadDamageReports);
  document.getElementById('damage-scope').addEventListener('click', e => {
    const tab = e.target.closest('.damage-tab');
    if (!tab) return;
    state.damageScope = tab.dataset.scope;
    document.querySelectorAll('.damage-tab').forEach(t => t.classList.toggle('active', t === tab));
    renderDamageReports();
  });
  document.getElementById('damage-list').addEventListener('click', e => {
    const b = e.target.closest('[data-photo]');
    if (b) showDamagePhoto(b.dataset.photo, b.dataset.report);
  });
  document.getElementById('btn-photo-close').addEventListener('click', () => document.getElementById('modal-photo').classList.remove('active'));

  document.getElementById('btn-confirm-order').addEventListener('click', confirmOrder);
  document.getElementById('courier-earnings-lines').addEventListener('click', e => {
    const b = e.target.closest('.courier-info-btn');
    if (b) showEarningDetail(b.dataset.info);
  });
  document.getElementById('btn-earning-close').addEventListener('click', () => document.getElementById('modal-earning').classList.remove('active'));
}

/* ================================================================
 *  ⓘ COURIER EARNINGS BREAKDOWN
 *  Which unpaid orders make up a courier's total, line by line:
 *  sale − cost = margin × rate. Riders can open only their own.
 * ================================================================ */
const SKIP_LABEL = { no_cost: 'ไม่นับ (ยังไม่มีต้นทุน)', outsourced: 'ไม่นับ (ซื้อจากร้านอื่น)' };

function fmtBaht(n) {
  return Number(n || 0).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

async function showEarningDetail(courier) {
  const modal = document.getElementById('modal-earning');
  document.getElementById('earning-title').textContent = 'ค่าส่ง · ' + courier;
  document.getElementById('earning-sub').innerHTML = '<span class="loading-row"><span class="spinner"></span>กำลังโหลด...</span>';
  document.getElementById('earning-body').innerHTML = '';
  modal.classList.add('active');
  try {
    const res = await apiGet('getCourierEarningDetail', { client_id: state.clientId, courier, pin_token: pinToken() });
    if (!res.ok) throw new Error(res.error || 'โหลดไม่สำเร็จ');
    // riders see which orders and how much each paid — not the sale/cost maths
    document.getElementById('earning-sub').textContent = '';
    document.getElementById('earning-body').innerHTML = res.orders.map(o => `
      <div class="earning-order">
        <div class="earning-order-head">
          <span>${escapeHtml(`${o.timestamp.slice(8, 10)}/${o.timestamp.slice(5, 7)} ${o.timestamp.slice(11, 16)}`)} · ${escapeHtml(o.customer_name || 'ลูกค้าหน้าร้าน')}</span>
          <b>${fmtBaht(o.commission)}</b>
        </div>
        ${o.lines.map(l => `
          <div class="earning-line">
            <span>${escapeHtml(l.item_name)} ×${escapeHtml(String(l.qty))}</span>
            ${l.skipped ? `<span class="muted">${SKIP_LABEL[l.skipped] || 'ไม่นับ'}</span>` : ''}
          </div>`).join('')}
      </div>`).join('') || '<div class="history-empty">ไม่มีออเดอร์ค้างจ่าย</div>';
    if (res.orders.length) {
      const total = res.total != null ? res.total : res.orders.reduce((s, o) => s + (o.commission || 0), 0);
      document.getElementById('earning-body').insertAdjacentHTML('beforeend', `
        <div class="earning-total">
          <span>รวม ${res.orders.length} ออเดอร์</span>
          <b>${fmtBaht(total)}</b>
        </div>`);
    }
  } catch (err) {
    document.getElementById('earning-sub').textContent = 'โหลดไม่สำเร็จ: ' + (err.message || err);
  }
}

document.addEventListener('DOMContentLoaded', init);

/* ---------------- PWA: register service worker (enables installability) ---------------- */
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch((err) => console.warn('SW register failed', err));
  });

  // Auto-update: whenever a newer sw.js finishes installing, it takes control
  // (skipWaiting + clients.claim in sw.js) and fires "controllerchange" here.
  // Reloading at that point picks up the new app.js/index.html/style.css
  // automatically — so an installed/bookmarked icon updates itself the next
  // time it's opened, without anyone having to delete and reinstall it.
  let swRefreshedOnce = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (swRefreshedOnce) return;
    swRefreshedOnce = true;
    window.location.reload();
  });
}
