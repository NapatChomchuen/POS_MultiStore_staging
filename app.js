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
  payMethod: 'transfer', // bill panel default: most customers transfer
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
  return `<div class="history-empty loading-row"><span class="spinner"></span>${escapeHtml(text || 'Loading...')}</div>`;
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
      if (!res.ok) throw new Error(`Server error (HTTP ${res.status})`);
      const text = await res.text();
      try {
        return JSON.parse(text);
      } catch (parseErr) {
        throw new Error('The server sent back something unexpected (Apps Script may be over quota)');
      }
    } catch (err) {
      lastErr = err && err.name === 'AbortError'
        ? new Error(`No answer from the server within ${Math.round(timeoutMs / 1000)} s`)
        : err;
      if (attempt === retries) break;
      await new Promise(r => setTimeout(r, 1000 * (attempt + 1))); // backoff
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastErr;
}

/** Any refused call (device not approved / revoked) shows the waiting screen. */
function checkDeviceGate(res) {
  if (res && res.not_approved) showDeviceGate(res.device_state);
  return res;
}

async function apiGet(action, params, opts) {
  const url = new URL(GAS_URL);
  url.searchParams.set('action', action);
  // every shop-side call must say which device is asking (device approval)
  if (state.clientId) url.searchParams.set('client_id', state.clientId);
  Object.entries(params || {}).forEach(([k, v]) => url.searchParams.set(k, v));
  return checkDeviceGate(await apiFetch(url.toString(), {}, opts));
}

async function apiPost(action, payload, opts) {
  return checkDeviceGate(await apiFetch(GAS_URL, {
    method: 'POST',
    // text/plain avoids a CORS preflight against Apps Script
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ action, client_id: state.clientId, ...payload }),
  }, opts));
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
    showToast('Could not reach the server: ' + (err.message || err));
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
  state.linePending = res.line_pending || {}; // waiting LINE orders per store
  updateLineBadges();
  if (state.storeDevice && !pinToken()) renderEarningsLocked();

  renderStoreGrid();

  if (res.user) {
    state.user = res.user;
    renderProfile();
  } else {
    openNewUserModal();
  }
  state.deviceCode = res.device_code || deviceCodeOf(state.clientId);
  if (res.user && res.device_state && res.device_state !== 'approved') showDeviceGate(res.device_state);
  else hideDeviceGate();
}

/* ---------------- Device approval ----------------
 * A new phone registers as "pending" and sees nothing until the owner approves
 * it in the Dashboard (Devices). This screen covers the app until then. */
let deviceGateTimer = null;

/** Same rule as deviceCode_ in Code.gs: last 4 letters/digits of the client id. */
function deviceCodeOf(clientId) {
  return String(clientId || '').replace(/[^a-z0-9]/gi, '').slice(-4).toUpperCase();
}

function showDeviceGate(deviceState) {
  if (deviceState === 'unregistered') { openNewUserModal(); return; }
  const revoked = deviceState === 'revoked';
  const gate = document.getElementById('device-gate');
  document.getElementById('device-gate-title').textContent = revoked ? 'This phone has been removed' : 'Waiting for approval';
  document.getElementById('device-gate-sub').innerHTML = revoked
    ? 'The owner removed access for this phone.<br>เครื่องนี้ถูกถอนสิทธิ์ — ติดต่อเจ้าของร้าน'
    : 'Ask the owner to approve this phone<br>(Dashboard › เครื่องที่ใช้งาน).<br>รอเจ้าของร้านอนุมัติเครื่องนี้';
  document.getElementById('device-gate-icon').classList.toggle('revoked', revoked);
  document.getElementById('device-gate-name').textContent = (state.user && state.user.name) || '';
  document.getElementById('device-gate-code').textContent = state.deviceCode || deviceCodeOf(state.clientId) || '----';
  gate.hidden = false;
  document.body.classList.add('device-locked');
  clearInterval(deviceGateTimer);
  // while waiting, look again once a minute (only while the screen is on)
  if (!revoked) deviceGateTimer = setInterval(() => { if (!document.hidden) recheckDevice(true); }, 60000);
}

function hideDeviceGate() {
  clearInterval(deviceGateTimer);
  deviceGateTimer = null;
  document.getElementById('device-gate').hidden = true;
  document.body.classList.remove('device-locked');
}

async function recheckDevice(quiet) {
  const btn = document.getElementById('btn-device-recheck');
  const note = document.getElementById('device-gate-note');
  if (btn.disabled) return;
  btn.disabled = true;
  if (!quiet) btn.innerHTML = '<span class="spinner spinner-btn"></span>Checking...';
  try {
    const res = await apiGet('getBootstrap', {});
    if (res && res.ok) {
      applyBootstrap(res);
      if (res.device_state === 'approved') { showToast('Approved — welcome!'); loadCourierEarnings({ force: true }); }
      else if (!quiet) note.textContent = 'Not approved yet — checked ' + new Date().toTimeString().slice(0, 5);
    }
  } catch (err) {
    if (!quiet) note.textContent = 'Could not reach the server — try again';
  } finally {
    btn.disabled = false;
    btn.innerHTML = 'Check again';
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
    document.getElementById('courier-earnings-title').textContent = 'Loading earnings...';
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
    ? 'Unpaid courier earnings'
    : 'My unpaid earnings';
  linesEl.innerHTML = earnings.map(e => `
    <div class="courier-earnings-line">
      <span class="courier-earnings-name">${escapeHtml(e.courier)}</span>
      <span class="courier-earnings-amt">฿${e.total.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
      <button class="courier-info-btn" data-info="${escapeHtml(e.courier)}" aria-label="How ${escapeHtml(e.courier)} earnings add up">i</button>
      ${owner ? `<button class="courier-reset-btn" data-courier="${escapeHtml(e.courier)}">Mark paid</button>` : ''}
    </div>
  `).join('');
  panel.hidden = false;
}

/** Shop tablet without the PIN: the courier money stays hidden behind a lock. */
function renderEarningsLocked() {
  const panel = document.getElementById('courier-earnings');
  document.getElementById('courier-earnings-title').textContent = 'Courier earnings (owner only)';
  document.getElementById('courier-earnings-lines').innerHTML =
    '<button type="button" class="pin-unlock-btn" data-unlock-earnings>' + ic('lock') + ' Enter PIN to view / pay couriers</button>';
  panel.hidden = false;
}

async function resetCourierEarnings(courierName) {
  if (!(await ensureOwner('Enter the PIN to mark a courier as paid'))) return;
  const ok = confirm(`Mark "${courierName}" as paid?\nTheir unpaid balance goes back to 0 (old orders stay in the sheet, nothing is deleted).`);
  if (!ok) return;

  try {
    const res = await apiPost('resetCourierEarnings', { courier: courierName, client_id: state.clientId, pin_token: pinToken() });
    if (res.need_pin) { clearPin(); showToast('PIN expired — enter it again'); return; }
    if (res.ok) {
      showToast(`${courierName} marked as paid`);
      loadCourierEarnings({ force: true }); // the numbers really did just change
    } else {
      showToast('Could not mark as paid: ' + res.error);
    }
  } catch (err) {
    showToast('Could not mark as paid — check the connection');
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
  const res = await apiPost('registerUser', payload);
  state.user = res.user;
  state.deviceCode = res.device_code || deviceCodeOf(state.clientId);
  renderProfile();
  document.getElementById('modal-newuser').classList.remove('active');
  if (res.device_state && res.device_state !== 'approved') showDeviceGate(res.device_state);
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
  showToast('Uploading photo...');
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
    showToast('Profile photo updated');
  } catch (err) {
    showToast('Photo upload failed');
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
  if (state.editing) { state.editing = null; updateEditBanner(); }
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
    showToast('Could not load products');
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
  [/ammarit|อำมฤต/i, 'Ammarit'],
  [/crystal|คริสตัล/i, 'Crystal'],
  [/singha|สิงห์/i, 'Singha'],
  [/all\s*-?\s*spring|ออลสปริง/i, 'All Spring'],
];
function categoryOf(item) {
  const set = String(item.category || '').trim();
  if (set) return set;
  const name = String(item.item_name || '');
  const hit = CATEGORY_GUESS.find(([re]) => re.test(name));
  return hit ? hit[1] : 'Other';
}

function renderCategoryTabs() {
  const nav = document.getElementById('category-tabs');
  const cats = [];
  state.inventory.forEach(i => { const c = categoryOf(i); if (cats.indexOf(c) === -1) cats.push(c); });
  if (cats.length < 2) { nav.hidden = true; nav.innerHTML = ''; return; }
  nav.hidden = false;
  const count = c => state.inventory.filter(i => c === 'all' || categoryOf(i) === c).length;
  nav.innerHTML = [['all', 'All']].concat(cats.map(c => [c, c])).map(([id, label]) =>
    `<button type="button" class="category-tab${state.activeCategory === id ? ' active' : ''}" data-cat="${escapeHtml(id)}">
      <span class="cat-icon">${ic(id === 'all' ? 'grid' : 'droplet')}</span>
      <span class="cat-name">${escapeHtml(label)}</span>
      <span class="cat-count">${count(id)} ${count(id) === 1 ? 'item' : 'items'}</span>
    </button>`).join('');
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
  return left > 0 ? `${left} left` : 'Out of stock';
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
    el.classList.toggle('out', t === 'Out of stock');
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
      <div class="product-price">฿${item.price}</div>
      ${stock ? `<div class="product-stock${stock === 'Out of stock' ? ' out' : ''}">${stock}</div>` : ''}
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

  const qtyAll = items.reduce((n, it) => n + Number(it.qty || 0), 0);
  document.getElementById('summary-items').textContent = qtyAll;
  document.getElementById('summary-count').textContent = items.length ? `${items.length} ${items.length === 1 ? 'item' : 'items'}` : '';
  if (items.length === 0) {
    linesEl.innerHTML = `<div class="summary-empty">${ic('cart')}<span>No items yet</span><small>Tap a product to add it</small></div>`;
    document.getElementById('summary-total').textContent = 0;
    renderStockWarning(items);
    return;
  }

  const lineTotals = calcLineTotals(items, state.invById);

  linesEl.innerHTML = items.map((it, i) => {
    const inv = state.invById[it.item_id] || {};
    const thumb = inv.image_url ? ` style="background-image:url('${optimizedImageUrl(inv.image_url)}')"` : '';
    const id = escapeHtml(it.item_id);
    return `
    <div class="summary-line bill-card">
      <span class="bill-thumb"${thumb}></span>
      <span class="bill-info">
        <span class="summary-line-name">${escapeHtml(it.item_name)}<span class="sum-x"> x${it.qty}</span></span>
        <span class="bill-unit">฿${escapeHtml(String(it.price))} <span class="muted">× ${it.qty}</span></span>
      </span>
      <span class="bill-right">
        <span class="bill-top"><span class="summary-line-amt">฿${lineTotals[i]}</span><button type="button" class="sum-del" data-sum="del" data-id="${id}" aria-label="Remove">${ic('trash')}</button></span>
        <span class="summary-line-ctrl">
          <button type="button" class="sum-btn" data-sum="dec" data-id="${id}" aria-label="Less">${ic('minus')}</button>
          <b class="sum-qty">${it.qty}</b>
          <button type="button" class="sum-btn plus" data-sum="inc" data-id="${id}" aria-label="More">${ic('plus')}</button>
        </span>
      </span>
    </div>`;
  }).join('');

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
    <b>${ic('alert')} Not enough stock in the shop</b>
    ${short.map(s => `<div>${escapeHtml(s.name)} x${escapeHtml(String(s.qty))} (${escapeHtml(String(s.left))} packs left)</div>`).join('')}
    <div class="muted">You can still save — this line will be marked "bought from another shop"</div>`;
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
  let why = 'Outside opening hours';
  if (st.reason === 'holiday') why = 'Shop holiday' + (st.note ? ` (${st.note})` : '');
  else if (st.today && st.today.closed) why = 'Closed today';
  else if (st.today && st.today.open_time) why = `Outside opening hours (today ${st.today.open_time}–${st.today.close_time})`;
  el.hidden = false;
  el.innerHTML = `${ic('moon')} <b>The shop is closed now</b> — ${escapeHtml(why)}<br><span class="muted">You can still save; the order will be marked "saved while closed"</span>`;
}

/* ---------------- Save order -> pick courier -> submit ---------------- */
function openCourierModal() {
  const items = Object.values(state.cart);
  if (items.length === 0) {
    showToast('Add some items first');
    return;
  }
  resetCustomerSection();
  ensureCustomersLoaded();
  renderClosedBanner();
  renderCourierOptions();
  if (state.editing) prefillEditCheckout();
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
  phoneEl.textContent = cust.phone ? `Phone: ${cust.phone}` : '';
  phoneEl.hidden = !cust.phone;

  const addrEl = document.getElementById('customer-picked-address');
  addrEl.textContent = cust.address ? `Address: ${cust.address}` : '';
  addrEl.hidden = !cust.address;

  const noteEl = document.getElementById('customer-picked-note');
  noteEl.textContent = cust.note ? `Note: ${cust.note}` : '';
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
  if (!name) {
    // customer name is optional: a blank one is saved as a walk-in order
    return { valid: true, fields: { customer_id: '', customer_name: '', customer_phone: '', customer_address: '', customer_note: '', save_customer: false } };
  }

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
    self.innerHTML = '<span class="muted">Who delivers this order? <span class="required-star">*</span></span>';
    chips.hidden = false;
    chips.innerHTML = (state.courierChoices || []).map(c =>
      `<button type="button" class="courier-chip" data-courier-id="${escapeHtml(c.client_id)}">${ic('bike')} ${escapeHtml(c.courier)}</button>`).join('')
      || '<div class="muted">No couriers yet</div>';
    return;
  }
  const choices = isOwnerUser() ? (state.courierChoices || []) : [];
  if (!choices.length) {
    self.hidden = false;
    self.innerHTML = `${ic('bike')} <b>${escapeHtml(myCourierName() || '-')}</b> <span class="muted">(you)</span>`;
    select.hidden = true;
    return;
  }
  // owner: tap a courier, same as tapping products (no dropdown); "me" is picked to start with
  state.pickedCourierId = '';
  self.hidden = false;
  self.innerHTML = '<span class="muted">Record under courier:</span>';
  select.hidden = true;
  const mine = myCourierName();
  const opts = [{ client_id: '', courier: mine + ' (me)' }]
    .concat(choices.filter(c => c.courier !== mine));
  chips.hidden = false;
  chips.innerHTML = opts.map(c =>
    `<button type="button" class="courier-chip${c.client_id === '' ? ' active' : ''}" data-courier-id="${escapeHtml(c.client_id)}">${ic('bike')} ${escapeHtml(c.courier)}</button>`).join('');
}

function confirmOrder() {
  const customerForm = readCustomerFormState();
  if (!customerForm.valid) {
    showToast('Enter the customer name first');
    document.getElementById('customer-search').focus();
    return;
  }
  if (state.storeDevice && !state.pickedCourierId && !(state.editing && state.editCourierStart === '__keep__')) {
    showToast('Pick the courier first');
    return;
  }
  const pickedId = state.pickedCourierId || ''; // '' = the signed-in courier (not used on the shop tablet)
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
    payment_method: state.payMethod || 'transfer',
    client_uid: newClientUid(),
  }, state.pendingCustomerFields || {});
  if (!retryPayload && state.editing) {
    payload.order_id = state.editing.order.order_id;
    payload.courier_client_id = editCourierClientId();
  }
  state.lastSubmit = payload;
  const action = payload.order_id ? 'editOrder' : 'submitOrder';

  const btn = document.getElementById('btn-save-order');
  const btnLabel = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner spinner-btn"></span>Saving...';

  try {
    // Saving is the one thing that must not give up early, and retrying is safe
    // because client_uid makes a repeat of the same order a no-op server-side.
    const res = await apiPost(action, payload, { timeoutMs: 30000, retries: 2 });
    if (res.ok) {
      state.lastSubmit = null;
      if (action === 'editOrder') { state.editing = null; updateEditBanner(); }
      applyStockAfter(res.stock_after);
      state.cart = {};
      resetProductQuantities();
      renderSummary();
      setPayMethod('transfer'); // back to the usual choice for the next customer
      showResultModal(true, res, payload);
    } else {
      showResultModal(false, res, payload);
    }
  } catch (err) {
    console.error(err);
    // report what actually went wrong — this used to always claim the phone had
    // no internet, even when the real cause was an Apps Script timeout or error
    showResultModal(false, { error: err.message || 'No internet connection' }, payload);
  } finally {
    btn.disabled = false;
    btn.innerHTML = btnLabel;
    if (!state.editing) btn.textContent = 'Place order'; // an edit that just saved ends edit mode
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

  icon.innerHTML = ok ? ic('check') : ic('x');
  icon.className = 'result-icon ' + (ok ? 'ok' : 'fail');
  retryBtn.hidden = ok;
  // after a failure "Try again" is the main button, so Close steps back to a link
  document.getElementById('btn-result-close').className = ok ? 'btn-close-main' : 'btn-cancel';

  if (ok) {
    const edited = !!payload.order_id;
    title.textContent = res.duplicate ? 'Order already saved' : res.unchanged ? 'Nothing changed' : edited ? 'Order updated' : 'Order saved';
    sub.textContent = res.duplicate
      ? 'This order was already in the sheet, so it was not saved twice'
      : res.unchanged ? 'The order is the same as before'
      : res.payment_only ? 'Only the payment method changed — updated on the same order'
      : edited ? 'The old order was replaced (it stays in the sheet, marked Replaced)' : 'Saved to the Google Sheet';
    const customerName = res.customer_name || payload.customer_name || '';
    const flags = [];
    if (res.after_hours) flags.push('<div class="order-flag flag-closed">' + ic('moon') + ' Saved while closed</div>');
    if (res.outsourced_items && res.outsourced_items.length) {
      flags.push(`<div class="order-flag flag-outsourced">${ic('cart')} Bought from another shop: ${escapeHtml(res.outsourced_items.join(', '))}</div>`);
    }
    detail.innerHTML = flags.join('') + `
      ${customerName ? `<div class="result-line"><span>Customer</span><b>${escapeHtml(customerName)}</b></div>` : ''}
      <div class="result-line"><span>Total</span><b>฿${res.total}</b></div>
      ${payload.payment_method ? `<div class="result-line"><span>Payment</span><b>${escapeHtml(PAY_LABEL_EN[payload.payment_method] || payload.payment_method)}</b></div>` : ''}
      <div class="result-line"><span>Courier</span><b>${escapeHtml(res.courier || payload.courier || '-')}</b></div>
      <div class="result-line"><span>Time</span><b>${escapeHtml(res.timestamp || nowLocalString())}</b></div>
      <div class="result-line"><span>Order no.</span><b>${escapeHtml(String(res.order_id || '-'))}</b></div>
    `;
  } else {
    title.textContent = 'Not saved';
    sub.textContent = 'The order is not in the sheet yet and your items are still here. Tap Try again.';
    detail.innerHTML = `<div class="result-error">${escapeHtml(String(res.error || 'Unknown error'))}</div>`;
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

/** Line icon from the SVG sprite at the top of index.html. */
function ic(name) {
  return `<svg class="ic" aria-hidden="true"><use href="#i-${name}"/></svg>`;
}

/* ---------------- Payment method (bill panel) ----------------
 * Most customers transfer, so that is the default after every order. The app
 * sends 'transfer' / 'cash'; the sheet stores โอน / เงินสด (see Code.gs). */
const PAY_LABEL_EN = { 'โอน': 'Transfer', 'เงินสด': 'Cash', transfer: 'Transfer', cash: 'Cash' };
function setPayMethod(method) {
  state.payMethod = method === 'cash' ? 'cash' : 'transfer';
  document.querySelectorAll('#pay-methods .pay-btn').forEach(b => {
    const on = b.dataset.pay === state.payMethod;
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', String(on));
  });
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
  document.getElementById('history-store-name').textContent = 'History · ' + state.currentStore.name;
  showPage('page-history');
  loadOrders();
}

async function loadOrders() {
  const listEl = document.getElementById('history-list');
  listEl.innerHTML = loadingHtml('Loading orders...');
  document.getElementById('history-stats').innerHTML = '';
  try {
    const res = await apiGet('getOrders', { store_id: state.currentStore.store_id, limit: 100 });
    if (!res.ok) throw new Error(res.error || 'load failed');
    // newest first by the order's own time: an edited order is a new sheet row
    // that keeps the original time, so row order alone would put it on top
    state.orders = (res.orders || []).slice().sort((x, y) => String(y.timestamp || '').localeCompare(String(x.timestamp || '')));
    renderHistory();
  } catch (err) {
    console.error(err);
    listEl.innerHTML = '<div class="history-empty">Could not load history — check the connection and tap reload</div>';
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
    <div class="history-stat"><span>Orders today</span><b>${todayOrders.length}</b></div>
    <div class="history-stat"><span>Sales today</span><b>฿${todayTotal.toLocaleString('en-US')}</b></div>
  `;

  if (!orders.length) {
    listEl.innerHTML = '<div class="history-empty">No orders yet</div>';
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
      html += `<div class="history-date">${escapeHtml(date === today ? 'Today · ' + date : date)}</div>`;
    }

    const voided = isVoided(o);
    const replaced = voided && /^(แก้เป็น|Replaced by)/.test(String(o.edit_note || ''));
    const replacedBy = replaced ? (String(o.edit_note).match(/ORD-[\w-]+/) || [''])[0] : '';
    const editable = !voided && canEditOrder(o);
    const lines = (o.items || []).map(it => `
      <div class="history-item-line">
        <span>${escapeHtml(it.item_name)} x${escapeHtml(String(it.qty))}</span>
        <span>฿${escapeHtml(String(it.line_total !== undefined ? it.line_total : (Number(it.price || 0) * Number(it.qty || 0))))}</span>
      </div>`).join('') || '<div class="history-item-line"><span>No item details</span></div>';

    const oid = escapeHtml(String(o.order_id));
    const badge = replaced ? 'Replaced' : voided ? 'Voided' : 'Saved';
    // yellow tag beside Saved: the order was edited (re-saved) or its payment changed
    const editedTag = !voided && (o.edited_from || o.edit_note) ? '<span class="history-badge edited">Edited</span>' : '';
    html += `${voided ? '' : `
      <div class="swipe-row" data-order-id="${oid}">
        <div class="swipe-actions">
          ${editable ? `<button type="button" class="swipe-btn edit" data-edit="${oid}">${ic('edit')}<span>${o.edit_lock ? 'Payment' : 'Edit'}</span></button>` : ''}
          <button type="button" class="swipe-btn void" data-void="${oid}">${ic('trash')}<span>Void</span></button>
        </div>`}
      <div class="history-card${voided ? ' voided' : ''}" data-order-id="${oid}">
        <div class="history-card-head">
          <span class="history-time">${escapeHtml(time)}</span>
          <span class="history-badge${voided ? ' void' : ''}">${escapeHtml(badge)}</span>${editedTag}
          <span class="history-total">฿${Number(o.total || 0).toLocaleString('en-US')}</span>
        </div>
        <div class="history-meta">${escapeHtml(o.user_name || '-')} · courier ${escapeHtml(o.courier || '-')}${o.customer_name ? ` · ${escapeHtml(o.customer_name)}` : ''}${o.payment_method ? ` · ${escapeHtml(PAY_LABEL_EN[o.payment_method] || o.payment_method)}` : ''}</div>
        ${o.after_hours || o.outsourced ? `<div class="history-flags">
          ${o.after_hours ? '<span class="order-flag flag-closed">' + ic('moon') + ' Saved while closed</span>' : ''}
          ${o.outsourced ? `<span class="order-flag flag-outsourced">${ic('cart')} Bought from another shop: ${escapeHtml(o.outsourced)}</span>` : ''}
        </div>` : ''}
        <div class="history-summary">${escapeHtml(o.item_summary || '')}</div>
        <div class="history-detail" hidden>
          ${lines}
          <div class="history-order-id">No. ${oid}</div>
          ${replacedBy ? `<button type="button" class="history-link" data-goto="${escapeHtml(replacedBy)}">Replaced by the new order ${escapeHtml(replacedBy)} →</button>` : ''}
          ${o.edited_from ? `<button type="button" class="history-link" data-goto="${escapeHtml(o.edited_from)}">← Replaces the old order ${escapeHtml(o.edited_from)}</button>` : ''}
          ${o.edit_note ? `<div class="history-edit-note">${escapeHtml(editNoteText(o.edit_note))}</div>` : ''}
          ${!voided && o.edit_lock === 'paid' ? `<div class="history-edit-note">${ic('lock')} Courier already paid — only the payment method can be changed</div>` : ''}
          ${!voided && o.edit_lock === 'line' ? `<div class="history-edit-note">${ic('lock')} LINE order — only the payment method can be changed</div>` : ''}
          ${voided ? '' : `<div class="history-detail-btns">
            ${editable ? `<button class="history-edit-btn" data-edit="${oid}">${ic('edit')} ${o.edit_lock ? 'Change payment' : 'Edit this order'}</button>` : ''}
            <button class="history-void-btn" data-void="${oid}">Void this order</button>
          </div>`}
        </div>
      </div>${voided ? '' : '</div>'}`;
  });

  listEl.innerHTML = html;
  if (!state.swipeHintShown && listEl.querySelector('.swipe-row')) {
    state.swipeHintShown = true; // first visit: nudge the top card so people find the swipe
    try {
      if (!localStorage.getItem('pos_swipe_hint')) {
        localStorage.setItem('pos_swipe_hint', '1');
        const first = listEl.querySelector('.swipe-row');
        first.classList.add('hint');
        setTimeout(() => first.classList.remove('hint'), 1400);
      }
    } catch (e) { /* private mode */ }
  }
}

/* ---------------- Edit an order (history: swipe left -> Edit) ----------------
 * The server replaces the order in one step (void + save, same time, same saver
 * and courier). Allowed for whoever saved it and for Owner/Admin — the server
 * checks again. Orders whose courier pay is settled (or LINE orders) only get
 * their payment method changed, in a small popup. */
function canEditOrder(o) {
  return String(o.client_id) === String(state.clientId) || isOwnerUser();
}

const SWIPE_W = 168; // width of the revealed buttons
function setSwipe(row, open) {
  document.querySelectorAll('.swipe-row.open').forEach(r => {
    if (r === row && open) return;
    r.classList.remove('open');
    r.querySelector('.history-card').style.transform = '';
  });
  if (!row) return;
  const card = row.querySelector('.history-card');
  card.style.transition = '';
  row.classList.toggle('open', open);
  card.style.transform = open ? `translateX(-${row.querySelector('.swipe-actions').offsetWidth || SWIPE_W}px)` : '';
}

function bindHistorySwipe() {
  const list = document.getElementById('history-list');
  let drag = null;
  list.addEventListener('pointerdown', e => {
    const row = e.target.closest('.swipe-row');
    if (!row || e.target.closest('.swipe-actions') || (e.pointerType === 'mouse' && e.button !== 0)) { drag = null; return; }
    const w = row.querySelector('.swipe-actions').offsetWidth || SWIPE_W;
    drag = { row, card: row.querySelector('.history-card'), x0: e.clientX, y0: e.clientY, base: row.classList.contains('open') ? -w : 0, w, dir: null, x: 0, id: e.pointerId };
  });
  list.addEventListener('pointermove', e => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x0, dy = e.clientY - drag.y0;
    if (!drag.dir) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      drag.dir = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
      if (drag.dir === 'y') { drag = null; return; } // a scroll, not a swipe
      try { drag.card.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      drag.card.style.transition = 'none';
    }
    drag.x = Math.max(-drag.w - 24, Math.min(0, drag.base + dx));
    drag.card.style.transform = `translateX(${drag.x}px)`;
  });
  const end = () => {
    if (!drag) return;
    const d = drag;
    drag = null;
    if (d.dir !== 'x') return;
    state.swipeEndAt = Date.now();
    setSwipe(d.row, d.x < -d.w / 2);
  };
  list.addEventListener('pointerup', end);
  list.addEventListener('pointercancel', end);
  document.addEventListener('pointerdown', e => {
    if (!e.target.closest('#history-list .swipe-row.open')) setSwipe(null, false);
  });
}

/** Edit notes are English since 2026-12-17; older rows hold the Thai wording. */
function editNoteText(note) {
  const s = String(note || '');
  const pay = v => ({ 'โอน': 'Transfer', 'เงินสด': 'Cash' }[v] || 'Not set');
  let m = s.match(/^เปลี่ยนวิธีจ่าย (\S+) → (\S+) โดย (.*) (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)$/);
  if (m) return `Payment changed: ${pay(m[1])} → ${pay(m[2])} · by ${m[3]} · ${m[4]}`;
  m = s.match(/^แก้เป็น (\S+) โดย (.*) (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)$/);
  if (m) return `Replaced by ${m[1]} · by ${m[2]} · ${m[3]}`;
  return s;
}

/** Jump from a replaced order to its replacement (and back): open it and flash it. */
function gotoHistoryOrder(orderId) {
  const card = document.querySelector(`#history-list .history-card[data-order-id="${CSS.escape(orderId)}"]`);
  if (!card) { showToast('That order is not in this list' + (state.historyScope === 'mine' ? ' — try All' : '')); return; }
  const detail = card.querySelector('.history-detail');
  detail.hidden = false;
  card.classList.add('open');
  card.scrollIntoView({ behavior: 'smooth', block: 'center' });
  card.classList.remove('flash');
  void card.offsetWidth; // restart the animation
  card.classList.add('flash');
  setTimeout(() => card.classList.remove('flash'), 1800);
}

function orderEditLabel(o) {
  const ts = String(o.timestamp || '');
  return `${ts.slice(0, 10)} ${ts.slice(11, 16)} · ฿${Number(o.total || 0).toLocaleString('en-US')}`;
}

function startEditOrder(orderId) {
  const o = (state.orders || []).find(x => String(x.order_id) === String(orderId));
  if (!o || isVoided(o)) return;
  setSwipe(null, false);
  if (o.edit_lock) { openPayEdit(o); return; }
  state.editing = { order: o };
  state.cart = {};
  (o.items || []).forEach(it => {
    const inv = state.invById[it.item_id];
    const qty = Number(it.qty || 0);
    if (qty > 0) state.cart[it.item_id] = { item_id: it.item_id, item_name: inv ? inv.item_name : it.item_name, price: Number(inv ? inv.price : it.price), qty };
  });
  syncProductQuantities();
  renderSummary();
  setPayMethod(o.payment_method === 'เงินสด' ? 'cash' : 'transfer');
  updateEditBanner();
  showPage('page-order');
  showToast('Change the items, then tap Save changes');
}

function syncProductQuantities() {
  resetProductQuantities();
  Object.values(state.cart).forEach(it => {
    const box = document.querySelector(`.product-box[data-id="${it.item_id}"]`);
    if (box) {
      box.classList.add('selected');
      const badge = box.querySelector('.product-qty-badge');
      if (badge) badge.textContent = it.qty;
    }
    const q = document.querySelector(`[data-qty-for="${it.item_id}"]`);
    if (q) q.textContent = it.qty;
  });
}

function updateEditBanner() {
  const on = !!state.editing;
  document.getElementById('edit-banner').hidden = !on;
  document.getElementById('edit-banner-sub').textContent = on ? orderEditLabel(state.editing.order) : '';
  document.getElementById('btn-save-order').textContent = on ? 'Save changes' : 'Place order';
  document.getElementById('btn-confirm-order').textContent = on ? 'Save changes' : 'Place order';
  document.querySelector('#modal-courier .modal-title').textContent = on ? 'Confirm changes' : 'Confirm order';
}

function cancelEditOrder(goBackToHistory) {
  if (!state.editing) return;
  state.editing = null;
  state.cart = {};
  resetProductQuantities();
  renderSummary();
  setPayMethod('transfer');
  updateEditBanner();
  if (goBackToHistory) openHistory();
}

/** Checkout popup while editing: start from what the order already has. */
function prefillEditCheckout() {
  const o = state.editing.order;
  const search = document.getElementById('customer-search');
  search.value = o.customer_name || '';
  if (o.customer_phone || o.customer_address || o.customer_note) {
    document.getElementById('customer-new-hint').hidden = false;
    document.getElementById('customer-new-fields').hidden = false;
    document.getElementById('customer-new-phone').value = o.customer_phone || '';
    document.getElementById('customer-new-address').value = o.customer_address || '';
    document.getElementById('customer-new-note').value = o.customer_note || '';
    document.getElementById('customer-new-save').checked = false;
  }
  state.editCourierStart = null;
  const chips = document.getElementById('courier-chips');
  if (chips.hidden) {
    // a rider editing their own order: the courier stays as it was
    document.getElementById('courier-self').innerHTML = `${ic('bike')} <b>${escapeHtml(o.courier || '-')}</b> <span class="muted">(unchanged)</span>`;
    return;
  }
  // chips (owner / shop tablet): light up the order's courier. pick: an id,
  // '' = the owner's own "me" chip, null = courier not in the list (kept unless changed)
  const ownerMine = !state.storeDevice && o.courier === myCourierName();
  const match = (state.courierChoices || []).find(c => c.courier === o.courier);
  const pick = ownerMine ? '' : match ? match.client_id : null;
  chips.querySelectorAll('.courier-chip').forEach(b => b.classList.toggle('active', pick !== null && b.dataset.courierId === pick));
  state.pickedCourierId = pick || '';
  state.editCourierStart = pick === null ? '__keep__' : pick;
  if (pick === null) {
    document.getElementById('courier-self').innerHTML = `<span class="muted">Courier now: <b>${escapeHtml(o.courier || '-')}</b> — tap someone to change</span>`;
  }
}

/** What to send as courier_client_id for an edit: '' = keep the order's courier. */
function editCourierClientId() {
  const picked = state.pickedCourierId || '';
  if (state.editCourierStart === null) return ''; // no chips: rider, courier unchanged
  if (state.editCourierStart === '__keep__') {
    const active = document.querySelector('#courier-chips .courier-chip.active');
    if (!active) return '';
    return picked || state.clientId;
  }
  if (picked === state.editCourierStart) return '';
  return picked || state.clientId; // owner tapped "me"
}

/* ---- payment-only popup ---- */
function openPayEdit(o) {
  state.payEdit = { order: o, method: o.payment_method === 'เงินสด' ? 'cash' : 'transfer' };
  document.getElementById('payedit-order').textContent = orderEditLabel(o) + (o.customer_name ? ' · ' + o.customer_name : '');
  document.getElementById('payedit-why').innerHTML = o.edit_lock === 'paid'
    ? `${ic('lock')} The courier was already paid for this order, so only the payment method can change.`
    : o.edit_lock === 'line' ? `${ic('lock')} This order came from LINE, so only the payment method can change.` : '';
  setPayEditMethod(state.payEdit.method);
  const btn = document.getElementById('btn-payedit-save');
  btn.disabled = false;
  btn.classList.remove('btn-done');
  btn.textContent = 'Save';
  document.getElementById('modal-payedit').classList.add('active');
}

function setPayEditMethod(m) {
  state.payEdit.method = m === 'cash' ? 'cash' : 'transfer';
  document.querySelectorAll('#payedit-methods .pay-btn').forEach(b => {
    const on = b.dataset.paye === state.payEdit.method;
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', String(on));
  });
}

async function savePayEdit() {
  const pe = state.payEdit;
  if (!pe) return;
  const btn = document.getElementById('btn-payedit-save');
  const cancel = document.getElementById('btn-payedit-cancel');
  btn.disabled = cancel.disabled = true;
  btn.innerHTML = '<span class="spinner spinner-btn"></span>Saving...';
  try {
    const res = await apiPost('editOrder', {
      store_id: state.currentStore.store_id, order_id: pe.order.order_id, payment_only: true,
      payment_method: pe.method, user_name: state.user ? state.user.name : '', client_uid: newClientUid(),
    }, { timeoutMs: 30000, retries: 2 });
    if (!res.ok) throw new Error(res.error || 'save failed');
    btn.innerHTML = `<span class="done-check">${ic('check')}</span>Saved`;
    btn.classList.add('btn-done');
    setTimeout(() => {
      document.getElementById('modal-payedit').classList.remove('active');
      cancel.disabled = false;
      state.payEdit = null;
      loadOrders();
    }, 900);
  } catch (err) {
    console.error(err);
    btn.disabled = cancel.disabled = false;
    btn.textContent = 'Save';
    showToast('Could not save: ' + (err.message || 'check the connection'));
  }
}

async function voidOrder(orderId) {
  const ok = confirm('Void this order?\nThe row stays in the sheet but is marked void and no longer counts towards sales or courier pay.');
  if (!ok) return;
  showToast('Voiding...');
  try {
    const res = await apiPost('voidOrder', { store_id: state.currentStore.store_id, order_id: orderId });
    if (res.ok) {
      showToast('Order voided (stock returned)');
      loadOrders();
      loadCourierEarnings({ force: true }); // a voided order drops out of the totals
    } else {
      showToast('Could not void: ' + res.error);
    }
  } catch (err) {
    console.error(err);
    showToast('Could not void — check the connection');
  }
}

/* ---------------- Event bindings ---------------- */
function bindEvents() {
  document.getElementById('btn-device-recheck').addEventListener('click', () => recheckDevice(false));
  document.getElementById('btn-confirm-name').addEventListener('click', confirmNewUser);

  document.getElementById('pay-methods').addEventListener('click', e => {
    const b = e.target.closest('[data-pay]');
    if (b) setPayMethod(b.dataset.pay);
  });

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
    if (await ensureOwner('Enter the PIN to see courier earnings')) loadCourierEarnings({ force: true });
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

  bindHistorySwipe();
  document.getElementById('btn-edit-cancel').addEventListener('click', () => cancelEditOrder(true));
  document.getElementById('payedit-methods').addEventListener('click', e => {
    const b = e.target.closest('[data-paye]');
    if (b) setPayEditMethod(b.dataset.paye);
  });
  document.getElementById('btn-payedit-save').addEventListener('click', savePayEdit);
  document.getElementById('btn-payedit-cancel').addEventListener('click', () => {
    document.getElementById('modal-payedit').classList.remove('active');
    state.payEdit = null;
  });
  document.getElementById('history-list').addEventListener('click', (e) => {
    if (Date.now() - (state.swipeEndAt || 0) < 350) return; // the end of a swipe is not a tap
    const goto = e.target.closest('[data-goto]');
    if (goto) { gotoHistoryOrder(goto.dataset.goto); return; }
    const editBtn = e.target.closest('[data-edit]');
    if (editBtn) { startEditOrder(editBtn.dataset.edit); return; }
    const voidBtn = e.target.closest('[data-void]');
    if (voidBtn) {
      setSwipe(null, false);
      voidOrder(voidBtn.dataset.void);
      return;
    }
    const openRow = e.target.closest('.swipe-row.open');
    if (openRow) { setSwipe(null, false); return; } // tap an open card = close it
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
  bindLineOrders();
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
  if (!state.storeDevice) { showToast('Owner only'); return false; }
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
    document.getElementById('pin-sub').textContent = why || 'For the shop owner only';
    msg(''); dots();
    const done = ok => { modal.classList.remove('active'); pad.onclick = null; cancel.onclick = null; document.removeEventListener('keydown', onKey); resolve(ok); };
    const submit = async () => {
      if (busy || digits.length < 4) { if (digits.length < 4) msg('PIN needs at least 4 digits'); return; }
      busy = true; msg('Checking...');
      try {
        const res = await apiPost('verifyOwnerPin', { client_id: state.clientId, pin: digits }, { timeoutMs: 25000, retries: 1 });
        if (res.ok && res.pin_token) {
          sessionStorage.setItem(PIN_KEY, JSON.stringify({ token: res.pin_token, exp: Date.now() + (res.expires_in || 300) * 1000 - 5000 }));
          updateDrawer();
          done(true);
        } else if (res.ok && res.owner) { done(true); }
        else { digits = ''; dots(); msg(res.error || 'Wrong PIN'); modal.querySelector('.pin-box').classList.add('shake'); setTimeout(() => modal.querySelector('.pin-box').classList.remove('shake'), 400); }
      } catch (err) { msg('Could not check the PIN: ' + (err.message || err)); }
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
  document.getElementById('drawer-store').textContent = state.currentStore ? state.currentStore.name : 'No store selected';
  const av = document.getElementById('drawer-avatar');
  av.style.backgroundImage = state.user && state.user.avatar_url ? `url("${state.user.avatar_url}")` : '';
  // owner items: always for Owner/Admin; on the shop tablet too, behind the PIN (🔒)
  document.querySelectorAll('[data-owner-only]').forEach(el => {
    el.hidden = !(isOwnerUser() || state.storeDevice);
    el.classList.toggle('locked', !!state.storeDevice && !pinToken());
  });
  const current = (document.querySelector('.page.active') || {}).id;
  const pageOf = { line: 'page-line', stores: 'page-login', order: 'page-order', history: 'page-history', damage: 'page-damage', 'damage-report': 'page-damage-report' };
  document.querySelectorAll('.drawer-nav [data-nav]').forEach(b => b.classList.toggle('current', pageOf[b.dataset.nav] === current));
  updateLineBadges();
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
  showToast('Pick a store first');
  showPage('page-login');
  return false;
}

const NAV_LABEL = { line: 'see the LINE orders', order: 'take an order', history: 'see the order history', damage: 'report damage', 'damage-report': 'see damage reports' };

/** No store chosen yet: ask which one in a popup, then carry on to `target`. */
function askStoreThen(target) {
  if (!state.stores || !state.stores.length) { requireStore(); return; }
  document.getElementById('store-pick-sub').textContent = `Which store do you want to ${NAV_LABEL[target] || 'open'} for?`;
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
    ensureOwner('Enter the PIN to open the Dashboard').then(ok => { if (ok) window.location.href = 'dashboard.html'; });
    return;
  }
  if (target === 'back') { goBack(); return; }
  if (!state.currentStore) { askStoreThen(target); return; }
  if (target === 'order') showPage('page-order');
  else if (target === 'history') openHistory();
  else if (target === 'damage') openDamage();
  else if (target === 'damage-report') openDamageReport();
  else if (target === 'line') openLineOrders();
  window.scrollTo(0, 0);
}

/* ================================================================
 *  REPORT DAMAGED GOODS (staff)
 *  Picks items in PACKS. "x3" sets are left out on purpose: a broken
 *  set is reported as its single packs. Nothing touches stock until
 *  the owner approves the report in the dashboard.
 * ================================================================ */
const DAMAGE_REASONS = ['แตก / รั่ว', 'หมดอายุ', 'บุบ / ฉลากเสีย', 'หาย', 'อื่นๆ']; // stored in the sheet as-is
const DAMAGE_REASON_EN = { 'แตก / รั่ว': 'Broken / leaking', 'หมดอายุ': 'Expired', 'บุบ / ฉลากเสีย': 'Dented / bad label', 'หาย': 'Missing', 'อื่นๆ': 'Other' };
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
  document.getElementById('damage-store-name').textContent = 'Report damage · ' + state.currentStore.name;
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
  }).join('') || '<div class="history-empty">This store has no products yet</div>';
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
    `<button type="button" class="reason-chip${state.damageReasons.includes(r) ? ' active' : ''}" aria-pressed="${state.damageReasons.includes(r)}" data-reason="${escapeHtml(r)}">${state.damageReasons.includes(r) ? ic('check') + ' ' : ''}${escapeHtml(DAMAGE_REASON_EN[r] || r)}</button>`).join('');
}

function renderDamageSummary() {
  const el = document.getElementById('damage-summary');
  const ids = Object.keys(state.damageCart);
  if (!ids.length) {
    el.innerHTML = '<div class="summary-empty">No items yet</div>';
    return;
  }
  el.innerHTML = ids.map(id => {
    const it = state.inventory.find(i => String(i.item_id) === id) || { item_name: id };
    return `<div class="summary-line"><span class="summary-line-name">${escapeHtml(it.item_name)}</span><span class="summary-line-amt">${state.damageCart[id]} packs</span></div>`;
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
  if (!out || out.base64.length >= 45000) throw new Error('Photo too large');
  out.dataUrl = `data:${out.mime};base64,${out.base64}`;
  return out;
}

async function handleDamagePhoto(file) {
  if (!file) return;
  try {
    state.damagePhoto = await prepareDamagePhoto(file);
    document.getElementById('damage-photo-img').src = state.damagePhoto.dataUrl;
    document.getElementById('damage-photo-preview').hidden = false;
    document.getElementById('btn-damage-photo').innerHTML = ic('camera') + ' Change photo';
  } catch (err) {
    showToast('Cannot use this photo — try another');
  }
}

/* ---------------- In-app camera ----------------
 * Chrome/Edge on Windows ignore the camera hint on <input type="file"> and only
 * show the file picker, so on the shop tablet (and computers) the photo is taken
 * here with getUserMedia. The shot goes through the same shrink step as a file. */
const camera = { stream: null, deviceId: localStorage.getItem('pos_camera_id') || '', blob: null, url: '' };
const REAR_CAM = /back|rear|environment|world|หลัง/i;

function useInAppCamera() {
  const mobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); // iPadOS reports as a Mac
  return !mobile && !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
}

function stopCameraStream() {
  if (camera.stream) camera.stream.getTracks().forEach(t => t.stop());
  camera.stream = null;
}

function cameraView(mode, msg) {
  document.getElementById('camera-video').hidden = mode !== 'live';
  document.getElementById('camera-shot').hidden = mode !== 'review';
  document.getElementById('camera-live').hidden = mode === 'review';
  document.getElementById('camera-review').hidden = mode !== 'review';
  document.getElementById('btn-camera-snap').disabled = mode !== 'live';
  const m = document.getElementById('camera-msg');
  m.hidden = !msg;
  m.textContent = msg || '';
}

async function startCamera() {
  if (camera.url) { URL.revokeObjectURL(camera.url); camera.url = ''; }
  camera.blob = null;
  stopCameraStream();
  cameraView('loading', 'Starting camera...');
  try {
    camera.stream = await openCameraStream(camera.deviceId);
  } catch (err) {
    // no permission or no camera: fall back to picking a file
    closeCamera();
    showToast(err && err.name === 'NotAllowedError'
      ? 'Camera blocked — allow it in the browser, or choose a file'
      : 'No camera found — choose a file');
    document.getElementById('input-damage-photo').click();
    return;
  }
  // Windows tablets ignore facingMode, so cameras are told apart by their names
  // (only readable once permission is granted): the first time, move to the rear one.
  let cams = [];
  try { cams = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput'); } catch (e) { /* none listed */ }
  camera.cams = cams;
  if (!camera.deviceId && cams.length > 1) {
    const rear = cams.find(c => REAR_CAM.test(c.label));
    if (rear && rear.deviceId !== currentCameraId()) {
      stopCameraStream();
      try { camera.stream = await openCameraStream(rear.deviceId); camera.deviceId = rear.deviceId; } catch (e) { camera.stream = await openCameraStream(''); }
    }
  }
  const video = document.getElementById('camera-video');
  video.srcObject = camera.stream;
  try { await video.play(); } catch (e) { /* autoplay attribute covers it */ }
  cameraView('live');
  document.getElementById('btn-camera-switch').hidden = cams.length < 2;
}

function openCameraStream(deviceId) {
  const size = { width: { ideal: 1280 }, height: { ideal: 960 } };
  const video = deviceId
    ? Object.assign({ deviceId: { exact: deviceId } }, size)
    : Object.assign({ facingMode: { ideal: 'environment' } }, size);
  return navigator.mediaDevices.getUserMedia({ video, audio: false }).catch(err => {
    // a remembered camera that is gone (unplugged, new id): forget it and take any
    if (deviceId && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError')) {
      camera.deviceId = '';
      localStorage.removeItem('pos_camera_id');
      return navigator.mediaDevices.getUserMedia({ video: Object.assign({ facingMode: { ideal: 'environment' } }, size), audio: false });
    }
    throw err;
  });
}

function currentCameraId() {
  const track = camera.stream && camera.stream.getVideoTracks()[0];
  return (track && track.getSettings && track.getSettings().deviceId) || '';
}

/** Next camera in the list; the choice is remembered on this device. */
function switchCamera() {
  const cams = camera.cams || [];
  if (cams.length < 2) return;
  const cur = currentCameraId() || camera.deviceId;
  const i = cams.findIndex(c => c.deviceId === cur);
  camera.deviceId = cams[(i + 1) % cams.length].deviceId;
  localStorage.setItem('pos_camera_id', camera.deviceId);
  startCamera();
}

function openCamera() {
  document.getElementById('modal-camera').classList.add('active');
  startCamera();
}

function closeCamera() {
  stopCameraStream();
  if (camera.url) { URL.revokeObjectURL(camera.url); camera.url = ''; }
  camera.blob = null;
  document.getElementById('camera-video').srcObject = null;
  document.getElementById('modal-camera').classList.remove('active');
}

function snapCamera() {
  const video = document.getElementById('camera-video');
  if (!video.videoWidth) return;
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext('2d').drawImage(video, 0, 0);
  canvas.toBlob(blob => {
    if (!blob) { showToast('Could not take the photo — try again'); return; }
    camera.blob = blob;
    camera.url = URL.createObjectURL(blob);
    document.getElementById('camera-shot').src = camera.url;
    stopCameraStream(); // the light goes off while reviewing
    cameraView('review');
  }, 'image/jpeg', 0.9);
}

async function useCameraShot() {
  if (!camera.blob) return;
  const file = new File([camera.blob], 'camera.jpg', { type: 'image/jpeg' });
  closeCamera();
  await handleDamagePhoto(file);
}

function clearDamagePhoto() {
  state.damagePhoto = null;
  document.getElementById('input-damage-photo').value = '';
  document.getElementById('damage-photo-preview').hidden = true;
  document.getElementById('btn-damage-photo').innerHTML = ic('camera') + ' Take photo';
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
    if (!items.length) { showToast('Pick the damaged items first'); return; }
    if (!state.damageReasons.length) { showToast('Pick at least one reason'); return; }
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
  btn.innerHTML = '<span class="spinner spinner-btn"></span>Sending...';
  try {
    const res = await apiPost('reportDamage', payload, { timeoutMs: 40000, retries: 2 });
    if (!res.ok) throw new Error(res.error || 'Not sent');
    state.lastDamageSubmit = null;
    resetDamageForm();
    showDamageResult(true, res, payload);
  } catch (err) {
    showDamageResult(false, { error: err.message || String(err) }, payload);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Send damage report';
  }
}

function showDamageResult(ok, res, payload) {
  const icon = document.getElementById('damage-result-icon');
  icon.innerHTML = ok ? ic('check') : ic('x');
  icon.className = 'result-icon ' + (ok ? 'ok' : 'fail');
  document.getElementById('damage-result-title').textContent = ok ? (res.duplicate ? 'Already sent' : 'Report sent') : 'Not sent';
  document.getElementById('damage-result-sub').textContent = ok
    ? 'Waiting for the owner to check it (stock not deducted yet)'
    : 'Everything you entered is still here. Tap Send again — it will not be sent twice.';
  const lines = (payload.items || []).map(it => {
    const inv = state.inventory.find(i => String(i.item_id) === String(it.item_id)) || { item_name: it.item_id };
    return `<div class="result-line"><span>${escapeHtml(inv.item_name)}</span><b>${it.qty} packs</b></div>`;
  }).join('');
  document.getElementById('damage-result-detail').innerHTML = ok
    ? `${lines}<div class="result-line"><span>Reason</span><b>${escapeHtml(payload.reason)}</b></div>${payload.photo_base64 ? '<div class="result-line"><span>Photo</span><b>Attached</b></div>' : ''}`
    : `<div class="result-error">${escapeHtml(String(res.error || 'Unknown error'))}</div>`;
  document.getElementById('btn-damage-result-retry').hidden = ok;
  document.getElementById('modal-damage-result').classList.add('active');
}

/* ================================================================
 *  DAMAGED GOODS REPORT (list)
 * ================================================================ */
function openDamageReport() {
  rememberBack();
  document.getElementById('damage-report-store-name').textContent = 'Damage reports · ' + state.currentStore.name;
  showPage('page-damage-report');
  loadDamageReports();
}

async function loadDamageReports() {
  const list = document.getElementById('damage-list');
  list.innerHTML = loadingHtml('Loading reports...');
  document.getElementById('damage-stats').innerHTML = '';
  try {
    const res = await apiGet('getDamageReports', { client_id: state.clientId, store_id: state.currentStore.store_id });
    if (!res.ok) throw new Error(res.error || 'load failed');
    state.damageReports = res.reports || [];
    renderDamageReports();
  } catch (err) {
    list.innerHTML = '<div class="history-empty">Could not load reports — tap reload</div>';
  }
}

const DAMAGE_STATUS = {
  'รอตรวจ': { cls: 'pending', label: 'Pending' },
  'บันทึกแล้ว': { cls: 'ok', label: 'Confirmed' },
  'ไม่อนุมัติ': { cls: 'void', label: 'Rejected' },
  'ยกเลิก': { cls: 'void', label: 'Cancelled' },
};

function renderDamageReports() {
  const listEl = document.getElementById('damage-list');
  const rows = state.damageReports.filter(r => state.damageScope === 'all' || r.mine);
  const counted = rows.filter(r => r.status === 'รอตรวจ' || r.status === 'บันทึกแล้ว');
  const today = bangkokNow().ymd;
  const sum = list => list.reduce((s, r) => s + Number(r.qty || 0), 0);
  const pending = rows.filter(r => r.status === 'รอตรวจ').length;
  document.getElementById('damage-stats').innerHTML = `
    <div class="history-stat"><span>Today</span><b>${sum(counted.filter(r => r.timestamp.slice(0, 10) === today))} packs</b></div>
    <div class="history-stat"><span>30 days</span><b>${sum(counted)} packs</b></div>
    <div class="history-stat"><span>Pending</span><b>${pending}</b></div>`;

  if (!rows.length) {
    listEl.innerHTML = `<div class="history-empty">${state.damageScope === 'mine' ? 'You have not reported anything here (30 days)' : 'No reports in the last 30 days'}</div>`;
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
      html += `<div class="history-date">${escapeHtml(date === today ? 'Today · ' + date : date)}</div>`;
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
          ${g.lines.some(l => l.has_photo) ? `<button class="damage-photo-btn" data-photo="${escapeHtml(r.damage_id)}" data-report="${escapeHtml(g.key)}">${ic('camera')} Photo</button>` : ''}
        </div>
        <div class="history-meta">Reported by ${escapeHtml(r.user_name || '-')}${r.mine ? ' (you)' : ''}${r.note ? ' · ' + escapeHtml(r.note) : ''}</div>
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
  status.innerHTML = '<span class="loading-row"><span class="spinner"></span>Loading photo...</span>';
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
    status.textContent = 'Could not load the photo';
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
  document.getElementById('btn-damage-photo').addEventListener('click', () => {
    // phones/iPads: their own camera app via the file input; Windows tablet: in-app camera
    if (useInAppCamera()) openCamera(); else document.getElementById('input-damage-photo').click();
  });
  document.getElementById('btn-camera-snap').addEventListener('click', snapCamera);
  document.getElementById('btn-camera-retake').addEventListener('click', () => startCamera());
  document.getElementById('btn-camera-use').addEventListener('click', useCameraShot);
  document.getElementById('btn-camera-cancel').addEventListener('click', closeCamera);
  document.getElementById('btn-camera-switch').addEventListener('click', switchCamera);
  document.getElementById('btn-camera-file').addEventListener('click', () => {
    closeCamera();
    document.getElementById('input-damage-photo').click();
  });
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
const SKIP_LABEL = { no_cost: 'Not counted (no cost price)', outsourced: 'Not counted (bought elsewhere)' };

function fmtBaht(n) {
  return Number(n || 0).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

async function showEarningDetail(courier) {
  const modal = document.getElementById('modal-earning');
  document.getElementById('earning-title').textContent = 'Earnings · ' + courier;
  document.getElementById('earning-sub').innerHTML = '<span class="loading-row"><span class="spinner"></span>Loading...</span>';
  document.getElementById('earning-body').innerHTML = '';
  modal.classList.add('active');
  try {
    const res = await apiGet('getCourierEarningDetail', { client_id: state.clientId, courier, pin_token: pinToken() });
    if (!res.ok) throw new Error(res.error || 'Could not load');
    // riders see which orders and how much each paid — not the sale/cost maths
    document.getElementById('earning-sub').textContent = '';
    document.getElementById('earning-body').innerHTML = res.orders.map(o => `
      <div class="earning-order">
        <div class="earning-order-head">
          <span>${escapeHtml(`${o.timestamp.slice(8, 10)}/${o.timestamp.slice(5, 7)} ${o.timestamp.slice(11, 16)}`)} · ${escapeHtml(o.customer_name || 'Walk-in customer')}</span>
          <b>${fmtBaht(o.commission)}</b>
        </div>
        ${o.lines.map(l => `
          <div class="earning-line">
            <span>${escapeHtml(l.item_name)} ×${escapeHtml(String(l.qty))}${l.outsourced ? ' <span class="muted">(bought elsewhere)</span>' : ''}</span>
            ${l.skipped ? `<span class="muted">${SKIP_LABEL[l.skipped] || 'Not counted'}</span>` : ''}
          </div>`).join('')}
      </div>`).join('') || '<div class="history-empty">No unpaid orders</div>';
    if (res.orders.length) {
      const total = res.total != null ? res.total : res.orders.reduce((s, o) => s + (o.commission || 0), 0);
      document.getElementById('earning-body').insertAdjacentHTML('beforeend', `
        <div class="earning-total">
          <span>Total · ${res.orders.length} orders</span>
          <b>${fmtBaht(total)}</b>
        </div>`);
    }
  } catch (err) {
    document.getElementById('earning-sub').textContent = 'Could not load: ' + (err.message || err);
  }
}

/* ================================================================
 *  LINE ORDERS — customers order in the shop's LINE OA (order/ page).
 *  They wait here until delivered; "Delivered" saves them as a normal
 *  order (Code.gs confirmLineOrder_ -> submitOrderV2_), so stock, the
 *  dashboard and courier earnings work exactly as for a POS order.
 *  Load: the bootstrap carries the waiting count; the list is fetched
 *  only on this page, and only the shop tablet re-checks in the
 *  background (every 2 min while visible) — every phone shares one
 *  Apps Script queue.
 * ================================================================ */
const LINE_POLL_MS = 120000;
state.linePending = {};
state.lineOrders = { pending: [], recent: [] };
state.lineSlipCache = {};
state.lineConfirm = null; // the order in the confirm popup

function updateLineBadges() {
  const sid = state.currentStore ? state.currentStore.store_id : '';
  const n = sid ? (state.linePending[sid] || 0)
    : Object.values(state.linePending || {}).reduce((a, b) => a + b, 0);
  document.querySelectorAll('[data-line-badge]').forEach(el => { el.textContent = n ? String(n) : ''; el.hidden = !n; });
  document.querySelectorAll('.btn-line-orders').forEach(el => { el.hidden = !n; });
}

function openLineOrders() {
  rememberBack();
  document.getElementById('line-store-name').textContent = 'LINE orders · ' + state.currentStore.name;
  showPage('page-line');
  renderLineOrders();
  loadLineOrders();
}

async function loadLineOrders({ quiet = false } = {}) {
  if (!state.currentStore || !state.user) return;
  const sid = state.currentStore.store_id;
  const list = document.getElementById('line-list');
  if (!quiet && !state.lineOrders.pending.length) list.innerHTML = loadingHtml('Loading LINE orders...');
  try {
    const res = await apiGet('getLineOrders', { client_id: state.clientId, store_id: sid }, { retries: quiet ? 0 : 1 });
    if (!res.ok) throw new Error(res.error || 'load failed');
    const before = state.linePending[sid] || 0;
    state.lineOrders = { pending: res.pending || [], recent: res.recent || [] };
    state.linePending[sid] = state.lineOrders.pending.length;
    if (quiet && state.linePending[sid] > before) showToast(`New LINE order (${state.linePending[sid]} waiting)`);
    updateLineBadges();
    renderLineOrders();
  } catch (err) {
    if (!quiet) list.innerHTML = '<div class="history-empty">Could not load LINE orders — tap reload</div>';
  }
}

function lineItemsText(o) {
  return (o.items || []).map(i => `${escapeHtml(i.item_name)} × ${escapeHtml(String(i.qty))}`).join(', ');
}

function lineCardHtml(o, waiting) {
  const pay = o.payment_method === 'โอน'
    ? (o.has_slip ? `<button class="damage-photo-btn" data-line-slip="${escapeHtml(o.line_order_id)}">${ic('image')} Slip</button>`
                  : '<span class="damage-status pending">No slip yet</span>')
    : '<span class="damage-status void">Cash</span>';
  const st = o.status === 'ส่งแล้ว' ? '<span class="damage-status ok">Delivered</span>'
    : o.status === 'ยกเลิก' ? '<span class="damage-status cancel">Cancelled</span>' : '';
  return `
    <div class="history-card line-card${state.lineJustDone === o.line_order_id ? ' line-just-done' : ''}">
      <div class="history-card-head">
        <span class="history-time">${escapeHtml(o.created_at.slice(11, 16))}</span>
        <b class="line-cust">${escapeHtml(o.customer_name || o.line_name || '-')}</b>
        <span class="line-total">฿${escapeHtml(fmtBaht(o.total))}</span>
      </div>
      <div class="line-items">${lineItemsText(o)}</div>
      <div class="history-meta">${escapeHtml(o.customer_address || '')}${o.customer_note ? ' · ' + escapeHtml(o.customer_note) : ''}</div>
      <div class="line-foot">
        ${o.customer_phone ? `<a class="line-phone" href="tel:${escapeHtml(o.customer_phone)}">${ic('phone')} ${escapeHtml(o.customer_phone)}</a>` : ''}
        ${pay} ${st}
        ${o.status === 'ส่งแล้ว' ? `<span class="history-meta">by ${escapeHtml(o.courier || '-')}</span>` : ''}
        ${o.status === 'ยกเลิก' && o.cancel_reason ? `<span class="history-meta">${escapeHtml(o.cancel_reason)}</span>` : ''}
      </div>
      ${waiting ? `<button class="btn-save line-deliver" data-line-confirm="${escapeHtml(o.line_order_id)}">${ic('check')} Delivered</button>` : ''}
    </div>`;
}

function renderLineOrders() {
  const { pending, recent } = state.lineOrders;
  document.getElementById('line-list').innerHTML = pending.length
    ? pending.map(o => lineCardHtml(o, true)).join('')
    : '<div class="history-empty">No LINE orders waiting</div>';
  document.getElementById('line-done-head').hidden = !recent.length;
  document.getElementById('line-done').innerHTML = recent.map(o => lineCardHtml(o, false)).join('');
}

async function showLineSlip(id) {
  const modal = document.getElementById('modal-photo');
  const img = document.getElementById('photo-view');
  const status = document.getElementById('photo-view-status');
  img.removeAttribute('src');
  img.alt = 'Transfer slip';
  status.innerHTML = '<span class="loading-row"><span class="spinner"></span>Loading slip...</span>';
  modal.classList.add('active');
  try {
    let uri = state.lineSlipCache[id];
    if (!uri) {
      const res = await apiGet('getLineSlip', { client_id: state.clientId, line_order_id: id });
      if (!res.ok) throw new Error(res.error);
      uri = state.lineSlipCache[id] = res.slip;
    }
    img.src = uri;
    status.textContent = '';
  } catch (err) {
    status.textContent = 'Could not load the slip';
  }
}

/** Same courier rule as a POS order: the tablet must pick, the owner may pick
 *  (starts on "me"), a rider is the courier. */
function renderLineCourier() {
  const self = document.getElementById('line-courier-self');
  const chips = document.getElementById('line-courier-chips');
  state.lineCourierId = '';
  const choices = state.storeDevice || isOwnerUser() ? (state.courierChoices || []) : [];
  if (!choices.length) {
    chips.hidden = true;
    self.innerHTML = `${ic('bike')} <b>${escapeHtml(myCourierName() || '-')}</b> <span class="muted">(you)</span>`;
    return;
  }
  const opts = state.storeDevice ? choices
    : [{ client_id: '', courier: myCourierName() + ' (me)' }].concat(choices.filter(c => c.courier !== myCourierName()));
  self.innerHTML = state.storeDevice ? '<span class="muted">Who delivered it? <span class="required-star">*</span></span>' : '<span class="muted">Delivered by:</span>';
  chips.hidden = false;
  chips.innerHTML = opts.map(c =>
    `<button type="button" class="courier-chip${!state.storeDevice && c.client_id === '' ? ' active' : ''}" data-courier-id="${escapeHtml(c.client_id)}">${ic('bike')} ${escapeHtml(c.courier)}</button>`).join('');
}

function openLineConfirm(id) {
  const o = state.lineOrders.pending.find(x => x.line_order_id === id);
  if (!o) return;
  state.lineConfirm = o;
  document.getElementById('line-confirm-sub').textContent = `${o.customer_name || o.line_name} · ฿${fmtBaht(o.total)} · ${PAY_LABEL_EN[o.payment_method] || o.payment_method}`;
  document.getElementById('line-confirm-detail').innerHTML = lineItemsText(o)
    + (o.payment_method === 'โอน' && !o.has_slip ? '<div class="stock-warning">The customer has not attached a transfer slip — check the payment first.</div>' : '');
  renderLineCourier();
  setLineBusy(false);
  document.getElementById('modal-line').classList.add('active');
}

function closeLineConfirm() {
  document.getElementById('modal-line').classList.remove('active');
  state.lineConfirm = null;
}

const LINE_CONFIRM_LABEL = '<svg class="ic" aria-hidden="true"><use href="#i-check"/></svg> Delivered — save order';
const LINE_CANCEL_LABEL = 'Cancel this order';

/** Locks the LINE modal while a save/cancel is running, so the button visibly
 *  reacts and nothing in the modal can be tapped twice. which = 'confirm' | 'cancel' | false */
function setLineBusy(which) {
  const modal = document.getElementById('modal-line');
  const ok = document.getElementById('btn-line-confirm');
  const cancel = document.getElementById('btn-line-cancel-order');
  modal.classList.toggle('line-busy', !!which);
  ok.classList.remove('btn-done');
  ok.disabled = cancel.disabled = document.getElementById('btn-line-close').disabled = !!which;
  ok.innerHTML = which === 'confirm' ? '<span class="spinner spinner-btn"></span>Saving...' : LINE_CONFIRM_LABEL;
  cancel.innerHTML = which === 'cancel' ? '<span class="spinner spinner-btn spinner-red"></span>Cancelling...' : LINE_CANCEL_LABEL;
}

async function confirmLineDelivered() {
  const o = state.lineConfirm;
  if (!o || document.getElementById('modal-line').classList.contains('line-busy')) return;
  if (state.storeDevice && !state.lineCourierId) { showToast('Pick who delivered it first'); return; }
  const btn = document.getElementById('btn-line-confirm');
  setLineBusy('confirm');
  try {
    // same order id on retry (client_uid LINE-<id> server-side), so retrying is safe
    const res = await apiPost('confirmLineOrder', {
      client_id: state.clientId, line_order_id: o.line_order_id, courier_client_id: state.lineCourierId || '',
    }, { timeoutMs: 30000, retries: 2 });
    if (!res.ok) throw new Error(res.error || 'Save failed');
    if (res.stock_after) applyStockAfter(res.stock_after);
    btn.innerHTML = '<span class="done-check"><svg class="ic" aria-hidden="true"><use href="#i-check"/></svg></span>Saved';
    btn.classList.add('btn-done');
    await new Promise(r => setTimeout(r, 900));
    closeLineConfirm();
    setLineBusy(false);
    showToast(`Saved ${res.order_id} · ${res.courier || ''}`);
    state.lineJustDone = o.line_order_id;
    setTimeout(() => { if (state.lineJustDone === o.line_order_id) state.lineJustDone = null; }, 2500);
    // move it to "finished" at once; the reload below brings the server's view
    const sid = state.currentStore.store_id;
    state.lineOrders.pending = state.lineOrders.pending.filter(x => x.line_order_id !== o.line_order_id);
    state.lineOrders.recent.unshift(Object.assign({}, o, { status: 'ส่งแล้ว', courier: res.courier || '' }));
    state.linePending[sid] = state.lineOrders.pending.length;
    updateLineBadges();
    renderLineOrders();
    loadLineOrders({ quiet: true });
  } catch (err) {
    setLineBusy(false);
    showToast('Could not save: ' + (err.message || err));
  }
}

async function cancelLineOrder() {
  const o = state.lineConfirm;
  if (!o || document.getElementById('modal-line').classList.contains('line-busy')) return;
  const reason = prompt('Cancel this LINE order? Reason (the customer sees it):', 'ร้านยกเลิก');
  if (reason === null) return;
  setLineBusy('cancel');
  try {
    const res = await apiPost('cancelLineOrder', { client_id: state.clientId, line_order_id: o.line_order_id, reason });
    if (!res.ok) throw new Error(res.error || 'Cancel failed');
    setLineBusy(false);
    closeLineConfirm();
    showToast('LINE order cancelled');
    loadLineOrders();
  } catch (err) {
    setLineBusy(false);
    showToast('Could not cancel: ' + (err.message || err));
  }
}

function bindLineOrders() {
  document.getElementById('btn-line-refresh').addEventListener('click', () => loadLineOrders());
  document.getElementById('page-line').addEventListener('click', e => {
    const c = e.target.closest('[data-line-confirm]');
    if (c) { openLineConfirm(c.dataset.lineConfirm); return; }
    const s = e.target.closest('[data-line-slip]');
    if (s) showLineSlip(s.dataset.lineSlip);
  });
  document.getElementById('line-courier-chips').addEventListener('click', e => {
    const b = e.target.closest('.courier-chip');
    if (!b) return;
    state.lineCourierId = b.dataset.courierId;
    document.querySelectorAll('#line-courier-chips .courier-chip').forEach(c => c.classList.toggle('active', c === b));
  });
  document.getElementById('btn-line-confirm').addEventListener('click', confirmLineDelivered);
  document.getElementById('btn-line-cancel-order').addEventListener('click', cancelLineOrder);
  document.getElementById('btn-line-close').addEventListener('click', closeLineConfirm);
  // background check: the shop tablet always, any phone while it has this page open
  setInterval(() => {
    if (document.visibilityState !== 'visible' || !state.user || !state.currentStore) return;
    const onPage = document.getElementById('page-line').classList.contains('active');
    if (state.storeDevice || onPage) loadLineOrders({ quiet: true });
  }, LINE_POLL_MS);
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
