/** ===================================================================
 *  POS Multi-Store v2 — Apps Script backend (rider app + owner dashboard)
 *
 *  v2 is deployed as its OWN Apps Script project with its OWN web-app URL,
 *  so the v1 project and the v1 app keep working untouched. See
 *  README_v2.md for the step-by-step switch-over.
 *
 *  ENVIRONMENTS (see RELEASE.md): the SAME file runs in two Apps Script projects.
 *   - production = project "POS v2" (PROD_SCRIPT_ID below) -> the real sheet.
 *   - staging    = any other project -> the sheet named in Project Settings >
 *     Script Properties > SS_ID. It refuses to start without it, and refuses
 *     the real sheet's id, so a test can never write into the shop's data.
 *
 *  V2 QUICK START (existing spreadsheet):
 *  1. script.google.com > New project, paste this whole file.
 *  2. Staging only: Project Settings > Script Properties > add SS_ID = the copy's id.
 *  3. Run `setupV2` once (adds the new columns/tabs, backfills DailyStats,
 *     installs the nightly/hourly triggers, prints the LineJs secret).
 *  4. Deploy > New deployment > Web app, Execute as: Me, Access: Anyone.
 *  5. Put the URL into GAS_URL in app.js and dashboard.js.
 *  6. In the Users tab type "Owner" in the permission column of the owner's row.
 *
 *  Original v1 notes follow.
 *
 *  SETUP (one time):
 *  1. Open the spreadsheet -> Extensions > Apps Script.
 *  2. Delete any starter code, paste this whole file in.
 *  3. In the toolbar function dropdown, select "setup" and click Run.
 *     (First run asks for permission - approve it.) This creates all
 *     tabs (Stores, Users, Inventory, Couriers) with headers and seed
 *     data, plus one separate Orders tab PER STORE (e.g. Orders_shop_a,
 *     Orders_shop_b) so each store's orders are kept apart.
 *  4. Deploy > New deployment > type "Web app".
 *     - Execute as: Me
 *     - Who has access: Anyone
 *  5. Copy the Web app URL and paste it into GAS_URL in app.js.
 *
 *  UPDATING AN EXISTING SHEET (features added after your first setup):
 *  Run these once each, from the function dropdown, instead of re-running
 *  `setup` (which only touches brand-new sheets):
 *    - `migrateBundlePricing`  — adds bundle_group/bundle_price to Inventory
 *    - `migrateImageColumns`   — adds logo_url/avatar_url/image_url columns
 *    - `migrateCostPrices`     — adds cost_price to Inventory (courier commission)
 *    - `migrateCommissionPaidColumn` — adds commission_paid to existing Orders_* tabs
*    - `migrateSettingsSheet`   — adds the Settings tab (courier_commission_rate) to an
*                                 existing spreadsheet
*    - `migrateCustomersSheet`  — adds the Customers tab (customer directory)
*    - `migrateCustomerOrderColumns` — adds customer_name/phone/address/note to
*                                 existing Orders_* tabs
 *    - `migrateClientUidColumn` — adds client_uid to existing Orders_* tabs (makes a
 *                                 retry after a dropped connection duplicate-safe)
 *    - `migrateAvatarUrls`     — re-saves old-format avatar photos as data URIs
 *    - `fixUsersSheet`         — repairs the Users sheet if columns ever get
 *                                 out of sync with their headers
 * =================================================================== */

// Which spreadsheet this project works on.
//   - while testing: the ID of a COPY of POS_MultiStore_Database
//     (File > Make a copy, then take the ID from the copy's URL)
//   - when switching over for real: the real one, 1S2AXBIOSbLNGOUU3kD23H6j-ZP0ttsou8kDkSOkuFcA
// Production is recognised by the Apps Script project's own id, so the code is
// byte-identical in both environments and nothing has to be edited per release.
const PROD_SCRIPT_ID = '1XO1ETl3Wuvm12cz6_teQUPJjxIReRzq-UiHv1SvCNHyUCSWPMYFcmI07'; // project "POS v2"
const PROD_SS_ID = '1S2AXBIOSbLNGOUU3kD23H6j-ZP0ttsou8kDkSOkuFcA';               // POS_MultiStore_Database (real)

const SHEET_STORES = 'Stores';
const SHEET_USERS = 'Users';
const SHEET_INVENTORY = 'Inventory';
const SHEET_COURIERS = 'Couriers';
const SHEET_SETTINGS = 'Settings'; // key/value config the owner can edit directly in the sheet
const SHEET_CUSTOMERS = 'Customers'; // customer directory - see upsertCustomerIfNeeded_
const ORDERS_PREFIX = 'Orders_'; // each store gets its own tab: Orders_<store_id>
const ORDERS_HEADERS = [
  'order_id', 'timestamp', 'store_id', 'client_id', 'user_name',
  'customer_name', 'customer_phone', 'customer_address', 'customer_note',
  // customer_* columns are a SNAPSHOT of what was known/typed at the moment this
  // order was saved (see upsertCustomerIfNeeded_) - they stay accurate for this
  // delivery even if the customer's address in the Customers sheet changes later.
  'items_json', 'item_summary', 'total', 'courier', 'status',
  'commission_paid', // TRUE once the owner has paid out this order's courier commission
  'client_uid',      // random id generated by the phone per save attempt - lets a
                     // retry after a dropped connection re-use the same row instead
                     // of creating a duplicate order (see submitOrder)
  // v2:
  'after_hours',     // TRUE = saved while the shop was closed (StoreHours / StoreHolidays)
  'outsourced',      // items bought from another shop because stock ran out (text)
  'stock_json',      // [{item_id, qty}] packs actually deducted — restored exactly on void
  'courier_client_id', // app user who delivered it (courier = that user's courier name)
  'payment_method',  // 'โอน' / 'เงินสด' as picked in the bill (blank on orders before 2026-12)
  'edited_from',     // order_id this row replaced (see editOrderV2_)
  'edit_note',       // "Replaced by <new id> · by <name> · <time>" / "Payment changed: Cash → Transfer · by …"
];
const ORDER_EDIT_COLUMNS = ['edited_from', 'edit_note'];

// what the app sends -> what the sheet shows; anything else is stored blank
const PAYMENT_LABELS = { transfer: 'โอน', cash: 'เงินสด' };
function paymentLabel_(v) {
  const k = String(v || '').trim().toLowerCase();
  if (PAYMENT_LABELS[k]) return PAYMENT_LABELS[k];
  const hit = Object.keys(PAYMENT_LABELS).find(x => PAYMENT_LABELS[x] === String(v || '').trim());
  return hit ? PAYMENT_LABELS[hit] : '';
}

// status values written into the Orders_* sheets
const ORDER_STATUS_SAVED = 'บันทึกแล้ว';
const ORDER_STATUS_VOID = 'ยกเลิก';

function isProd_() {
  try { return ScriptApp.getScriptId() === PROD_SCRIPT_ID; } catch (e) { return false; }
}

function envName_() {
  return isProd_() ? 'production' : 'staging';
}

/** Which spreadsheet this project works on. Staging must name its own copy in
 *  Script Properties and can never be pointed at the real sheet. */
function sheetId_() {
  const fromProps = String(PropertiesService.getScriptProperties().getProperty('SS_ID') || '').trim();
  if (isProd_()) return fromProps || PROD_SS_ID;
  if (!fromProps) throw new Error('staging: ยังไม่ได้ตั้ง SS_ID ใน Project Settings > Script Properties');
  if (fromProps === PROD_SS_ID) throw new Error('staging ห้ามใช้ Sheet จริง — ตั้ง SS_ID เป็นสำเนาทดสอบ');
  return fromProps;
}

function getSS_() {
  return SpreadsheetApp.openById(sheetId_());
}

/** ================== ONE-TIME SETUP ================== */
function setup() {
  const ss = getSS_();

  // remove default "Sheet1" once real tabs exist
  const defaultSheet = ss.getSheetByName('Sheet1');

  // logo_url: relative/absolute path to a real logo image (e.g. "images/stores/shop_a.png").
  // Leave blank to keep showing the colored circle + logo_emoji as before.
  const storeRows = [
    ['shop_a', 'ผู้ชายขายน้ำ', '💧', '#8B7FD6', true, ''],
    ['shop_b', 'นาแบะโอนลี่', '🍘', '#8B7FD6', true, ''],
  ];

  ensureSheet_(ss, SHEET_STORES, ['store_id', 'name', 'logo_emoji', 'color', 'active', 'logo_url'], storeRows);

  // avatar_url is filled in automatically when a user uploads a profile photo
  // from the "new user" screen (saved to Google Drive, see doPost/registerUser).
  ensureSheet_(ss, SHEET_USERS, ['client_id', 'name', 'permission', 'created_at', 'last_seen', 'avatar_url'], []);

  // bundle_group / bundle_price: items that share the same bundle_group pool their
  // quantities together — every complete group of 3 (across sizes) is charged at
  // bundle_price, the leftover (0-2 pcs) at the item's own regular price. Leave both
  // blank for items that don't have a bundle promo.
  // image_url: relative/absolute path to a product photo (e.g. "images/products/ammarit600.png").
  // Leave blank to keep showing the plain colored box as before.
  // cost_price: what the shop pays per pack — used only for the courier commission
  // panel (see getCourierEarnings_ / doGet action=getCourierEarnings). Leave blank
  // for items where cost isn't tracked; they're simply skipped in that calculation.
  ensureSheet_(ss, SHEET_INVENTORY, [
    'store_id', 'item_id', 'item_name', 'price', 'sort_order', 'active', 'bundle_group', 'bundle_price', 'image_url', 'cost_price',
  ], [
    ['shop_a', 'a1', 'Ammarit 600ml x3', 110, 1, true, '', '', '', 75],
    ['shop_a', 'a2', 'Ammarit 1500ml x3', 110, 2, true, '', '', '', 75],
    ['shop_a', 'a3', 'Ammarit 600ml', 40, 3, true, 'ammarit_single', 110, '', 25],
    ['shop_a', 'a4', 'Ammarit 1500ml', 40, 4, true, 'ammarit_single', 110, '', 25],
    ['shop_a', 'a5', 'Crystal 600ml', 55, 5, true, '', '', '', 43.0588],
    ['shop_a', 'a6', 'Crystal 1500ml', 55, 6, true, '', '', '', 43.0588],
    ['shop_a', 'a7', 'Singha 600ml', 55, 7, true, '', '', '', ''],
    ['shop_a', 'a8', 'Singha 1500ml', 55, 8, true, '', '', '', ''],
    ['shop_a', 'a9', 'Ammarit 300ml', 40, 9, true, 'ammarit_single', 110, '', 25],
    ['shop_b', 'b1', 'นาแบะเล็ก', 59, 1, true, '', '', '', ''],
    ['shop_b', 'b2', 'นาแบะใหญ่', 79, 2, true, '', '', '', ''],
    ['shop_b', 'b3', 'ข้าว', 10, 3, true, '', '', '', ''],
  ]);

  ensureSheet_(ss, SHEET_COURIERS, ['courier_id', 'name', 'active'], [
    ['c1', 'ไนซ์', true],
    ['c2', 'เอฟ', true],
    ['c3', 'เทพ', true],
  ]);

  // courier_commission_rate: fraction (0-1) of each line's profit margin (sale
  // price minus cost_price) paid out to the courier — see computeCourierEarnings_.
  // Edit the value cell in this sheet any time to change the payout ratio; no
  // code change or redeploy needed. 0.8 was chosen 2026-09 so that a standard
  // Ammarit x3 set (price 100, cost_price 75, margin 25) pays exactly 20.-/round
  // after the price was cut from 110 to 100.
  ensureSheet_(ss, SHEET_SETTINGS, ['setting_key', 'setting_value'], [
    ['courier_commission_rate', 0.8],
  ]);

  // Customer directory used by the "checkout" popup (see doGet action=getCustomers
  // and upsertCustomerIfNeeded_): typing a name/phone that matches a row here
  // auto-fills address/phone/note; typing one that doesn't match offers to add
  // a new row. address/phone/note may be blank for a walk-in customer that was
  // never saved here - only the order's own customer_* snapshot columns get filled then.
  ensureSheet_(ss, SHEET_CUSTOMERS, ['customer_id', 'name', 'phone', 'address', 'note', 'created_at'], []);

  // one Orders tab per store, kept fully separate from each other
  storeRows.forEach(row => {
    const storeId = row[0];
    ensureSheet_(ss, ORDERS_PREFIX + storeId, ORDERS_HEADERS, []);
  });

  // legacy single "Orders" tab from an earlier version of this script -
  // safe to remove only if it's still empty (no real data in it)
  const legacyOrders = ss.getSheetByName('Orders');
  if (legacyOrders && legacyOrders.getLastRow() <= 1) ss.deleteSheet(legacyOrders);

  if (defaultSheet) ss.deleteSheet(defaultSheet);

  SpreadsheetApp.flush();
}

/** Returns (creating if needed) the Orders tab that belongs to a given store_id. */
function getOrdersSheet_(ss, storeId) {
  return ensureSheet_(ss, ORDERS_PREFIX + storeId, ORDERS_HEADERS, []);
}

/** ================== ONE-TIME MIGRATION (only needed if Inventory already
 *  existed before bundle pricing was added) ================== */
function migrateBundlePricing() {
  const ss = getSS_();
  const sh = ss.getSheetByName(SHEET_INVENTORY);
  const values = sh.getDataRange().getValues();
  const headers = values[0];

  let bundleGroupCol = headers.indexOf('bundle_group');
  let bundlePriceCol = headers.indexOf('bundle_price');

  if (bundleGroupCol === -1) {
    sh.getRange(1, headers.length + 1).setValue('bundle_group');
    bundleGroupCol = headers.length;
    headers.push('bundle_group');
  }
  if (bundlePriceCol === -1) {
    sh.getRange(1, headers.length + 1).setValue('bundle_price');
    bundlePriceCol = headers.length;
    headers.push('bundle_price');
  }

  const itemIdCol = headers.indexOf('item_id');
  const ammaritSingles = ['a3', 'a4', 'a9']; // Ammarit 600ml / 1500ml / 300ml (single pieces, 40.- each)

  for (let r = 1; r < values.length; r++) {
    if (ammaritSingles.includes(values[r][itemIdCol])) {
      sh.getRange(r + 1, bundleGroupCol + 1).setValue('ammarit_single');
      sh.getRange(r + 1, bundlePriceCol + 1).setValue(110);
    }
  }

  SpreadsheetApp.flush();
}

/** ================== ONE-TIME MIGRATION (only needed if Stores/Users/Inventory
 *  already existed before the image columns were added) ================== */
function migrateImageColumns() {
  const ss = getSS_();
  addColumnIfMissing_(ss.getSheetByName(SHEET_STORES), 'logo_url');
  addColumnIfMissing_(ss.getSheetByName(SHEET_USERS), 'avatar_url');
  addColumnIfMissing_(ss.getSheetByName(SHEET_INVENTORY), 'image_url');
  SpreadsheetApp.flush();
}

/** ================== ONE-TIME MIGRATION (only needed if Inventory already
 *  existed before cost_price was added) — adds the column if missing and fills
 *  in the known cost for Ammarit/Crystal items (used by the courier commission
 *  panel). Items without a known cost (e.g. Singha) are left blank on purpose
 *  and are simply skipped in the commission calculation. Safe to re-run. */
function migrateCostPrices() {
  const ss = getSS_();
  const sh = ss.getSheetByName(SHEET_INVENTORY);
  addColumnIfMissing_(sh, 'cost_price');

  const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  const itemIdCol = headers.indexOf('item_id') + 1;
  const costCol = headers.indexOf('cost_price') + 1;
  if (itemIdCol === 0 || costCol === 0 || sh.getLastRow() < 2) return;

  const KNOWN_COSTS = {
    a1: 75, a2: 75,       // Ammarit 600ml/1500ml x3 pack (3 x 25)
    a3: 25, a4: 25, a9: 25, // Ammarit 600ml/1500ml/300ml single
    a5: 43.0588, a6: 43.0588, // Crystal 600ml/1500ml
  };

  const itemIds = sh.getRange(2, itemIdCol, sh.getLastRow() - 1, 1).getValues();
  itemIds.forEach((row, i) => {
    const itemId = row[0];
    if (KNOWN_COSTS.hasOwnProperty(itemId)) {
      sh.getRange(i + 2, costCol).setValue(KNOWN_COSTS[itemId]);
    }
  });
  SpreadsheetApp.flush();
}

/** ================== ONE-TIME MIGRATION (only needed if an Orders_<store>
 *  tab already existed before commission_paid was added) — adds the column to
 *  every existing Orders_* tab. New tabs created after this point already get
 *  it automatically via ORDERS_HEADERS. Safe to re-run. */
function migrateCommissionPaidColumn() {
  const ss = getSS_();
  ss.getSheets().forEach(sh => {
    if (sh.getName().indexOf(ORDERS_PREFIX) === 0) {
      addColumnIfMissing_(sh, 'commission_paid');
    }
  });
  SpreadsheetApp.flush();
}

/** ================== ONE-TIME MIGRATION (only needed if the spreadsheet
 *  was created before the Settings tab existed) — adds it with the current
 *  default commission rate, without touching anything else. Safe to re-run:
 *  if the Settings tab (or the courier_commission_rate row) already exists,
 *  this leaves whatever value the owner has since typed in alone. */
function migrateSettingsSheet() {
  const ss = getSS_();
  ensureSheet_(ss, SHEET_SETTINGS, ['setting_key', 'setting_value'], [
    ['courier_commission_rate', 0.8],
  ]);
  SpreadsheetApp.flush();
}

/** ================== ONE-TIME MIGRATION (only needed if the spreadsheet
 *  was created before the Customers tab existed) — adds it, empty. Safe to
 *  re-run: does nothing if the tab is already there. */
function migrateCustomersSheet() {
  const ss = getSS_();
  ensureSheet_(ss, SHEET_CUSTOMERS, ['customer_id', 'name', 'phone', 'address', 'note', 'created_at'], []);
  SpreadsheetApp.flush();
}

/** ================== ONE-TIME MIGRATION (only needed if an Orders_<store>
 *  tab already existed before the customer_* columns were added) — adds the
 *  4 columns to every existing Orders_* tab. New tabs created after this
 *  point already get them automatically via ORDERS_HEADERS. Safe to re-run;
 *  existing order rows simply get blank values in the new columns (there's
 *  no way to know who ordered them retroactively). */
function migrateCustomerOrderColumns() {
  const ss = getSS_();
  ss.getSheets().forEach(sh => {
    if (sh.getName().indexOf(ORDERS_PREFIX) === 0) {
      addColumnIfMissing_(sh, 'customer_name');
      addColumnIfMissing_(sh, 'customer_phone');
      addColumnIfMissing_(sh, 'customer_address');
      addColumnIfMissing_(sh, 'customer_note');
    }
  });
  SpreadsheetApp.flush();
}

/** ================== ONE-TIME MIGRATION — adds the client_uid column to every
 *  existing Orders_* tab (used for duplicate-safe retries). Safe to re-run. */
function migrateClientUidColumn() {
  const ss = getSS_();
  ss.getSheets().forEach(sh => {
    if (sh.getName().indexOf(ORDERS_PREFIX) === 0) {
      addColumnIfMissing_(sh, 'client_uid');
    }
  });
  SpreadsheetApp.flush();
}

function addColumnIfMissing_(sh, headerName) {
  const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  if (headers.indexOf(headerName) === -1) {
    sh.getRange(1, headers.length + 1).setValue(headerName);
  }
}

/** ================== ONE-TIME REPAIR (only needed if the Users sheet's
 *  columns got out of sync — e.g. `addColumnIfMissing_` added a header past a
 *  blank leftover column, so the header text and the actual data ended up in
 *  different columns). Rebuilds the sheet with clean, correctly-matched
 *  columns: client_id, name, permission, created_at, last_seen, avatar_url.
 *  It finds avatar photo data by content (a data: URI or a Drive link) even
 *  if its header text is missing/blank, so no data gets lost. Safe to run
 *  more than once. */
function fixUsersSheet() {
  const ss = getSS_();
  const sh = ss.getSheetByName(SHEET_USERS);
  const values = sh.getDataRange().getValues();
  if (values.length === 0) return;

  const oldHeaders = values[0];
  const col_ = (name) => oldHeaders.indexOf(name);

  let avatarColIdx = col_('avatar_url');
  if (avatarColIdx === -1) {
    // header text is missing/blank somewhere - find the column that actually
    // holds avatar-looking data instead
    outer:
    for (let c = 0; c < oldHeaders.length; c++) {
      for (let r = 1; r < values.length; r++) {
        const v = String(values[r][c] || '');
        if (v.indexOf('data:') === 0 || v.indexOf('drive.google.com') !== -1 || v.indexOf('googleusercontent.com') !== -1) {
          avatarColIdx = c;
          break outer;
        }
      }
    }
  }

  const newHeaders = ['client_id', 'name', 'permission', 'created_at', 'last_seen', 'avatar_url'];
  const idx = {
    client_id: col_('client_id'), name: col_('name'), permission: col_('permission'),
    created_at: col_('created_at'), last_seen: col_('last_seen'),
  };

  const newRows = values.slice(1).map(row => [
    idx.client_id > -1 ? row[idx.client_id] : '',
    idx.name > -1 ? row[idx.name] : '',
    idx.permission > -1 ? row[idx.permission] : '',
    idx.created_at > -1 ? row[idx.created_at] : '',
    idx.last_seen > -1 ? row[idx.last_seen] : '',
    avatarColIdx > -1 ? row[avatarColIdx] : '',
  ]);

  sh.clear();
  sh.getRange(1, 1, 1, newHeaders.length).setValues([newHeaders]);
  if (newRows.length) sh.getRange(2, 1, newRows.length, newHeaders.length).setValues(newRows);
  sh.setFrozenRows(1);
  SpreadsheetApp.flush();
}

function ensureSheet_(ss, name, headers, seedRows) {
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0) {
    sh.appendRow(headers);
    sh.setFrozenRows(1);
    if (seedRows.length) sh.getRange(2, 1, seedRows.length, headers.length).setValues(seedRows);
  }
  return sh;
}

/** ================== HELPERS ================== */

/** Reads one numeric value out of the Settings tab (setting_key/setting_value
 *  columns), e.g. getSettingNumber_(ss, 'courier_commission_rate', 0.57).
 *  Falls back to defaultValue if the Settings tab, the row, or a parseable
 *  number isn't there yet (e.g. before migrateSettingsSheet has been run) -
 *  so this is always safe to call even on an older spreadsheet. */
function getSettingNumber_(ss, key, defaultValue) {
  const sh = ss.getSheetByName(SHEET_SETTINGS);
  if (!sh) return defaultValue;
  const rows = sheetToObjects_(sh);
  const row = rows.find(r => String(r.setting_key || '').trim() === key);
  if (!row) return defaultValue;
  const n = Number(row.setting_value);
  return isNaN(n) ? defaultValue : n;
}

function sheetToObjects_(sh) {
  const values = sh.getDataRange().getValues();
  if (values.length < 2) return [];
  const headers = values[0];
  return values.slice(1)
    .filter(row => row.some(c => c !== '' && c !== null))
    .map(row => {
      const obj = {};
      headers.forEach((h, i) => (obj[h] = row[i]));
      return obj;
    });
}

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// new Date().toISOString() always returns UTC time (the trailing "Z"), which
// is 7 hours behind Thailand — that's why timestamps in the sheet looked
// "wrong". This formats using the Asia/Bangkok timezone instead so what's
// written matches the real local time.
function nowIso_() {
  return Utilities.formatDate(new Date(), 'Asia/Bangkok', 'yyyy-MM-dd HH:mm:ss');
}

// Sheets can hand back a checkbox column as a real boolean or, if someone typed
// it in by hand, as the text "TRUE" - treat either as true.
function isTrue_(v) {
  return v === true || String(v).trim().toUpperCase() === 'TRUE';
}

/** ================== AVATAR STORAGE ==================
 *  Three different Google Drive hotlink formats were all tried and all turned
 *  out unreliable when embedded as an <img> from an outside website (and
 *  returning a raw Blob from doGet isn't supported by Apps Script Web Apps —
 *  it errors with "script completed but the return value isn't a supported
 *  result type"). The reliable fix: skip external hosting entirely and store
 *  the photo as a data: URI directly in the Users sheet. The browser renders
 *  a data: URI instantly with zero extra network requests, so there's nothing
 *  that can fail to load. The photo is already resized/compressed client-side
 *  (app.js) before it gets here, so the resulting string comfortably fits in
 *  a single Sheets cell (well under the ~50,000 character cell limit). */
function buildAvatarDataUri_(base64Data, mimeType) {
  return 'data:' + (mimeType || 'image/jpeg') + ';base64,' + base64Data;
}

/** ================== ONE-TIME MIGRATION (only needed if avatars were saved
 *  using an older Drive-hotlink URL format from an earlier version of this
 *  script — re-downloads the photo from Drive and re-saves it as a data: URI
 *  in the sheet, so nobody has to re-upload their photo). */
function migrateAvatarUrls() {
  const ss = getSS_();
  const sh = ss.getSheetByName(SHEET_USERS);
  const values = sh.getDataRange().getValues();
  const headers = values[0];
  const avatarCol = headers.indexOf('avatar_url');
  if (avatarCol === -1) return;

  for (let r = 1; r < values.length; r++) {
    const url = String(values[r][avatarCol] || '');
    if (url.startsWith('data:')) continue; // already migrated

    const match = url.match(/thumbnail\?id=([^&]+)/)
      || url.match(/googleusercontent\.com\/d\/([^/?&]+)/)
      || url.match(/[?&]id=([^&]+)/);
    if (!match) continue;

    try {
      const blob = DriveApp.getFileById(match[1]).getBlob();
      const dataUri = buildAvatarDataUri_(Utilities.base64Encode(blob.getBytes()), blob.getContentType());
      sh.getRange(r + 1, avatarCol + 1).setValue(dataUri);
    } catch (err) {
      // file may no longer exist / not accessible - leave the cell as-is
    }
  }
  SpreadsheetApp.flush();
}

/** ================== BUNDLE PRICING ==================
 *  Items that share the same bundle_group (e.g. Ammarit 600ml / 1500ml / 300ml,
 *  all sold single at 40.-) pool their quantities together: every complete group
 *  of 3 pieces (any mix of sizes) is charged bundle_price (110.-), the remaining
 *  0-2 pieces are charged at each item's own regular price. */
function calcBundleTotal_(qty, singlePrice, bundlePrice) {
  if (!bundlePrice) return qty * singlePrice;
  const bundles = Math.floor(qty / 3);
  const rem = qty % 3;
  return bundles * bundlePrice + rem * singlePrice;
}

/** Computes a line_total for every item in the order, pooling qty across items
 *  that share the same bundle_group before applying bundle pricing, then splits
 *  the group's total back across each item's line proportionally (remainder on
 *  the last line so the lines always sum exactly to the group/order total).
 *  invById: { item_id: { bundle_group, bundle_price, ... } } from the Inventory sheet. */
function calcLineTotals_(items, invById) {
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
    const groupTotal = calcBundleTotal_(g.qty, g.singlePrice, g.bundlePrice);
    let allocated = 0;
    g.indices.forEach((idx, i) => {
      const qty = Number(items[idx].qty || 0);
      let lt;
      if (i === g.indices.length - 1) {
        lt = Number((groupTotal - allocated).toFixed(2)); // remainder absorbs rounding drift
      } else {
        lt = Number(((groupTotal * qty) / g.qty).toFixed(2));
        allocated += lt;
      }
      lineTotals[idx] = lt;
    });
  });

  return lineTotals;
}

/** ===================================================================
 *  V2 — everything below this line is new or rewritten for v2.
 *  (dashboard, stock, damaged goods, store hours, LineJs relay,
 *   locking, daily summaries, archiving, backups, error log)
 * =================================================================== */

const TZ = 'Asia/Bangkok';

const SHEET_MOVES = 'StockMoves';
const SHEET_DAMAGED = 'Damaged';
const SHEET_HOURS = 'StoreHours';
const SHEET_HOLIDAYS = 'StoreHolidays';
const SHEET_DAILY = 'DailyStats';
const SHEET_ERRORS = 'ErrorLog';
const SHEET_LINEJS_CMDS = 'LineJsCommands';

const MOVES_HEADERS = ['timestamp', 'store_id', 'item_id', 'item_name', 'change', 'balance_after', 'type', 'ref', 'user_name', 'note', 'total_price', 'unit_cost'];
const DAMAGED_HEADERS = ['damage_id', 'timestamp', 'store_id', 'item_id', 'item_name', 'qty', 'reason', 'note', 'cost_loss', 'stock_deducted', 'stock_item_id', 'user_name', 'status',
  // staff reports (rider app): one report = one row per item, sharing report_id;
  // the photo (data: URI) is stored on the report's first row only
  'report_id', 'client_id', 'photo', 'approved_by', 'approved_at'];
// Damaged.status values. ORDER_STATUS_SAVED ('บันทึกแล้ว') = confirmed (stock deducted);
// ORDER_STATUS_VOID ('ยกเลิก') = cancelled after confirming (stock given back).
const DAMAGE_PENDING = 'รอตรวจ';      // reported by staff, waiting for the owner — no stock change yet
const DAMAGE_REJECTED = 'ไม่อนุมัติ'; // owner rejected a staff report — never touched stock
const DAMAGE_REPORT_DAYS = 30;        // how far back the rider app's damage report list goes
const HOURS_HEADERS = ['store_id', 'day', 'open_time', 'close_time', 'closed'];
const HOLIDAYS_HEADERS = ['date', 'store_id', 'note'];
const DAILY_HEADERS = ['date', 'store_id', 'dim', 'key', 'label', 'orders', 'qty', 'revenue', 'cost', 'revenue_costed', 'after_hours', 'outsourced', 'voided'];
const DAILY_FIELDS = ['orders', 'qty', 'revenue', 'cost', 'revenue_costed', 'after_hours', 'outsourced', 'voided'];
const ERRORS_HEADERS = ['timestamp', 'where', 'message', 'stack', 'extra'];
const LINEJS_CMD_HEADERS = ['cmd_id', 'created_at', 'cmd', 'payload_json', 'status', 'result', 'done_at', 'user_name'];
const LINEJS_COMMANDS = ['run_now', 'stop', 'set_config', 'set_text'];

const DAY_NAMES_TH = ['อาทิตย์', 'จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์'];
const DASH_CACHE_KEY = 'dash_v2';

/** ================== V2 SETUP (run once from the editor) ==================
 *  Safe to re-run any number of times — it only ADDS what is missing and never
 *  overwrites a value the owner has already typed in. It does the following:
 *   - Inventory: adds stock_item_id / stock_per_unit / stock_qty / low_stock_alert
 *     and links every "<name> x3" pack to its single "<name>" item (×3 packs)
 *   - every Orders_* tab: adds after_hours / outsourced / stock_json
 *   - creates StockMoves, Damaged, StoreHours (08:00-20:00 every day to start
 *     with — change it from the dashboard), StoreHolidays, DailyStats, ErrorLog,
 *     LineJsCommands
 *   - Settings: adds linejs_store_id, archive_after_days, dashboard_cache_seconds,
 *     low_stock_default, alert_email
 *   - generates the LineJs secret (printed in the execution log)
 *   - fills DailyStats from the orders already in the sheet
 *   - installs the nightly + hourly triggers */
function setupV2() {
  const ss = getSS_();

  const inv = ss.getSheetByName(SHEET_INVENTORY);
  ['stock_item_id', 'stock_per_unit', 'stock_qty', 'low_stock_alert'].forEach(h => addColumnIfMissing_(inv, h));
  // category: the brand tab an item sits under on the tablet layout. Blank =
  // guessed from the item name by the app (Ammarit -> อำมฤต, ...).
  addColumnIfMissing_(inv, 'category');
  linkPackItems_(inv);

  // courier_name: what this app user is called as a courier (e.g. "F เอง" -> "เอฟ"),
  // so old orders under the old courier names and new ones add up together.
  // Blank = use the user's own name.
  addColumnIfMissing_(ss.getSheetByName(SHEET_USERS), 'courier_name');
  // device approval (see DEVICE APPROVAL): blank = approved, so every phone
  // that is already registered keeps working
  addColumnIfMissing_(ss.getSheetByName(SHEET_USERS), 'status');

  ss.getSheets().forEach(sh => {
    if (sh.getName().indexOf(ORDERS_PREFIX) === 0) {
      ['after_hours', 'outsourced', 'stock_json', 'courier_client_id', 'payment_method'].concat(ORDER_EDIT_COLUMNS).forEach(h => addColumnIfMissing_(sh, h));
    }
  });

  ensureTextSheet_(ss, SHEET_MOVES, MOVES_HEADERS, ['timestamp', 'store_id', 'item_id', 'type', 'ref']);
  ensureDamagedSheet_(ss);
  ensureTextSheet_(ss, SHEET_DAILY, DAILY_HEADERS, ['date', 'store_id', 'dim', 'key', 'label']);
  ensureTextSheet_(ss, SHEET_ERRORS, ERRORS_HEADERS, ['timestamp']);
  ensureTextSheet_(ss, SHEET_LINEJS_CMDS, LINEJS_CMD_HEADERS, ['cmd_id', 'created_at', 'done_at']);
  ensureTextSheet_(ss, SHEET_HOLIDAYS, HOLIDAYS_HEADERS, ['date', 'store_id']);
  // LINE ordering: LineOrders / LineCustomers / LineSlips, and the per-store
  // LINE settings in Stores (filled in by the owner; blank = not on LINE yet)
  ensureLineSheets_(ss);
  LINE_STORE_COLUMNS.forEach(h => addColumnIfMissing_(ss.getSheetByName(SHEET_STORES), h));
  const hoursSh = ensureTextSheet_(ss, SHEET_HOURS, HOURS_HEADERS, ['store_id', 'open_time', 'close_time']);
  if (hoursSh.getLastRow() < 2) {
    const rows = [];
    sheetToObjects_(ss.getSheetByName(SHEET_STORES)).forEach(s => {
      for (let d = 0; d < 7; d++) rows.push([String(s.store_id), d, '08:00', '20:00', false]);
    });
    if (rows.length) hoursSh.getRange(2, 1, rows.length, HOURS_HEADERS.length).setValues(rows);
  }

  const settings = ensureSheet_(ss, SHEET_SETTINGS, ['setting_key', 'setting_value'], []);
  const existing = sheetToObjects_(settings).map(r => String(r.setting_key || '').trim());
  [
    ['linejs_store_id', 'shop_a'],
    ['archive_after_days', 90],
    ['dashboard_cache_seconds', 90],
    ['low_stock_default', 5],
    ['alert_email', ''],
    // 4-6 digit PIN that unlocks owner functions on a shop "Store" device (the tablet)
    ['owner_pin', ''],
  ].forEach(row => { if (existing.indexOf(row[0]) === -1) settings.appendRow(row); });

  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('LINEJS_SECRET')) {
    props.setProperty('LINEJS_SECRET', Utilities.getUuid().replace(/-/g, ''));
  }

  SpreadsheetApp.flush();
  try { rebuildDailyStats_(ss, 400); } catch (err) { Logger.log('rebuild failed: ' + err); }
  installTriggers();

  Logger.log('setupV2 เสร็จแล้ว');
  Logger.log('LINEJS_SECRET = ' + props.getProperty('LINEJS_SECRET') + '  (ใส่ในไฟล์ LineJs_v2/relay.json)');
}

/** Prints the LineJs secret again if you lose it. */
function showLineJsSecret() {
  Logger.log('LINEJS_SECRET = ' + PropertiesService.getScriptProperties().getProperty('LINEJS_SECRET'));
}

/** Backfills DailyStats from every order still in the sheet. */
function rebuildDailyStatsAll() {
  withLock_(() => rebuildDailyStats_(getSS_(), 400));
}

/** "<name> x3" -> stock comes out of "<name>", 3 packs per unit sold.
 *  Only fills rows whose stock_item_id is still blank. */
function linkPackItems_(sh) {
  const values = sh.getDataRange().getValues();
  const h = values[0];
  const c = (n) => h.indexOf(n);
  const rows = values.slice(1);
  rows.forEach((r, i) => {
    if (String(r[c('stock_item_id')] || '').trim()) return;
    const m = String(r[c('item_name')] || '').trim().match(/^(.*?)\s*[xX×]\s*(\d+)$/);
    if (!m) return;
    const base = rows.find(o => String(o[c('store_id')]) === String(r[c('store_id')]) &&
      String(o[c('item_name')] || '').trim().toLowerCase() === m[1].trim().toLowerCase());
    if (!base) return;
    sh.getRange(i + 2, c('stock_item_id') + 1).setValue(String(base[c('item_id')]));
    sh.getRange(i + 2, c('stock_per_unit') + 1).setValue(Number(m[2]));
  });
}

/** Like ensureSheet_, but formats the named columns as plain text so Sheets
 *  never turns "2026-11-14" or "08:00" into a Date behind our back. */
function ensureTextSheet_(ss, name, headers, textCols) {
  const sh = ensureSheet_(ss, name, headers, []);
  (textCols || []).forEach(col => {
    const i = headers.indexOf(col);
    if (i > -1) sh.getRange(1, i + 1, sh.getMaxRows(), 1).setNumberFormat('@');
  });
  return sh;
}

/** ================== V2 HELPERS ================== */

/** Every write path runs under one script-wide lock, so two phones saving at
 *  the same second can never both read stock = 3 and both write 2. */
function withLock_(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(25000)) throw new Error('ระบบกำลังบันทึกรายการอื่นอยู่ กรุณาลองใหม่อีกครั้ง');
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

/** Repeating an owner action with the same client_uid returns the first result
 *  instead of doing it twice (e.g. "receive 10 packs" retried after a timeout). */
function idempotent_(uid, fn) {
  if (!uid) return fn();
  const cache = CacheService.getScriptCache();
  const key = 'uid_' + String(uid).slice(0, 200);
  const hit = cache.get(key);
  if (hit) {
    const prev = JSON.parse(hit);
    prev.duplicate = true;
    return prev;
  }
  const res = fn();
  if (res && res.ok) {
    const slim = Object.assign({}, res);
    delete slim.dashboard; // too big for one cache entry, and stale by the time it's reused
    try { cache.put(key, JSON.stringify(slim), 21600); } catch (e) { /* ignore */ }
  }
  return res;
}

function round2_(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

function bkk_(d) {
  d = d || new Date();
  return {
    ymd: Utilities.formatDate(d, TZ, 'yyyy-MM-dd'),
    hm: Utilities.formatDate(d, TZ, 'HH:mm'),
    hour: Utilities.formatDate(d, TZ, 'HH'),
    dow: Number(Utilities.formatDate(d, TZ, 'u')) % 7, // 0 = Sunday
  };
}

function ymdOffset_(days) {
  return Utilities.formatDate(new Date(Date.now() + days * 86400000), TZ, 'yyyy-MM-dd');
}

function fmtDate_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, TZ, 'yyyy-MM-dd');
  return String(v || '').slice(0, 10);
}

function normHm_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, TZ, 'HH:mm');
  const m = String(v || '').match(/(\d{1,2})[:.](\d{2})/);
  if (!m) return '';
  return ('0' + Number(m[1])).slice(-2) + ':' + m[2];
}

function getSettingString_(ss, key, defaultValue) {
  const sh = ss.getSheetByName(SHEET_SETTINGS);
  if (!sh) return defaultValue;
  const row = sheetToObjects_(sh).find(r => String(r.setting_key || '').trim() === key);
  if (!row || row.setting_value === '' || row.setting_value === null) return defaultValue;
  return String(row.setting_value).trim();
}

function safeJson_(v) {
  try { return JSON.parse(v || 'null'); } catch (e) { return null; }
}

function headersOf_(sh) {
  return sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
}

/** Last n data rows of a sheet as objects — never reads the whole sheet. */
function readTail_(sh, n) {
  if (!sh) return [];
  const last = sh.getLastRow();
  if (last < 2) return [];
  const headers = headersOf_(sh);
  const cnt = Math.min(n, last - 1);
  const vals = sh.getRange(last - cnt + 1, 1, cnt, headers.length).getValues();
  return vals
    .filter(r => r.some(c => c !== '' && c !== null))
    .map(r => {
      const o = {};
      headers.forEach((h, i) => (o[h] = r[i]));
      return o;
    });
}

/** Appends objects to a sheet, matching columns by header name. */
function appendObjects_(sh, objs) {
  if (!objs.length) return;
  const headers = headersOf_(sh);
  const rows = objs.map(o => headers.map(h => (o.hasOwnProperty(h) ? o[h] : '')));
  sh.getRange(sh.getLastRow() + 1, 1, rows.length, headers.length).setValues(rows);
}

function ordersSheets_(ss) {
  return ss.getSheets().filter(sh => sh.getName().indexOf(ORDERS_PREFIX) === 0);
}

function costMap_(invRows) {
  const m = {};
  invRows.forEach(r => {
    if (r.cost_price !== '' && r.cost_price !== null && r.cost_price !== undefined && !isNaN(Number(r.cost_price))) {
      m[String(r.item_id)] = Number(r.cost_price);
    }
  });
  return m;
}

/** ================== ERROR LOG + ALERTS ================== */
function logError_(where, err, extra) {
  try {
    const ss = getSS_();
    const sh = ensureTextSheet_(ss, SHEET_ERRORS, ERRORS_HEADERS, ['timestamp']);
    sh.appendRow([
      nowIso_(), where,
      String((err && err.message) || err),
      String((err && err.stack) || '').slice(0, 1500),
      extra ? JSON.stringify(extra).slice(0, 1500) : '',
    ]);
    sendAlert_('ระบบพบข้อผิดพลาด: ' + where, String((err && err.message) || err), 'ALERT_ERROR_AT', 3600000);
  } catch (e) {
    // logging must never take the caller down with it
  }
}

/** Emails the owner, at most once per `minGapMs` for the same `throttleKey`. */
function sendAlert_(subject, body, throttleKey, minGapMs) {
  if (!isProd_()) return; // staging errors are expected while testing: no email
  try {
    const props = PropertiesService.getScriptProperties();
    const last = Number(props.getProperty(throttleKey) || 0);
    if (Date.now() - last < minGapMs) return;
    const to = getSettingString_(getSS_(), 'alert_email', '') || Session.getEffectiveUser().getEmail();
    if (!to) return;
    props.setProperty(throttleKey, String(Date.now()));
    MailApp.sendEmail(to, '[ร้านขายน้ำ POS v2] ' + subject, body + '\n\nเวลา: ' + nowIso_());
  } catch (e) { /* ignore */ }
}

/** ================== DASHBOARD CACHE ==================
 *  CacheService allows ~100KB per value, so the dashboard payload is split
 *  into chunks. Any write calls invalidateDashboard_(). */
function cachePutBig_(key, str, ttl) {
  const size = 25000; // characters; Thai text is 3 bytes each in UTF-8
  const parts = {};
  let n = 0;
  for (let i = 0; i < str.length; i += size) parts[key + '_' + (n++)] = str.slice(i, i + size);
  if (n > 40) return;
  parts[key] = String(n);
  try { CacheService.getScriptCache().putAll(parts, ttl); } catch (e) { /* cache is optional */ }
}

function cacheGetBig_(key) {
  const cache = CacheService.getScriptCache();
  const n = Number(cache.get(key) || 0);
  if (!n) return null;
  const keys = [];
  for (let i = 0; i < n; i++) keys.push(key + '_' + i);
  const got = cache.getAll(keys);
  let s = '';
  for (let i = 0; i < keys.length; i++) {
    if (got[keys[i]] === undefined || got[keys[i]] === null) return null;
    s += got[keys[i]];
  }
  return s;
}

function invalidateDashboard_() {
  try { CacheService.getScriptCache().remove(DASH_CACHE_KEY); } catch (e) { /* ignore */ }
}

/** ================== STORE HOURS ==================
 *  StoreHours: one row per store per weekday (0 = Sunday). close_time earlier
 *  than open_time means the shop is open past midnight. StoreHolidays: a date
 *  (yyyy-MM-dd) the shop is closed all day; store_id "*" = every store.
 *  The same check is copied into app.js, dashboard.js and LineJs_v2 — the
 *  server's answer is the one written into the order. */
function readHours_(ss) {
  const out = { hours: [], holidays: [] };
  const h = ss.getSheetByName(SHEET_HOURS);
  if (h && h.getLastRow() > 1) {
    const v = h.getDataRange().getDisplayValues();
    const hd = v[0];
    v.slice(1).forEach(r => {
      const o = {};
      hd.forEach((k, i) => (o[k] = r[i]));
      if (!String(o.store_id || '').trim()) return;
      out.hours.push({
        store_id: String(o.store_id).trim(),
        day: Number(o.day),
        open_time: normHm_(o.open_time),
        close_time: normHm_(o.close_time),
        closed: isTrue_(o.closed),
      });
    });
  }
  const hol = ss.getSheetByName(SHEET_HOLIDAYS);
  if (hol && hol.getLastRow() > 1) {
    const vals = hol.getDataRange().getValues();
    const hd = vals[0];
    vals.slice(1).forEach(r => {
      const o = {};
      hd.forEach((k, i) => (o[k] = r[i]));
      const date = fmtDate_(o.date);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
      out.holidays.push({ date: date, store_id: String(o.store_id || '*').trim() || '*', note: String(o.note || '') });
    });
  }
  return out;
}

function storeOpenState_(cfg, storeId, d) {
  const t = bkk_(d);
  const hol = cfg.holidays.find(x => x.date === t.ymd && (x.store_id === '*' || x.store_id === String(storeId)));
  if (hol) return { open: false, reason: 'holiday', note: hol.note };
  const rows = cfg.hours.filter(r => r.store_id === String(storeId));
  if (!rows.length) return { open: true, reason: 'no_schedule' };
  const today = rows.find(r => r.day === t.dow);
  const yest = rows.find(r => r.day === (t.dow + 6) % 7);
  if (today && !today.closed && today.open_time && today.close_time) {
    if (today.close_time > today.open_time) {
      if (t.hm >= today.open_time && t.hm < today.close_time) return { open: true };
    } else if (t.hm >= today.open_time) {
      return { open: true }; // overnight window, evening part
    }
  }
  if (yest && !yest.closed && yest.open_time && yest.close_time &&
      yest.close_time <= yest.open_time && t.hm < yest.close_time) {
    return { open: true }; // overnight window from yesterday, after-midnight part
  }
  return { open: false, reason: 'hours' };
}

/** ================== STOCK ==================
 *  Units are PACKS. An item with stock_item_id set draws its stock from that
 *  other item (e.g. "Ammarit 600ml x3" -> "Ammarit 600ml", stock_per_unit 3).
 *  An item whose stock_qty cell is blank is simply not tracked.
 *  If there isn't enough stock for a line, nothing is deducted for that line
 *  and the line is labelled "bought from another shop" (outsourced) — stock
 *  never goes negative and the save is never blocked. */
function readInventory_(ss) {
  const sh = ss.getSheetByName(SHEET_INVENTORY);
  const values = sh.getDataRange().getValues();
  const headers = values[0];
  const rows = [];
  values.slice(1).forEach((r, i) => {
    const o = {};
    headers.forEach((h, c) => (o[h] = r[c]));
    o._row = i + 2;
    if (String(o.item_id || '') !== '') rows.push(o);
  });
  const byId = {};
  rows.forEach(o => (byId[String(o.item_id)] = o));
  return { sh: sh, headers: headers, rows: rows, byId: byId, col: (n) => headers.indexOf(n) };
}

function stockKey_(inv, item) {
  const k = String(item.stock_item_id || '').trim();
  return k && inv.byId[k] ? k : String(item.item_id);
}

function perUnit_(item) {
  const n = Number(item.stock_per_unit);
  return n > 0 ? n : 1;
}

function isTracked_(o) {
  return !!o && o.stock_qty !== '' && o.stock_qty !== null && o.stock_qty !== undefined && !isNaN(Number(o.stock_qty));
}

function setStockCell_(inv, itemId, qty) {
  const c = inv.col('stock_qty');
  if (c === -1) throw new Error('ไม่พบคอลัมน์ stock_qty — รันฟังก์ชัน setupV2 ใน Apps Script ก่อน');
  const o = inv.byId[itemId];
  inv.sh.getRange(o._row, c + 1).setValue(qty === null ? '' : qty);
  o.stock_qty = qty === null ? '' : qty;
}

function planOrderStock_(inv, items) {
  const avail = {};
  const ded = {};
  const outsourced = [];
  items.forEach((it, idx) => {
    const item = inv.byId[String(it.item_id)];
    if (!item) return;
    const key = stockKey_(inv, item);
    const s = inv.byId[key];
    if (!isTracked_(s)) return;
    if (!(key in avail)) avail[key] = Number(s.stock_qty);
    const need = Number(it.qty || 0) * perUnit_(item);
    if (need <= 0) return;
    if (avail[key] >= need) {
      avail[key] -= need;
      ded[key] = (ded[key] || 0) + need;
    } else {
      outsourced.push(idx);
    }
  });
  return { ded: ded, outsourced: outsourced };
}

function appendMoves_(ss, moves) {
  if (!moves.length) return;
  const sh = ensureTextSheet_(ss, SHEET_MOVES, MOVES_HEADERS, ['timestamp', 'store_id', 'item_id', 'type', 'ref']);
  appendObjects_(sh, moves);
}

/** ================== DAILY STATS ==================
 *  One row per (date, store, dim, key). dim = total | item | courier | hour.
 *  Updated incrementally on every save/void, rebuilt nightly for the last two
 *  days to heal any drift. The dashboard reads only this sheet, so it stays
 *  equally fast no matter how many orders have ever been written. */
function statDeltasForOrder_(o, costById, sign, voided) {
  const out = {};
  const add = (dim, key, label, v) => {
    const k = [o.date, o.store_id, dim, key].join('|');
    if (!out[k]) {
      out[k] = { date: o.date, store_id: o.store_id, dim: dim, key: String(key), label: String(label) };
      DAILY_FIELDS.forEach(f => (out[k][f] = 0));
    }
    Object.keys(v).forEach(f => (out[k][f] += v[f]));
  };

  if (voided && sign === 0) { // already-voided order seen during a rebuild
    add('total', 'all', '', { voided: 1 });
    return out;
  }

  let qty = 0, rev = 0, cost = 0, revC = 0;
  o.items.forEach(it => {
    const q = Number(it.qty || 0);
    const lt = it.line_total !== undefined && it.line_total !== '' ? Number(it.line_total) : Number(it.price || 0) * q;
    const c = costById[String(it.item_id)];
    let lc = 0, lrc = 0;
    // bought from another shop: costed like our own stock (owner's rule 2026-12-17), only labelled
    if (c !== undefined) { lc = c * q; lrc = lt; }
    qty += q; rev += lt; cost += lc; revC += lrc;
    add('item', String(it.item_id), String(it.item_name || it.item_id), {
      orders: sign, qty: sign * q, revenue: sign * lt, cost: sign * lc, revenue_costed: sign * lrc,
      outsourced: it.outsourced ? sign * q : 0,
    });
  });
  add('total', 'all', '', {
    orders: sign, qty: sign * qty, revenue: sign * rev, cost: sign * cost, revenue_costed: sign * revC,
    after_hours: o.after_hours ? sign : 0, outsourced: o.outsourced ? sign : 0, voided: voided ? 1 : 0,
  });
  add('courier', o.courier || '-', o.courier || '-', { orders: sign, revenue: sign * rev });
  add('hour', 'h' + o.hour, o.hour, { orders: sign, revenue: sign * rev });
  // payment method (dashboard donut); orders saved before 2026-12 have none
  const pay = String(o.payment_method || '').trim() || 'ไม่ระบุ';
  add('pay', pay, pay, { orders: sign, revenue: sign * rev });
  return out;
}

function mergeDeltas_(into, from) {
  Object.keys(from).forEach(k => {
    if (!into[k]) { into[k] = from[k]; return; }
    DAILY_FIELDS.forEach(f => (into[k][f] += from[k][f]));
  });
}

/** Turns an Orders row object into what statDeltasForOrder_ needs. */
function orderForStats_(r, storeId) {
  const ts = formatTimestamp_(r.timestamp);
  let items = [];
  try { items = JSON.parse(r.items_json || '[]'); } catch (e) { items = []; }
  return {
    date: ts.slice(0, 10),
    hour: ts.slice(11, 13) || '00',
    store_id: String(r.store_id || storeId),
    courier: String(r.courier || '').trim(),
    items: items,
    after_hours: isTrue_(r.after_hours),
    outsourced: !!String(r.outsourced || '').trim(),
    payment_method: String(r.payment_method || '').trim(),
  };
}

function upsertDaily_(ss, deltas) {
  const keys = Object.keys(deltas);
  if (!keys.length) return;
  const sh = ensureTextSheet_(ss, SHEET_DAILY, DAILY_HEADERS, ['date', 'store_id', 'dim', 'key', 'label']);
  const H = DAILY_HEADERS.length;
  const lastRow = sh.getLastRow();
  const minDate = keys.map(k => deltas[k].date).sort()[0];

  let n = Math.min(lastRow - 1, 300);
  let start = lastRow - n + 1;
  let data = n > 0 ? sh.getRange(start, 1, n, H).getValues() : [];
  if (n > 0 && n < lastRow - 1 && fmtDate_(data[0][0]) > minDate) {
    n = lastRow - 1; // voiding an old order: its rows are above the tail
    start = 2;
    data = sh.getRange(2, 1, n, H).getValues();
  }

  const idx = {};
  data.forEach((r, i) => (idx[[fmtDate_(r[0]), String(r[1]), String(r[2]), String(r[3])].join('|')] = i));
  const fcol = DAILY_FIELDS.map(f => DAILY_HEADERS.indexOf(f));

  let lo = Infinity, hi = -1;
  const appendRows = [];
  keys.forEach(k => {
    const d = deltas[k];
    if (k in idx) {
      const i = idx[k];
      const r = data[i];
      fcol.forEach((c, j) => (r[c] = round2_(Number(r[c] || 0) + d[DAILY_FIELDS[j]])));
      lo = Math.min(lo, i);
      hi = Math.max(hi, i);
    } else {
      appendRows.push(DAILY_HEADERS.map(h => (DAILY_FIELDS.indexOf(h) > -1 ? round2_(d[h]) : d[h])));
    }
  });
  if (hi >= 0) sh.getRange(start + lo, 1, hi - lo + 1, H).setValues(data.slice(lo, hi + 1));
  if (appendRows.length) sh.getRange(lastRow + 1, 1, appendRows.length, H).setValues(appendRows);
}

/** Recomputes DailyStats for the last `days` days from the Orders tabs. */
function rebuildDailyStats_(ss, days) {
  const cutoff = ymdOffset_(-(days - 1));
  const costById = costMap_(readInventory_(ss).rows);
  const deltas = {};
  ordersSheets_(ss).forEach(sh => {
    const storeId = sh.getName().slice(ORDERS_PREFIX.length);
    sheetToObjects_(sh).forEach(r => {
      const o = orderForStats_(r, storeId);
      if (!o.date || o.date < cutoff) return;
      const isVoid = String(r.status || '').trim() === ORDER_STATUS_VOID;
      mergeDeltas_(deltas, statDeltasForOrder_(o, costById, isVoid ? 0 : 1, isVoid));
    });
  });

  const sh = ensureTextSheet_(ss, SHEET_DAILY, DAILY_HEADERS, ['date', 'store_id', 'dim', 'key', 'label']);
  const H = DAILY_HEADERS.length;
  const last = sh.getLastRow();
  const keep = last > 1 ? sh.getRange(2, 1, last - 1, H).getValues().filter(r => fmtDate_(r[0]) && fmtDate_(r[0]) < cutoff) : [];
  const fresh = Object.keys(deltas).map(k => DAILY_HEADERS.map(h => (DAILY_FIELDS.indexOf(h) > -1 ? round2_(deltas[k][h]) : deltas[k][h])));
  fresh.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const all = keep.concat(fresh);
  if (last > 1) sh.getRange(2, 1, last - 1, H).clearContent();
  if (all.length) sh.getRange(2, 1, all.length, H).setValues(all);
}

/** ================== ORDERS (rider app) ================== */

/** Reads only the tail of the sheet (it used to read every row ever written). */
function getOrders_(ss, storeId, limit) {
  const sh = ss.getSheetByName(ORDERS_PREFIX + storeId);
  if (!sh) return [];
  const max = Math.max(1, Math.min(Number(limit) || 50, 200));
  const rows = readTail_(sh, max);
  const out = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    let items = [];
    try { items = JSON.parse(r.items_json || '[]'); } catch (err) { items = []; }
    out.push({
      order_id: r.order_id,
      timestamp: formatTimestamp_(r.timestamp),
      client_id: r.client_id,
      user_name: r.user_name,
      customer_name: r.customer_name || '',
      customer_phone: r.customer_phone || '',
      customer_address: r.customer_address || '',
      customer_note: r.customer_note || '',
      item_summary: r.item_summary,
      total: Number(r.total || 0),
      courier: r.courier,
      status: String(r.status || ''),
      after_hours: isTrue_(r.after_hours),
      outsourced: String(r.outsourced || ''),
      payment_method: String(r.payment_method || ''),
      edit_lock: orderEditLock_(r, storeId),
      edited_from: String(r.edited_from || ''),
      edit_note: String(r.edit_note || ''),
      items: items,
    });
  }
  return out;
}

/** Formats a Date as the same 'yyyy-MM-dd HH:mm:ss' string nowIso_() writes. */
function formatTimestamp_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, TZ, 'yyyy-MM-dd HH:mm:ss');
  return String(v || '');
}

/** Builds a row from an object, matching values to columns BY HEADER NAME. */
function buildOrderRow_(sh, values) {
  const headers = headersOf_(sh);
  return headers.map(h => (values.hasOwnProperty(h) ? values[h] : ''));
}

function findOrderByClientUid_(sh, clientUid) {
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return null;
  const headers = headersOf_(sh);
  const uidCol = headers.indexOf('client_uid');
  const idCol = headers.indexOf('order_id');
  const totalCol = headers.indexOf('total');
  if (uidCol === -1) return null;
  const scan = Math.min(50, lastRow - 1);
  const data = sh.getRange(lastRow - scan + 1, 1, scan, headers.length).getValues();
  for (let i = data.length - 1; i >= 0; i--) {
    if (String(data[i][uidCol]) && String(data[i][uidCol]) === String(clientUid)) {
      return { order_id: data[i][idCol], total: Number(data[i][totalCol] || 0) };
    }
  }
  return null;
}

/** Saving the order comes first. Stock, stats and the dashboard cache are
 *  updated after it, each in its own try/catch — a problem there is logged
 *  to ErrorLog but can never make the rider's save fail. */
function submitOrderV2_(ss, body) {
  return withLock_(() => {
    const sh = getOrdersSheet_(ss, body.store_id);

    if (body.client_uid) {
      const existing = findOrderByClientUid_(sh, body.client_uid);
      if (existing) return { ok: true, order_id: existing.order_id, total: existing.total, duplicate: true };
    }
    return saveOrderCore_(ss, sh, body, null);
  });
}

/** Writes one order row + its stock moves + stats. Called under the lock by
 *  submitOrderV2_ (edit = null) and by editOrderV2_, which passes the original
 *  order's time, saver and courier so the replacement lands exactly where the
 *  old one was (same day and hour in the stats, same courier unless changed). */
function saveOrderCore_(ss, sh, body, edit) {
  {
    const items = (body.items || []).filter(it => Number(it.qty) > 0);
    if (!items.length) return { ok: false, error: 'ไม่มีสินค้าในออเดอร์' };

    const now = new Date();
    let orderId = 'ORD-' + now.getTime();
    if (edit) { // never reuse an id that is already in the sheet (the row being replaced, say)
      const idCol = headersOf_(sh).indexOf('order_id');
      const taken = {};
      if (idCol > -1 && sh.getLastRow() > 1) sh.getRange(2, idCol + 1, sh.getLastRow() - 1, 1).getValues().forEach(v => (taken[String(v[0])] = true));
      for (let k = 2; taken[orderId]; k++) orderId = 'ORD-' + now.getTime() + '-' + k;
    }
    const timestamp = edit ? edit.timestamp : nowIso_();
    const t = edit ? { ymd: timestamp.slice(0, 10), hour: timestamp.slice(11, 13) || '00' } : bkk_(now);
    const inv = readInventory_(ss);
    const lineTotals = calcLineTotals_(items, inv.byId);
    const total = round2_(lineTotals.reduce((s, v) => s + v, 0));

    let plan = { ded: {}, outsourced: [] };
    try { plan = planOrderStock_(inv, items); } catch (err) { logError_('submitOrder/planStock', err); }
    const outs = {};
    plan.outsourced.forEach(i => (outs[i] = true));

    const itemsWithTotals = items.map((it, i) => {
      const o = Object.assign({}, it, { line_total: lineTotals[i] });
      if (outs[i]) o.outsourced = true;
      return o;
    });
    const summary = itemsWithTotals.map(it => `${it.item_name} x${it.qty} (${it.line_total}.-)${it.outsourced ? ' [ซื้อจากร้านอื่น]' : ''}`).join(', ');
    const outsourcedText = itemsWithTotals.filter(it => it.outsourced).map(it => `${it.item_name} x${it.qty}`).join(', ');

    let afterHours = false;
    if (edit) afterHours = edit.after_hours;
    else {
      try { afterHours = !storeOpenState_(readHours_(ss), body.store_id, now).open; } catch (err) { logError_('submitOrder/hours', err); }
    }

    // The courier is the app user saving the order. Only Owner/Admin may record
    // an order for someone else (courier_client_id); what the phone sends as
    // `courier` is ignored, so a rider can never credit an order to anyone else.
    // A Store device (the shared tablet) is nobody: its staff must pick the courier.
    const saver = edit ? null : findUser_(ss, body.client_id);
    let courierUser = saver;
    if (edit) { /* courier decided by editOrderV2_ */ } else if (saver && isStoreDevice_(saver)) {
      if (!body.courier_client_id) return { ok: false, error: 'เลือกคนส่งก่อนบันทึก' };
      courierUser = findUser_(ss, body.courier_client_id);
      if (!courierUser || isStoreDevice_(courierUser)) return { ok: false, error: 'ไม่พบผู้ใช้ที่เลือกเป็นคนส่ง' };
    } else if (saver && isOwner_(saver) && body.courier_client_id && String(body.courier_client_id) !== String(saver.client_id)) {
      courierUser = findUser_(ss, body.courier_client_id);
      if (!courierUser) return { ok: false, error: 'ไม่พบผู้ใช้ที่เลือกเป็นคนส่ง' };
    }
    const courierName = edit ? edit.courier : courierUser ? courierNameOf_(courierUser) : String(body.courier || '').trim();
    const courierClientId = edit ? edit.courier_client_id : courierUser ? String(courierUser.client_id) : '';

    const customerFields = upsertCustomerIfNeeded_(ss, body);
    const dedList = Object.keys(plan.ded).map(k => ({ item_id: k, qty: plan.ded[k] }));

    sh.appendRow(buildOrderRow_(sh, Object.assign({
      order_id: orderId,
      timestamp: timestamp,
      store_id: body.store_id,
      client_id: edit ? edit.client_id : body.client_id,
      user_name: edit ? edit.user_name : saver ? saver.name : (body.user_name || ''),
      items_json: JSON.stringify(itemsWithTotals),
      item_summary: summary,
      total: total,
      courier: courierName,
      courier_client_id: courierClientId,
      status: ORDER_STATUS_SAVED,
      commission_paid: '',
      client_uid: body.client_uid || '',
      after_hours: afterHours ? true : '',
      outsourced: outsourcedText,
      stock_json: dedList.length ? JSON.stringify(dedList) : '',
      payment_method: paymentLabel_(body.payment_method),
      edited_from: edit ? edit.from : '',
    }, customerFields)));

    const stockAfter = {};
    try {
      const moves = [];
      dedList.forEach(d => {
        const s = inv.byId[d.item_id];
        const after = round2_(Number(s.stock_qty) - d.qty);
        setStockCell_(inv, d.item_id, after);
        stockAfter[d.item_id] = after;
        moves.push({ timestamp: nowIso_(), store_id: body.store_id, item_id: d.item_id, item_name: s.item_name, change: -d.qty, balance_after: after, type: edit ? 'ขาย (แก้ไขออเดอร์)' : 'ขาย', ref: orderId, user_name: body.user_name || '', note: '' });
      });
      appendMoves_(ss, moves);
    } catch (err) {
      logError_('submitOrder/stock', err, { order_id: orderId });
    }

    try {
      const o = orderForStats_({ timestamp: timestamp, store_id: body.store_id, courier: courierName, items_json: JSON.stringify(itemsWithTotals), after_hours: afterHours, outsourced: outsourcedText, payment_method: paymentLabel_(body.payment_method) }, body.store_id);
      o.date = t.ymd;
      o.hour = t.hour;
      upsertDaily_(ss, statDeltasForOrder_(o, costMap_(inv.rows), 1, false));
    } catch (err) {
      logError_('submitOrder/stats', err, { order_id: orderId });
    }
    invalidateDashboard_();
    CacheService.getScriptCache().remove('earnings'); // the courier's unpaid total just changed

    return {
      ok: true, order_id: orderId, total: total, timestamp: timestamp, summary: summary,
      customer_name: customerFields.customer_name,
      courier: courierName,
      after_hours: afterHours,
      outsourced_items: itemsWithTotals.filter(it => it.outsourced).map(it => `${it.item_name} x${it.qty}`),
      stock_after: stockAfter,
    };
  }
}

/** Finds an order row by id (newest first). { error } when it isn't there. */
function findOrderRow_(ss, storeId, orderId) {
  const sh = ss.getSheetByName(ORDERS_PREFIX + storeId);
  if (!sh) return { error: 'ไม่พบชีตออเดอร์ของร้านนี้' };
  const headers = headersOf_(sh);
  const idCol = headers.indexOf('order_id');
  if (idCol === -1 || headers.indexOf('status') === -1) return { error: 'โครงสร้างชีตไม่ถูกต้อง' };
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return { error: 'ไม่พบออเดอร์นี้' };
  const ids = sh.getRange(2, idCol + 1, lastRow - 1, 1).getValues();
  let rowNum = -1;
  for (let i = ids.length - 1; i >= 0; i--) {
    if (String(ids[i][0]) === String(orderId)) { rowNum = i + 2; break; }
  }
  if (rowNum === -1) return { error: 'ไม่พบออเดอร์นี้' };
  const row = sh.getRange(rowNum, 1, 1, headers.length).getValues()[0];
  const r = {};
  headers.forEach((h, i) => (r[h] = row[i]));
  return { sh, headers, rowNum, r };
}

function voidOrderV2_(ss, body) {
  return withLock_(() => {
    const found = findOrderRow_(ss, body.store_id, body.order_id);
    if (found.error) return { ok: false, error: found.error };
    return voidOrderCore_(ss, body, found, 'คืนจากยกเลิกออเดอร์');
  });
}

/** Marks a found row void, puts its stock back and takes it out of the stats. */
function voidOrderCore_(ss, body, found, moveType) {
  {
    const { sh, headers, rowNum, r } = found;
    const statusCol = headers.indexOf('status');
    if (String(r.status || '').trim() === ORDER_STATUS_VOID) return { ok: true, already: true };

    sh.getRange(rowNum, statusCol + 1).setValue(ORDER_STATUS_VOID);
    const paidCol = headers.indexOf('commission_paid');
    if (paidCol > -1) sh.getRange(rowNum, paidCol + 1).setValue(true);

    const inv = readInventory_(ss);
    try {
      let ded = [];
      try { ded = JSON.parse(r.stock_json || '[]'); } catch (e) { ded = []; }
      const moves = [];
      ded.forEach(d => {
        const s = inv.byId[String(d.item_id)];
        if (!isTracked_(s)) return;
        const after = round2_(Number(s.stock_qty) + Number(d.qty));
        setStockCell_(inv, String(d.item_id), after);
        moves.push({ timestamp: nowIso_(), store_id: body.store_id, item_id: d.item_id, item_name: s.item_name, change: Number(d.qty), balance_after: after, type: moveType, ref: body.order_id, user_name: body.user_name || '', note: '' });
      });
      appendMoves_(ss, moves);
    } catch (err) {
      logError_('voidOrder/stock', err, { order_id: body.order_id });
    }

    try {
      upsertDaily_(ss, statDeltasForOrder_(orderForStats_(r, body.store_id), costMap_(inv.rows), -1, true));
    } catch (err) {
      logError_('voidOrder/stats', err, { order_id: body.order_id });
    }
    invalidateDashboard_();
    CacheService.getScriptCache().remove('earnings');
    return { ok: true };
  }
}

/** Why an order can only have its payment method changed ('' = fully editable):
 *  'paid' = the courier's commission for it was already paid out (shop_a), so its
 *  items/courier must not move; 'line' = it came from a LINE order, whose record
 *  the customer also sees. */
function orderEditLock_(r, storeId) {
  if (String(storeId) === 'shop_a' && isTrue_(r.commission_paid)) return 'paid';
  if (String(r.client_uid || '').indexOf('LINE-') === 0) return 'line';
  return '';
}

/** Edit = void the old order + save the new one, in ONE locked step.
 *  The replacement keeps the original time (so it stays on the same day in the
 *  stats and history), the original saver, and the original courier unless the
 *  owner / shop tablet picks another. Locked orders (see orderEditLock_) only
 *  get their payment method changed, in place. Allowed for whoever saved the
 *  order and for Owner/Admin. Idempotent by client_uid. */
/** Payment value as stored in the sheet (โอน / เงินสด) -> English for edit notes. */
function payLabelEn_(v) {
  return { 'โอน': 'Transfer', 'เงินสด': 'Cash' }[String(v || '')] || 'Not set';
}

/** Same item ids with the same quantities (order and price ignored). */
function sameItems_(itemsJson, items) {
  const count = list => {
    const m = {};
    (list || []).forEach(it => { const q = Number(it.qty || 0); if (q > 0) m[String(it.item_id)] = (m[String(it.item_id)] || 0) + q; });
    return m;
  };
  let before;
  try { before = JSON.parse(itemsJson || '[]'); } catch (err) { return false; }
  const a = count(before), b = count(items);
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every(k => a[k] === b[k]);
}

function editOrderV2_(ss, body) {
  return withLock_(() => {
    const found = findOrderRow_(ss, body.store_id, body.order_id);
    if (found.error) return { ok: false, error: found.error };
    const { sh, r } = found;
    ORDER_EDIT_COLUMNS.forEach(h => addColumnIfMissing_(sh, h));
    found.headers = headersOf_(sh);

    if (body.client_uid) {
      const existing = findOrderByClientUid_(sh, body.client_uid);
      if (existing) return { ok: true, order_id: existing.order_id, total: existing.total, duplicate: true };
    }
    if (String(r.status || '').trim() === ORDER_STATUS_VOID) return { ok: false, error: 'ออเดอร์นี้ถูกยกเลิกแล้ว แก้ไขไม่ได้' };

    const editor = findUser_(ss, body.client_id);
    const mayEdit = String(r.client_id) === String(body.client_id) || (editor && isOwner_(editor));
    if (!mayEdit) return { ok: false, error: 'แก้ได้เฉพาะคนที่บันทึกออเดอร์นี้ หรือเจ้าของร้าน' };
    const editorName = editor ? editor.name : (body.user_name || '');
    const stamp = nowIso_();
    const setCell = (h, v) => sh.getRange(found.rowNum, found.headers.indexOf(h) + 1).setValue(v);

    const lock = orderEditLock_(r, body.store_id);
    // change the payment method on the order itself: no new order, nothing voided
    const changePaymentInPlace = () => {
      const pay = paymentLabel_(body.payment_method);
      const before = String(r.payment_method || '');
      const same = { ok: true, order_id: r.order_id, total: Number(r.total || 0), payment_only: true, lock: lock,
        courier: String(r.courier || ''), customer_name: String(r.customer_name || ''), timestamp: formatTimestamp_(r.timestamp) };
      if (pay === before) return Object.assign(same, { unchanged: true });
      setCell('payment_method', pay);
      setCell('edit_note', `Payment changed: ${payLabelEn_(before)} → ${payLabelEn_(pay)} · by ${editorName} · ${stamp}`);
      try {
        const costs = costMap_(readInventory_(ss).rows);
        const oldO = orderForStats_(r, body.store_id);
        const newO = orderForStats_(Object.assign({}, r, { payment_method: pay }), body.store_id);
        const deltas = statDeltasForOrder_(oldO, costs, -1, false);
        mergeDeltas_(deltas, statDeltasForOrder_(newO, costs, 1, false));
        upsertDaily_(ss, deltas);
      } catch (err) {
        logError_('editOrder/stats', err, { order_id: r.order_id });
      }
      invalidateDashboard_();
      return Object.assign(same, { payment_method: pay });
    };
    if (lock || body.payment_only) return changePaymentInPlace();

    const items = (body.items || []).filter(it => Number(it.qty) > 0);
    if (!items.length) return { ok: false, error: 'ไม่มีสินค้าในออเดอร์' };

    // courier: unchanged unless the owner / shop tablet picked someone
    let courier = String(r.courier || '').trim();
    let courierClientId = String(r.courier_client_id || '');
    if (body.courier_client_id && editor && (isOwner_(editor) || isStoreDevice_(editor))) {
      const u = findUser_(ss, body.courier_client_id);
      if (!u || isStoreDevice_(u)) return { ok: false, error: 'ไม่พบผู้ใช้ที่เลือกเป็นคนส่ง' };
      courier = courierNameOf_(u);
      courierClientId = String(u.client_id);
    }

    // Same items, customer and courier -> only the payment changed (or nothing):
    // update in place. Replacing the order is only for real changes.
    if (sameItems_(r.items_json, items) && courier === String(r.courier || '').trim()
      && ['customer_name', 'customer_phone', 'customer_address', 'customer_note']
        .every(h => String(body[h] || '').trim() === String(r[h] || '').trim())) {
      return changePaymentInPlace();
    }

    voidOrderCore_(ss, { store_id: body.store_id, order_id: r.order_id, user_name: editorName }, found, 'คืนจากแก้ไขออเดอร์');
    const res = saveOrderCore_(ss, sh, body, {
      timestamp: formatTimestamp_(r.timestamp),
      after_hours: isTrue_(r.after_hours),
      client_id: String(r.client_id || ''),
      user_name: String(r.user_name || ''),
      courier: courier,
      courier_client_id: courierClientId,
      from: String(r.order_id),
    });
    setCell('edit_note', `Replaced by ${res.order_id || '-'} · by ${editorName} · ${stamp}`);
    res.edited_from = String(r.order_id);
    return res;
  });
}

/** ================== COURIER COMMISSION (shop_a only) ==================
 *  Unchanged formula. Bounded by archiving: only settled (paid / voided)
 *  orders are ever archived, so every unpaid order is still in Orders_shop_a. */
const DEFAULT_COURIER_COMMISSION_RATE = 0.8;

/** Every unpaid, non-voided shop_a order, with its commission worked out line by
 *  line. The totals (computeCourierEarnings_) and the ⓘ breakdown
 *  (getCourierEarningDetail_) both come from here, so they can never disagree. */
function unpaidCommissionOrders_(ss) {
  const ordersSh = ss.getSheetByName(ORDERS_PREFIX + 'shop_a');
  if (!ordersSh) return { rate: 0, orders: [] };
  const rate = getSettingNumber_(ss, 'courier_commission_rate', DEFAULT_COURIER_COMMISSION_RATE);
  const costById = costMap_(sheetToObjects_(ss.getSheetByName(SHEET_INVENTORY)));
  const out = [];
  sheetToObjects_(ordersSh).forEach(order => {
    if (isTrue_(order.commission_paid)) return;
    if (String(order.status || '').trim() === ORDER_STATUS_VOID) return;
    const courier = String(order.courier || '').trim();
    if (!courier) return;
    let items;
    try { items = JSON.parse(order.items_json || '[]'); } catch (err) { return; }
    let commission = 0;
    const lines = items.map(it => {
      const qty = Number(it.qty || 0);
      const lineTotal = it.line_total !== undefined ? Number(it.line_total) : Number(it.price || 0) * qty;
      const cost = costById[String(it.item_id)];
      const line = { item_name: it.item_name, qty: qty, line_total: round2_(lineTotal), cost: null, margin: null, commission: 0, skipped: null, outsourced: !!it.outsourced };
      // a line bought from another shop counts like our own stock (only labelled)
      if (cost === undefined) { line.skipped = 'no_cost'; return line; } // unknown cost: left out, not counted as 0 cost
      line.cost = round2_(cost * qty);
      line.margin = round2_(lineTotal - cost * qty);
      const c = (lineTotal - cost * qty) * rate;
      line.commission = round2_(c);
      commission += c;
      return line;
    });
    out.push({
      courier: courier, courier_client_id: String(order.courier_client_id || ''),
      order_id: String(order.order_id), timestamp: formatTimestamp_(order.timestamp),
      customer_name: String(order.customer_name || ''), total: Number(order.total || 0),
      commission: commission, lines: lines,
    });
  });
  return { rate: rate, orders: out };
}

function computeCourierEarnings_(ss) {
  const totals = {};
  unpaidCommissionOrders_(ss).orders.forEach(o => (totals[o.courier] = (totals[o.courier] || 0) + o.commission));
  return Object.keys(totals)
    .map(name => ({ courier: name, total: Number(totals[name].toFixed(2)) }))
    .sort((a, b) => b.total - a.total);
}

/** The name a user is credited under as a courier: Users.courier_name, else their name. */
function courierNameOf_(user) {
  return String((user && (String(user.courier_name || '').trim() || user.name)) || '').trim();
}

/** Owner/Admin see every courier; anyone else only the courier they are. */
function earningsFor_(ss, clientId, pinToken) {
  const user = findUser_(ss, clientId);
  if (!user) return [];
  if (isStoreDevice_(user) && !hasOwnerRights_(user, pinToken)) return []; // the tablet is nobody's courier
  const all = earningsCached_(ss);
  if (hasOwnerRights_(user, pinToken)) return all;
  const me = courierNameOf_(user);
  return all.filter(e => e.courier === me);
}

/** ⓘ breakdown for one courier: which unpaid orders, and how much each paid. */
function getCourierEarningDetail_(ss, p) {
  const user = findUser_(ss, p.client_id);
  if (!user) return { ok: false, error: 'ไม่พบผู้ใช้' };
  const courier = String(p.courier || '').trim();
  if (!hasOwnerRights_(user, p.pin_token) && courier !== courierNameOf_(user)) {
    return { ok: false, error: 'ดูได้เฉพาะค่าส่งของตัวเอง' };
  }
  const data = unpaidCommissionOrders_(ss);
  const orders = data.orders.filter(o => o.courier === courier).reverse(); // newest first
  const total = orders.reduce((s, o) => s + o.commission, 0);
  return {
    ok: true, courier: courier, rate: data.rate, total: Number(total.toFixed(2)), count: orders.length,
    orders: orders.map(o => ({
      order_id: o.order_id, timestamp: o.timestamp, customer_name: o.customer_name,
      total: o.total, commission: round2_(o.commission), lines: o.lines,
    })),
  };
}

/** Courier names an Owner/Admin can record an order for (one entry per courier
 *  name, so a person with two phones appears once). No photos, no permissions. */
function courierChoices_(ss) {
  const sh = ss.getSheetByName(SHEET_USERS);
  if (!sh || sh.getLastRow() < 2) return [];
  const headers = headersOf_(sh);
  const col = (n) => headers.indexOf(n);
  const n = sh.getLastRow() - 1;
  const read = (name) => (col(name) > -1 ? sh.getRange(2, col(name) + 1, n, 1).getValues().map(r => r[0]) : new Array(n).fill(''));
  const ids = read('client_id'), names = read('name'), cnames = read('courier_name'), perms = read('permission');
  const statuses = read('status');
  const seen = {};
  const out = [];
  ids.forEach((id, i) => {
    if (!String(id || '').trim()) return;
    if (String(perms[i] || '').trim().toLowerCase() === 'store') return; // a shop device is not a courier
    if (!isApprovedStatus_(statuses[i])) return;                         // nor a phone waiting for approval
    const courier = String(cnames[i] || '').trim() || String(names[i] || '').trim();
    if (!courier || seen[courier]) return;
    seen[courier] = true;
    out.push({ client_id: String(id), courier: courier });
  });
  return out.sort((a, b) => a.courier.localeCompare(b.courier, 'th'));
}

/** Single setValues over the whole column (it used to write one cell at a time).
 *  Owner/Admin only: marking a courier as paid is the owner's call. */
function resetCourierEarnings_(ss, body) {
  const who0 = findUser_(ss, body.client_id);
  if (!hasOwnerRights_(who0, body.pin_token)) return { ok: false, not_owner: true, need_pin: isStoreDevice_(who0), error: 'เฉพาะเจ้าของร้านเท่านั้นที่กดจ่ายค่าส่งได้' };
  return withLock_(() => {
    const sh = ss.getSheetByName(ORDERS_PREFIX + 'shop_a');
    if (!sh) return { ok: false, error: 'ยังไม่มีออเดอร์ของร้านนี้' };
    const headers = headersOf_(sh);
    const courierCol = headers.indexOf('courier');
    const paidCol = headers.indexOf('commission_paid');
    if (courierCol === -1 || paidCol === -1) {
      return { ok: false, error: 'ไม่พบคอลัมน์ commission_paid - รันฟังก์ชัน migrateCommissionPaidColumn ใน Apps Script ก่อน' };
    }
    const lastRow = sh.getLastRow();
    if (lastRow < 2) return { ok: true };
    const couriers = sh.getRange(2, courierCol + 1, lastRow - 1, 1).getValues();
    const paid = sh.getRange(2, paidCol + 1, lastRow - 1, 1).getValues();
    const who = String(body.courier || '').trim();
    let changed = false;
    couriers.forEach((c, i) => {
      if (String(c[0] || '').trim() === who && !isTrue_(paid[i][0])) { paid[i][0] = true; changed = true; }
    });
    if (changed) sh.getRange(2, paidCol + 1, paid.length, 1).setValues(paid);
    CacheService.getScriptCache().remove('earnings');
    invalidateDashboard_();
    return { ok: true };
  });
}

function earningsCached_(ss) {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('earnings');
  if (hit) return JSON.parse(hit);
  const e = computeCourierEarnings_(ss);
  try { cache.put('earnings', JSON.stringify(e), 300); } catch (err) { /* ignore */ }
  return e;
}

/** ================== CUSTOMERS ================== */
function upsertCustomerIfNeeded_(ss, body) {
  const name = String(body.customer_name || '').trim();
  const phone = String(body.customer_phone || '').trim();
  const address = String(body.customer_address || '').trim();
  const note = String(body.customer_note || '').trim();

  if (!body.customer_id && name && body.save_customer === true) {
    const sh = ss.getSheetByName(SHEET_CUSTOMERS);
    if (sh) {
      sh.appendRow(buildOrderRow_(sh, {
        customer_id: 'CUS-' + new Date().getTime(),
        name: name, phone: phone, address: address, note: note, created_at: nowIso_(),
      }));
    }
  }
  return { customer_name: name, customer_phone: phone, customer_address: address, customer_note: note };
}

/** ================== USERS ================== */
function findUser_(ss, clientId) {
  const sh = ss.getSheetByName(SHEET_USERS);
  if (!sh) return null;
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return null;
  const headers = headersOf_(sh);
  const idCol = headers.indexOf('client_id');
  if (idCol === -1) return null;
  const ids = sh.getRange(2, idCol + 1, lastRow - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) {
    if (String(ids[i][0]) === String(clientId)) {
      const row = sh.getRange(i + 2, 1, 1, headers.length).getValues()[0];
      const obj = {};
      headers.forEach((h, c) => (obj[h] = row[c]));
      return obj;
    }
  }
  return null;
}

// "Admin" is what v1 used for the owner's own phone, so both count.
function isOwner_(user) {
  const p = String((user && user.permission) || '').trim().toLowerCase();
  return p === 'owner' || p === 'admin';
}

/** A shared shop device (the counter tablet): permission "Store" in Users.
 *  Staff pick the courier on every order; owner functions need the owner PIN. */
function isStoreDevice_(user) {
  return String((user && user.permission) || '').trim().toLowerCase() === 'store';
}

/** ================== DEVICE APPROVAL ==================
 *  Anyone who opens the web app can register, but a new device starts as
 *  "pending" and sees nothing until the owner approves it on the dashboard.
 *  Users.status: blank or "approved" = allowed (blank keeps phones registered
 *  before this existed working), "pending", "revoked". Owner/Admin rows are
 *  never locked out by status, so the owner cannot shut themselves out. */
const DEVICE_PENDING = 'pending';
const DEVICE_REVOKED = 'revoked';
const DEVICE_APPROVED = 'approved';

function isApprovedStatus_(status) {
  const s = String(status || '').trim().toLowerCase();
  return s === '' || s === DEVICE_APPROVED;
}

function isMember_(user) {
  return !!user && (isOwner_(user) || isApprovedStatus_(user.status));
}

/** 'approved' | 'pending' | 'revoked' | 'unregistered' */
function deviceState_(user) {
  if (!user) return 'unregistered';
  if (isMember_(user)) return DEVICE_APPROVED;
  return String(user.status).trim().toLowerCase() === DEVICE_REVOKED ? DEVICE_REVOKED : DEVICE_PENDING;
}

/** Every shop-side read and write goes through this (see MEMBER_GET / MEMBER_POST). */
function requireMember_(ss, clientId) {
  const user = clientId ? findUser_(ss, clientId) : null;
  if (!isMember_(user)) {
    const st = deviceState_(user);
    const err = new Error(st === DEVICE_REVOKED ? 'เครื่องนี้ถูกถอนสิทธิ์แล้ว'
      : st === DEVICE_PENDING ? 'เครื่องนี้รอเจ้าของร้านอนุมัติ' : 'เครื่องนี้ยังไม่ได้ลงทะเบียน');
    err.notMember = true;
    err.deviceState = st;
    throw err;
  }
  return user;
}

/** Owner: approve / revoke another device. */
function setDeviceStatus_(ss, body, owner) {
  const target = String(body.target_client_id || '');
  const status = String(body.status || '');
  if ([DEVICE_APPROVED, DEVICE_REVOKED].indexOf(status) === -1) return { ok: false, error: 'สถานะไม่ถูกต้อง' };
  if (!target || target === String(owner.client_id)) return { ok: false, error: 'เปลี่ยนสถานะเครื่องตัวเองไม่ได้' };
  return withLock_(() => {
    const sh = ss.getSheetByName(SHEET_USERS);
    addColumnIfMissing_(sh, 'status');
    const headers = headersOf_(sh);
    const last = sh.getLastRow();
    if (last < 2) return { ok: false, error: 'ไม่พบเครื่องนี้' };
    const ids = sh.getRange(2, headers.indexOf('client_id') + 1, last - 1, 1).getValues();
    const i = ids.findIndex(r => String(r[0]) === target);
    if (i === -1) return { ok: false, error: 'ไม่พบเครื่องนี้' };
    const perm = String(sh.getRange(i + 2, headers.indexOf('permission') + 1).getValues()[0][0] || '').trim().toLowerCase();
    if (status === DEVICE_REVOKED && (perm === 'owner' || perm === 'admin')) {
      return { ok: false, error: 'ถอนสิทธิ์เครื่องเจ้าของร้านไม่ได้ (เปลี่ยน permission ในชีตก่อน)' };
    }
    sh.getRange(i + 2, headers.indexOf('status') + 1).setValue(status);
    return { ok: true };
  });
}

/** Owner dashboard: every registered device, without the avatar photos
 *  (they are large base64 cells) — pending ones first. */
function listDevices_(ss) {
  const sh = ss.getSheetByName(SHEET_USERS);
  if (!sh || sh.getLastRow() < 2) return [];
  const headers = headersOf_(sh);
  const n = sh.getLastRow() - 1;
  const read = (name) => (headers.indexOf(name) > -1 ? sh.getRange(2, headers.indexOf(name) + 1, n, 1).getValues().map(r => r[0]) : new Array(n).fill(''));
  const ids = read('client_id'), names = read('name'), perms = read('permission'), statuses = read('status');
  const created = read('created_at'), seen = read('last_seen');
  const order = { pending: 0, approved: 1, revoked: 2 };
  return ids.map((id, i) => {
    if (!String(id || '').trim()) return null;
    const user = { client_id: String(id), permission: perms[i], status: statuses[i] };
    return {
      client_id: String(id), code: deviceCode_(id), name: String(names[i] || ''), permission: String(perms[i] || ''),
      state: deviceState_(user), owner: isOwner_(user),
      created_at: formatTimestamp_(created[i]), last_seen: formatTimestamp_(seen[i]),
    };
  }).filter(Boolean).sort((a, b) => order[a.state] - order[b.state] || String(b.created_at).localeCompare(String(a.created_at)));
}

/** Short code shown on the waiting phone and on the dashboard, so the owner
 *  can tell which phone is asking. */
function deviceCode_(clientId) {
  return String(clientId || '').replace(/[^a-z0-9]/gi, '').slice(-4).toUpperCase();
}

const PIN_TTL_SEC = 300;     // one PIN entry unlocks owner functions for 5 minutes
const PIN_MAX_FAILS = 5;     // then the device is locked out for PIN_LOCK_SEC
const PIN_LOCK_SEC = 300;

function pinTokenValid_(token, clientId) {
  if (!token) return false;
  const who = CacheService.getScriptCache().get('pin:' + token);
  return !!who && who === String(clientId);
}

/** Owner rights: an Owner/Admin user, or a Store device holding a fresh PIN token. */
function hasOwnerRights_(user, pinToken) {
  if (isOwner_(user)) return true;
  return isStoreDevice_(user) && pinTokenValid_(pinToken, user.client_id);
}

/** Store device asks to unlock owner functions. The PIN lives in Settings
 *  (owner_pin) and is only ever compared here, never sent to the device. */
function verifyOwnerPin_(ss, body) {
  const user = findUser_(ss, body.client_id);
  if (!user) return { ok: false, error: 'ไม่พบผู้ใช้' };
  if (isOwner_(user)) return { ok: true, owner: true }; // owner phones need no PIN
  if (!isStoreDevice_(user)) return { ok: false, error: 'ใช้ PIN ได้เฉพาะเครื่องหน้าร้าน' };
  const cache = CacheService.getScriptCache();
  const failKey = 'pinfail:' + user.client_id;
  const fails = Number(cache.get(failKey) || 0);
  if (fails >= PIN_MAX_FAILS) return { ok: false, locked: true, error: 'ใส่ PIN ผิดหลายครั้ง ลองใหม่อีก 5 นาที' };
  const norm = v => String(v === null || v === undefined ? '' : v).trim().replace(/^0+(?=\d)/, '');
  const real = norm(getSettingString_(ss, 'owner_pin', ''));
  if (!real) return { ok: false, error: 'ยังไม่ได้ตั้ง PIN — ใส่ตัวเลขในชีต Settings แถว owner_pin' };
  if (norm(body.pin) !== real) {
    cache.put(failKey, String(fails + 1), PIN_LOCK_SEC);
    const left = PIN_MAX_FAILS - fails - 1;
    return { ok: false, wrong: true, error: left > 0 ? `PIN ไม่ถูกต้อง (เหลือ ${left} ครั้ง)` : 'ใส่ PIN ผิดหลายครั้ง ลองใหม่อีก 5 นาที' };
  }
  cache.remove(failKey);
  const token = Utilities.getUuid().replace(/-/g, '');
  cache.put('pin:' + token, String(user.client_id), PIN_TTL_SEC);
  return { ok: true, pin_token: token, expires_in: PIN_TTL_SEC };
}

/** New users are always Staff — the permission sent by the phone is ignored
 *  (v1 trusted it, so anyone could have registered themselves as Owner).
 *  Promote someone by typing "Owner" in the Users sheet. */
function registerUser_(ss, body) {
  return withLock_(() => {
    const sh = ss.getSheetByName(SHEET_USERS);
    addColumnIfMissing_(sh, 'status'); // a new row must never land without a status
    const headers = headersOf_(sh);
    let user = findUser_(ss, body.client_id);
    const avatarUrl = body.avatar_base64 ? buildAvatarDataUri_(body.avatar_base64, body.avatar_mime) : (user ? user.avatar_url : '');

    if (!user) {
      sh.appendRow(headers.map(h => {
        if (h === 'client_id') return body.client_id;
        if (h === 'name') return body.name || 'ผู้ใช้งาน';
        if (h === 'permission') return 'Staff';
        if (h === 'created_at' || h === 'last_seen') return nowIso_();
        if (h === 'avatar_url') return avatarUrl || '';
        if (h === 'status') return DEVICE_PENDING;
        return '';
      }));
      return { ok: true, device_state: DEVICE_PENDING, device_code: deviceCode_(body.client_id),
        user: { client_id: body.client_id, name: body.name || 'ผู้ใช้งาน', permission: 'Staff', avatar_url: avatarUrl || '', status: DEVICE_PENDING } };
    }

    const ids = sh.getRange(2, headers.indexOf('client_id') + 1, sh.getLastRow() - 1, 1).getValues();
    const rowIdx = ids.findIndex(r => String(r[0]) === String(body.client_id)) + 2;
    const lastSeenCol = headers.indexOf('last_seen') + 1;
    if (lastSeenCol > 0) sh.getRange(rowIdx, lastSeenCol).setValue(nowIso_());
    if (body.avatar_base64) {
      const avatarCol = headers.indexOf('avatar_url') + 1;
      if (avatarCol > 0) sh.getRange(rowIdx, avatarCol).setValue(avatarUrl);
      user.avatar_url = avatarUrl;
    }
    return { ok: true, user: user, device_state: deviceState_(user), device_code: deviceCode_(body.client_id) };
  });
}

/** ================== APP BOOTSTRAP (rider app) ==================
 *  One request for everything the rider app needs (see v1 notes: every call
 *  costs ~3s in the shared queue). v2 adds the store hours so the app can warn
 *  about "shop closed" without another request; stock_qty is already part of
 *  each inventory row. */
function buildBootstrap_(ss, clientId) {
  const inventory = {};
  sheetToObjects_(ss.getSheetByName(SHEET_INVENTORY))
    .filter(i => isTrue_(i.active))
    .sort((a, b) => Number(a.sort_order || 0) - Number(b.sort_order || 0))
    .forEach(i => {
      const sid = String(i.store_id);
      if (!inventory[sid]) inventory[sid] = [];
      inventory[sid].push(i);
    });
  const customersSh = ss.getSheetByName(SHEET_CUSTOMERS);
  let hours = { hours: [], holidays: [] };
  try { hours = readHours_(ss); } catch (err) { logError_('bootstrap/hours', err); }
  hours.holidays = hours.holidays.filter(h => h.date >= ymdOffset_(-1));

  const user = clientId ? findUser_(ss, clientId) : null;
  const state = deviceState_(user);
  if (state !== DEVICE_APPROVED) {
    // registered-but-not-approved (or unknown) device: who it is, nothing else
    return {
      user: user, device_state: state, device_code: deviceCode_(clientId),
      my_courier: '', store_device: false, courier_choices: [], stores: [], couriers: [],
      inventory: {}, customers: [], hours: { hours: [], holidays: [] }, line_pending: {},
    };
  }
  return {
    user: user,
    device_state: state,
    my_courier: user && !isStoreDevice_(user) ? courierNameOf_(user) : '',
    store_device: isStoreDevice_(user),
    // Owner/Admin may record an order for another courier, a Store device must
    // pick one on every order; nobody else gets the list
    courier_choices: isOwner_(user) || isStoreDevice_(user) ? courierChoices_(ss) : [],
    stores: sheetToObjects_(ss.getSheetByName(SHEET_STORES)).filter(s => isTrue_(s.active)),
    couriers: sheetToObjects_(ss.getSheetByName(SHEET_COURIERS)).filter(c => isTrue_(c.active)), // legacy, unused by v2 app
    inventory: inventory,
    customers: customersSh ? sheetToObjects_(customersSh) : [],
    hours: hours,
    // waiting LINE orders per store (the badge on "LINE orders"); registered users only
    line_pending: user ? safeLinePending_(ss) : {},
  };
}

function safeLinePending_(ss) {
  try { return linePendingCounts_(ss); } catch (err) { logError_('bootstrap/line', err); return {}; }
}

/** ================== DASHBOARD (owner only) ================== */
function buildDashboard_(ss) {
  const now = new Date();
  const t = bkk_(now);
  const stores = sheetToObjects_(ss.getSheetByName(SHEET_STORES)).filter(s => isTrue_(s.active))
    .map(s => ({ store_id: String(s.store_id), name: s.name, color: s.color, logo_emoji: s.logo_emoji }));
  const hours = readHours_(ss);
  const openNow = {};
  stores.forEach(s => (openNow[s.store_id] = storeOpenState_(hours, s.store_id, now)));

  const inv = readInventory_(ss);
  const inventory = inv.rows.map(r => ({
    store_id: String(r.store_id), item_id: String(r.item_id), item_name: r.item_name,
    price: Number(r.price || 0), cost_price: r.cost_price === '' ? null : Number(r.cost_price),
    active: isTrue_(r.active), sort_order: Number(r.sort_order || 0), image_url: String(r.image_url || ''),
    stock_item_id: String(r.stock_item_id || ''), stock_per_unit: perUnit_(r),
    stock_qty: isTracked_(r) ? Number(r.stock_qty) : null,
    low_stock_alert: r.low_stock_alert === '' || r.low_stock_alert === undefined ? null : Number(r.low_stock_alert),
  }));

  const dailySh = ss.getSheetByName(SHEET_DAILY);
  const cutoff = ymdOffset_(-62);
  const daily = readTail_(dailySh, 6000)
    .filter(r => fmtDate_(r.date) >= cutoff)
    .map(r => [fmtDate_(r.date), String(r.store_id), String(r.dim), String(r.key), String(r.label),
      Number(r.orders || 0), Number(r.qty || 0), Number(r.revenue || 0), Number(r.cost || 0),
      Number(r.revenue_costed || 0), Number(r.after_hours || 0), Number(r.outsourced || 0), Number(r.voided || 0)]);

  const recent = {};
  stores.forEach(s => {
    recent[s.store_id] = readTail_(ss.getSheetByName(ORDERS_PREFIX + s.store_id), 25).reverse().map(r => ({
      order_id: String(r.order_id), timestamp: formatTimestamp_(r.timestamp), user_name: r.user_name,
      courier: r.courier, customer_name: r.customer_name || '', total: Number(r.total || 0),
      status: String(r.status || ''), item_summary: r.item_summary,
      after_hours: isTrue_(r.after_hours), outsourced: String(r.outsourced || ''),
    }));
  });

  const moves = readTail_(ss.getSheetByName(SHEET_MOVES), 60).reverse().map(r => ({
    timestamp: formatTimestamp_(r.timestamp), store_id: String(r.store_id), item_id: String(r.item_id),
    item_name: r.item_name, change: Number(r.change || 0),
    balance_after: r.balance_after === '' || r.balance_after === undefined ? '' : Number(r.balance_after),
    type: r.type, ref: String(r.ref || ''), user_name: r.user_name, note: r.note,
    total_price: r.total_price === '' || r.total_price === undefined ? null : Number(r.total_price),
    unit_cost: r.unit_cost === '' || r.unit_cost === undefined ? null : Number(r.unit_cost),
  }));

  const damaged = readTail_(ss.getSheetByName(SHEET_DAMAGED), 300).reverse().map(r => ({
    damage_id: String(r.damage_id), timestamp: formatTimestamp_(r.timestamp), store_id: String(r.store_id),
    item_id: String(r.item_id), item_name: r.item_name, qty: Number(r.qty || 0), reason: r.reason, note: r.note,
    cost_loss: r.cost_loss === '' ? null : Number(r.cost_loss), user_name: r.user_name, status: String(r.status || ''),
    // photos stay out of this payload (tens of KB each); the dashboard asks for one on tap
    report_id: String(r.report_id || ''), has_photo: !!String(r.photo || ''),
    approved_by: String(r.approved_by || ''), approved_at: formatTimestamp_(r.approved_at),
  }));

  const cmds = readTail_(ss.getSheetByName(SHEET_LINEJS_CMDS), 15).reverse().map(r => ({
    cmd_id: String(r.cmd_id), created_at: String(r.created_at), cmd: r.cmd, status: r.status,
    result: r.result, done_at: String(r.done_at || ''), user_name: r.user_name,
    // set_config payload lets the dashboard's on/off switch show what is still on its way
    payload: r.cmd === 'set_config' ? safeJson_(r.payload_json) : null,
  }));

  const errors = readTail_(ss.getSheetByName(SHEET_ERRORS), 15).reverse().map(r => ({
    timestamp: formatTimestamp_(r.timestamp), where: r.where, message: r.message,
  }));

  let earnings = [];
  try { earnings = earningsCached_(ss); } catch (err) { logError_('dashboard/earnings', err); }

  const props = PropertiesService.getScriptProperties();
  return {
    generated_at: nowIso_(),
    env: envName_(),
    today: t.ymd,
    stores: stores,
    hours: hours.hours,
    holidays: hours.holidays.filter(h => h.date >= ymdOffset_(-7)),
    open_now: openNow,
    inventory: inventory,
    low_stock_default: getSettingNumber_(ss, 'low_stock_default', 5),
    daily: { cols: DAILY_HEADERS, rows: daily },
    recent_orders: recent,
    moves: moves,
    damaged: damaged,
    earnings: earnings,
    linejs_commands: cmds,
    linejs_store_id: getSettingString_(ss, 'linejs_store_id', 'shop_a'),
    errors: errors,
    maintenance: {
      last_nightly: props.getProperty('LAST_NIGHTLY') || '',
      last_backup: props.getProperty('LAST_BACKUP') || '',
      last_archive: props.getProperty('LAST_ARCHIVE') || '',
    },
  };
}

/** The cached part is everything that comes from the sheets; LineJs status
 *  lives in Script Properties and is always read live (it changes every 2 min). */
function getDashboard_(ss, fresh) {
  let core = null;
  if (!fresh) {
    const hit = cacheGetBig_(DASH_CACHE_KEY);
    if (hit) { try { core = JSON.parse(hit); core.from_cache = true; } catch (e) { core = null; } }
  }
  if (!core) {
    core = buildDashboard_(ss);
    cachePutBig_(DASH_CACHE_KEY, JSON.stringify(core), getSettingNumber_(ss, 'dashboard_cache_seconds', 90));
    core.from_cache = false;
  }
  core.linejs = readLineJsStatus_();
  core.devices = listDevices_(ss); // never cached: an approval must show at once
  core.server_now = nowIso_();
  return core;
}

function requireOwner_(ss, clientId, pinToken) {
  const user = findUser_(ss, clientId);
  if (!isMember_(user) || !hasOwnerRights_(user, pinToken)) {
    const err = new Error(isStoreDevice_(user) ? 'ต้องใส่ PIN เจ้าของร้านก่อน' : 'หน้านี้สำหรับเจ้าของร้าน (Owner / Admin) เท่านั้น');
    err.notOwner = true;
    err.needPin = isStoreDevice_(user);
    throw err;
  }
  return user;
}

/** ================== OWNER ACTIONS ================== */
/** Receiving goods. Optional total_price (what was paid for the whole delivery)
 *  gives unit_cost = total_price / packs, which is always written to StockMoves.
 *  Only when the owner ticks set_cost does it also become the item's cost_price
 *  (and cost_price of every "x3" pack drawing from it = unit_cost × packs per set),
 *  because cost_price drives profit, damage value AND the courier commission. */
function receiveStock_(ss, body, user) {
  return withLock_(() => {
    const inv = readInventory_(ss);
    const item = inv.byId[String(body.item_id)];
    if (!item) return { ok: false, error: 'ไม่พบสินค้า' };
    const qty = Number(body.qty);
    if (!(qty > 0)) return { ok: false, error: 'จำนวนต้องมากกว่า 0' };
    const hasPrice = body.total_price !== '' && body.total_price !== null && body.total_price !== undefined;
    const totalPrice = hasPrice ? Number(body.total_price) : null;
    if (hasPrice && !(totalPrice >= 0)) return { ok: false, error: 'ราคาไม่ถูกต้อง' };
    if (body.set_cost && !hasPrice) return { ok: false, error: 'ต้องใส่ราคาก่อนถึงจะใช้เป็นต้นทุนใหม่ได้' };

    const key = stockKey_(inv, item);
    const s = inv.byId[key];
    const add = qty * perUnit_(item);
    const unitCost = hasPrice ? Math.round((totalPrice / add) * 10000) / 10000 : null;
    const before = isTracked_(s) ? Number(s.stock_qty) : 0;
    const after = round2_(before + add);
    setStockCell_(inv, key, after);

    const movesSh = ensureTextSheet_(ss, SHEET_MOVES, MOVES_HEADERS, ['timestamp', 'store_id', 'item_id', 'type', 'ref']);
    if (hasPrice) { addColumnIfMissing_(movesSh, 'total_price'); addColumnIfMissing_(movesSh, 'unit_cost'); }
    appendObjects_(movesSh, [{
      timestamp: nowIso_(), store_id: s.store_id, item_id: key, item_name: s.item_name, change: add,
      balance_after: after, type: 'รับของเข้า', ref: '', user_name: user.name, note: String(body.note || ''),
      total_price: hasPrice ? totalPrice : '', unit_cost: hasPrice ? unitCost : '',
    }]);

    const costUpdated = [];
    if (body.set_cost) {
      const c = inv.col('cost_price');
      if (c === -1) throw new Error('ไม่พบคอลัมน์ cost_price ในชีต Inventory');
      inv.sh.getRange(s._row, c + 1).setValue(unitCost);
      costUpdated.push({ item_id: key, item_name: s.item_name, cost_price: unitCost });
      inv.rows.forEach(r => {
        if (String(r.stock_item_id || '').trim() !== key || String(r.item_id) === key) return;
        const packCost = Math.round(unitCost * perUnit_(r) * 10000) / 10000;
        inv.sh.getRange(r._row, c + 1).setValue(packCost);
        costUpdated.push({ item_id: String(r.item_id), item_name: r.item_name, cost_price: packCost });
      });
      CacheService.getScriptCache().remove('earnings'); // commission depends on cost_price
    }
    invalidateDashboard_();
    return { ok: true, item_id: key, stock_qty: after, unit_cost: unitCost, cost_updated: costUpdated };
  });
}

/** Stock count: sets the real number found on the shelf. qty = '' stops tracking. */
function setStock_(ss, body, user) {
  return withLock_(() => {
    const inv = readInventory_(ss);
    const s = inv.byId[String(body.item_id)];
    if (!s) return { ok: false, error: 'ไม่พบสินค้า' };
    if (body.qty === '' || body.qty === null || body.qty === undefined) {
      setStockCell_(inv, String(s.item_id), null);
      appendMoves_(ss, [{ timestamp: nowIso_(), store_id: s.store_id, item_id: s.item_id, item_name: s.item_name, change: 0, balance_after: '', type: 'หยุดนับสต็อก', ref: '', user_name: user.name, note: String(body.note || '') }]);
      invalidateDashboard_();
      return { ok: true, stock_qty: null };
    }
    const qty = Number(body.qty);
    if (isNaN(qty) || qty < 0) return { ok: false, error: 'จำนวนไม่ถูกต้อง' };
    const before = isTracked_(s) ? Number(s.stock_qty) : 0;
    setStockCell_(inv, String(s.item_id), qty);
    appendMoves_(ss, [{ timestamp: nowIso_(), store_id: s.store_id, item_id: s.item_id, item_name: s.item_name, change: round2_(qty - before), balance_after: qty, type: 'นับสต็อก', ref: '', user_name: user.name, note: String(body.note || '') }]);
    invalidateDashboard_();
    return { ok: true, stock_qty: qty };
  });
}

function saveItemSettings_(ss, body) {
  return withLock_(() => {
    const inv = readInventory_(ss);
    const s = inv.byId[String(body.item_id)];
    if (!s) return { ok: false, error: 'ไม่พบสินค้า' };
    const set = (col, v) => {
      const c = inv.col(col);
      if (c === -1) throw new Error('ไม่พบคอลัมน์ ' + col + ' — รัน setupV2 ก่อน');
      inv.sh.getRange(s._row, c + 1).setValue(v);
    };
    if ('low_stock_alert' in body) set('low_stock_alert', body.low_stock_alert === '' || body.low_stock_alert === null ? '' : Number(body.low_stock_alert));
    if ('stock_item_id' in body) {
      const link = String(body.stock_item_id || '').trim();
      if (link && (!inv.byId[link] || link === String(s.item_id))) return { ok: false, error: 'สินค้าที่ตัดสต็อกไม่ถูกต้อง' };
      set('stock_item_id', link);
    }
    if ('stock_per_unit' in body) {
      const n = Number(body.stock_per_unit);
      set('stock_per_unit', n > 0 ? n : '');
    }
    invalidateDashboard_();
    return { ok: true };
  });
}

/** ================== DAMAGED GOODS ==================
 *  Owner entries (dashboard) are confirmed at once. Staff reports (rider app)
 *  arrive as DAMAGE_PENDING and touch stock only when the owner approves them. */
function ensureDamagedSheet_(ss) {
  const sh = ensureTextSheet_(ss, SHEET_DAMAGED, DAMAGED_HEADERS, ['damage_id', 'timestamp', 'store_id', 'item_id', 'stock_item_id', 'report_id', 'approved_at']);
  const have = headersOf_(sh);
  DAMAGED_HEADERS.forEach(h => { if (have.indexOf(h) === -1) addColumnIfMissing_(sh, h); });
  return sh;
}

/** Several reasons can be ticked; they are stored as one text, e.g.
 *  "แตก / รั่ว, บุบ / ฉลากเสีย". Accepts `reasons` (array) or `reason` (text). */
function damageReasonText_(body) {
  const list = Array.isArray(body.reasons) ? body.reasons : [body.reason];
  const seen = {};
  return list.map(r => String(r || '').trim()).filter(r => r && !seen[r] && (seen[r] = true)).join(', ').slice(0, 200);
}

function damageCost_(item, qty) {
  return item.cost_price === '' || item.cost_price === null || item.cost_price === undefined || isNaN(Number(item.cost_price))
    ? '' : round2_(Number(item.cost_price) * qty);
}

/** Takes damaged packs off stock (never below 0). Returns what was taken. */
function deductDamageStock_(ss, inv, item, qty, ref, userName, reason) {
  const key = stockKey_(inv, item);
  const s = inv.byId[key];
  let deducted = 0;
  if (isTracked_(s)) {
    const before = Number(s.stock_qty);
    deducted = Math.min(before, qty * perUnit_(item));
    const after = round2_(before - deducted);
    setStockCell_(inv, key, after);
    appendMoves_(ss, [{ timestamp: nowIso_(), store_id: s.store_id, item_id: key, item_name: s.item_name, change: -deducted, balance_after: after, type: 'เสียหาย', ref: ref, user_name: userName, note: String(reason || '') }]);
  }
  return { key: key, deducted: deducted };
}

function recordDamage_(ss, body, user) {
  return withLock_(() => {
    const inv = readInventory_(ss);
    const item = inv.byId[String(body.item_id)];
    if (!item) return { ok: false, error: 'ไม่พบสินค้า' };
    const qty = Number(body.qty);
    if (!(qty > 0)) return { ok: false, error: 'จำนวนต้องมากกว่า 0' };
    const damageId = 'DMG-' + new Date().getTime();
    const taken = deductDamageStock_(ss, inv, item, qty, damageId, user.name, damageReasonText_(body));
    appendObjects_(ensureDamagedSheet_(ss), [{
      damage_id: damageId, timestamp: nowIso_(), store_id: String(item.store_id), item_id: String(item.item_id),
      item_name: item.item_name, qty: qty, reason: damageReasonText_(body), note: String(body.note || ''),
      cost_loss: damageCost_(item, qty), stock_deducted: taken.deducted, stock_item_id: taken.key, user_name: user.name,
      status: ORDER_STATUS_SAVED, client_id: String(body.client_id || ''), approved_by: user.name, approved_at: nowIso_(),
    }]);
    invalidateDashboard_();
    return { ok: true, damage_id: damageId };
  });
}

/** Rider app: any registered user can report damaged goods for one store, several
 *  items at once, with an optional photo. Nothing happens to stock until the owner
 *  approves each line in the dashboard. Retry-safe through client_uid. */
function reportDamage_(ss, body) {
  const user = findUser_(ss, body.client_id);
  if (!user) return { ok: false, error: 'ไม่พบผู้ใช้ — กรอกชื่อในแอปก่อน' };
  const items = (Array.isArray(body.items) ? body.items : [])
    .map(it => ({ item_id: String(it.item_id || ''), qty: Number(it.qty) }))
    .filter(it => it.item_id && it.qty > 0);
  if (!items.length) return { ok: false, error: 'เลือกสินค้าที่เสียหายอย่างน้อย 1 รายการ' };
  const reason = damageReasonText_(body);
  if (!reason) return { ok: false, error: 'เลือกสาเหตุก่อน' };
  let photo = '';
  if (body.photo_base64) {
    photo = buildAvatarDataUri_(body.photo_base64, body.photo_mime);
    if (photo.length > 49000) return { ok: false, error: 'รูปใหญ่เกินไป ลองถ่ายใหม่' }; // one sheet cell holds ~50,000 characters
  }

  return idempotent_(body.client_uid, () => withLock_(() => {
    const inv = readInventory_(ss);
    for (let i = 0; i < items.length; i++) {
      const row = inv.byId[items[i].item_id];
      if (!row || String(row.store_id) !== String(body.store_id)) return { ok: false, error: 'ไม่พบสินค้าในร้านนี้: ' + items[i].item_id };
    }
    const ts = nowIso_();
    const base = new Date().getTime();
    const reportId = 'DRP-' + base;
    appendObjects_(ensureDamagedSheet_(ss), items.map((it, i) => {
      const row = inv.byId[it.item_id];
      return {
        damage_id: 'DMG-' + base + '-' + (i + 1), timestamp: ts, store_id: String(body.store_id), item_id: it.item_id,
        item_name: row.item_name, qty: it.qty, reason: reason, note: String(body.note || '').slice(0, 500),
        cost_loss: damageCost_(row, it.qty), stock_deducted: 0, stock_item_id: stockKey_(inv, row),
        user_name: user.name, status: DAMAGE_PENDING, report_id: reportId, client_id: String(body.client_id),
        photo: i === 0 ? photo : '',
      };
    }));
    invalidateDashboard_();
    return { ok: true, report_id: reportId, count: items.length, timestamp: ts };
  }));
}

/** Rider app list: last DAMAGE_REPORT_DAYS days of one store, newest first.
 *  Cost is the owner's business and photos are fetched one at a time on tap,
 *  so neither is in here. */
function getDamageReports_(ss, p) {
  const user = findUser_(ss, p.client_id);
  if (!user) return { ok: false, error: 'ไม่พบผู้ใช้' };
  const cutoff = ymdOffset_(-DAMAGE_REPORT_DAYS);
  const rows = readTail_(ss.getSheetByName(SHEET_DAMAGED), 800)
    .filter(r => String(r.store_id) === String(p.store_id) && formatTimestamp_(r.timestamp).slice(0, 10) >= cutoff)
    .reverse();
  const withPhoto = {};
  rows.forEach(r => { if (String(r.photo || '') && r.report_id) withPhoto[String(r.report_id)] = true; });
  return {
    ok: true,
    reports: rows.map(r => ({
      damage_id: String(r.damage_id), report_id: String(r.report_id || ''), timestamp: formatTimestamp_(r.timestamp),
      item_id: String(r.item_id), item_name: r.item_name, qty: Number(r.qty || 0), reason: r.reason, note: r.note,
      user_name: r.user_name, mine: String(r.client_id || '') === String(p.client_id), status: String(r.status || ''),
      has_photo: !!String(r.photo || '') || !!withPhoto[String(r.report_id || '')],
    })),
  };
}

/** One report's photo, for any registered user (rider list) or the owner. */
function getDamagePhoto_(ss, p) {
  if (!findUser_(ss, p.client_id)) return { ok: false, error: 'ไม่พบผู้ใช้' };
  const rows = readTail_(ss.getSheetByName(SHEET_DAMAGED), 2000);
  const hit = rows.find(r => String(r.damage_id) === String(p.damage_id));
  if (!hit) return { ok: false, error: 'ไม่พบรายการ' };
  const withPhoto = String(hit.photo || '') ? hit
    : rows.find(r => hit.report_id && String(r.report_id) === String(hit.report_id) && String(r.photo || ''));
  return withPhoto ? { ok: true, photo: String(withPhoto.photo) } : { ok: false, error: 'รายการนี้ไม่มีรูป' };
}

/** Owner decides on a pending staff report line. approve: stock comes off now. */
function decideDamage_(ss, body, user, approve) {
  return withLock_(() => {
    const sh = ss.getSheetByName(SHEET_DAMAGED);
    if (!sh || sh.getLastRow() < 2) return { ok: false, error: 'ไม่พบรายการ' };
    const headers = headersOf_(sh);
    const data = sh.getRange(2, 1, sh.getLastRow() - 1, headers.length).getValues();
    const c = (n) => headers.indexOf(n);
    for (let i = data.length - 1; i >= 0; i--) {
      if (String(data[i][c('damage_id')]) !== String(body.damage_id)) continue;
      const status = String(data[i][c('status')]).trim();
      if (status !== DAMAGE_PENDING) {
        return { ok: true, already: true, status: status }; // decided before (e.g. a retry): nothing more to do
      }
      const rowNum = i + 2;
      const set = (col, v) => { if (c(col) > -1) sh.getRange(rowNum, c(col) + 1).setValue(v); };
      if (approve) {
        const inv = readInventory_(ss);
        const item = inv.byId[String(data[i][c('item_id')])];
        if (!item) return { ok: false, error: 'ไม่พบสินค้านี้ใน Inventory แล้ว' };
        const taken = deductDamageStock_(ss, inv, item, Number(data[i][c('qty')] || 0), String(body.damage_id), user.name, data[i][c('reason')]);
        set('stock_deducted', taken.deducted);
        set('stock_item_id', taken.key);
        set('status', ORDER_STATUS_SAVED);
      } else {
        set('status', DAMAGE_REJECTED);
      }
      set('approved_by', user.name);
      set('approved_at', nowIso_());
      invalidateDashboard_();
      return { ok: true, status: approve ? ORDER_STATUS_SAVED : DAMAGE_REJECTED };
    }
    return { ok: false, error: 'ไม่พบรายการ' };
  });
}

function voidDamage_(ss, body, user) {
  return withLock_(() => {
    const sh = ss.getSheetByName(SHEET_DAMAGED);
    if (!sh || sh.getLastRow() < 2) return { ok: false, error: 'ไม่พบรายการ' };
    const headers = headersOf_(sh);
    const last = sh.getLastRow();
    const data = sh.getRange(2, 1, last - 1, headers.length).getValues();
    const c = (n) => headers.indexOf(n);
    for (let i = data.length - 1; i >= 0; i--) {
      if (String(data[i][c('damage_id')]) !== String(body.damage_id)) continue;
      if (String(data[i][c('status')]).trim() === ORDER_STATUS_VOID) return { ok: true, already: true };
      sh.getRange(i + 2, c('status') + 1).setValue(ORDER_STATUS_VOID);
      const back = Number(data[i][c('stock_deducted')] || 0);
      const key = String(data[i][c('stock_item_id')] || '');
      if (back > 0 && key) {
        const inv = readInventory_(ss);
        const s = inv.byId[key];
        if (isTracked_(s)) {
          const after = round2_(Number(s.stock_qty) + back);
          setStockCell_(inv, key, after);
          appendMoves_(ss, [{ timestamp: nowIso_(), store_id: s.store_id, item_id: key, item_name: s.item_name, change: back, balance_after: after, type: 'ยกเลิกรายการเสียหาย', ref: String(body.damage_id), user_name: user.name, note: '' }]);
        }
      }
      invalidateDashboard_();
      return { ok: true };
    }
    return { ok: false, error: 'ไม่พบรายการ' };
  });
}

function saveStoreHours_(ss, body) {
  return withLock_(() => {
    const storeId = String(body.store_id || '');
    if (!storeId || !Array.isArray(body.rows)) return { ok: false, error: 'ข้อมูลไม่ครบ' };
    const sh = ensureTextSheet_(ss, SHEET_HOURS, HOURS_HEADERS, ['store_id', 'open_time', 'close_time']);
    const cfg = readHours_(ss);
    const keep = cfg.hours.filter(h => h.store_id !== storeId);
    const mine = body.rows.map(r => ({
      store_id: storeId, day: Number(r.day), open_time: normHm_(r.open_time), close_time: normHm_(r.close_time), closed: !!r.closed,
    })).filter(r => r.day >= 0 && r.day <= 6);
    const all = keep.concat(mine).map(h => [h.store_id, h.day, h.open_time, h.close_time, h.closed]);
    const last = sh.getLastRow();
    if (last > 1) sh.getRange(2, 1, last - 1, HOURS_HEADERS.length).clearContent();
    if (all.length) sh.getRange(2, 1, all.length, HOURS_HEADERS.length).setValues(all);
    invalidateDashboard_();
    return { ok: true };
  });
}

function saveHoliday_(ss, body, remove) {
  return withLock_(() => {
    const date = String(body.date || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, error: 'วันที่ไม่ถูกต้อง' };
    const storeId = String(body.store_id || '*');
    const sh = ensureTextSheet_(ss, SHEET_HOLIDAYS, HOLIDAYS_HEADERS, ['date', 'store_id']);
    const cfg = readHours_(ss);
    let list = cfg.holidays.filter(h => !(h.date === date && h.store_id === storeId));
    if (!remove) list.push({ date: date, store_id: storeId, note: String(body.note || '') });
    list = list.filter(h => h.date >= ymdOffset_(-60)).sort((a, b) => (a.date < b.date ? -1 : 1));
    const last = sh.getLastRow();
    if (last > 1) sh.getRange(2, 1, last - 1, HOLIDAYS_HEADERS.length).clearContent();
    if (list.length) sh.getRange(2, 1, list.length, HOLIDAYS_HEADERS.length).setValues(list.map(h => [h.date, h.store_id, h.note]));
    invalidateDashboard_();
    return { ok: true };
  });
}

/** ================== LineJs RELAY ==================
 *  LineJs_v2 runs on the shop PC and calls `lineJsSync` every ~2 minutes with
 *  its status. The dashboard queues commands in the LineJsCommands sheet; the
 *  next sync picks them up and reports the result on the sync after that.
 *  Commands older than 30 minutes are expired instead of run, so a PC that
 *  wakes up hours later doesn't fire an old "post now". */
function lineJsCommand_(ss, body, user) {
  const cmd = String(body.cmd || '');
  if (LINEJS_COMMANDS.indexOf(cmd) === -1) return { ok: false, error: 'คำสั่งไม่ถูกต้อง' };
  return withLock_(() => {
    const sh = ensureTextSheet_(ss, SHEET_LINEJS_CMDS, LINEJS_CMD_HEADERS, ['cmd_id', 'created_at', 'done_at']);
    const cmdId = 'CMD-' + new Date().getTime();
    appendObjects_(sh, [{ cmd_id: cmdId, created_at: nowIso_(), cmd: cmd, payload_json: JSON.stringify(body.payload || {}), status: 'pending', result: '', done_at: '', user_name: user.name }]);
    invalidateDashboard_();
    return { ok: true, cmd_id: cmdId };
  });
}

function readLineJsStatus_() {
  const props = PropertiesService.getScriptProperties();
  let status = null;
  try { status = JSON.parse(props.getProperty('LINEJS_STATUS') || 'null'); } catch (e) { status = null; }
  const hb = Number(props.getProperty('LINEJS_HEARTBEAT') || 0);
  return { status: status, heartbeat_ms: hb, age_sec: hb ? Math.round((Date.now() - hb) / 1000) : null };
}

function lineJsSync_(ss, body) {
  const secret = PropertiesService.getScriptProperties().getProperty('LINEJS_SECRET');
  if (!secret || String(body.secret || '') !== secret) return { ok: false, error: 'unauthorized' };

  const props = PropertiesService.getScriptProperties();
  if (body.status) {
    const s = JSON.stringify(body.status);
    if (s.length < 8500) props.setProperty('LINEJS_STATUS', s);
  }
  props.setProperty('LINEJS_HEARTBEAT', String(Date.now()));

  const storeId = getSettingString_(ss, 'linejs_store_id', 'shop_a');
  const hours = readHours_(ss);
  const out = {
    ok: true,
    store_id: storeId,
    hours: hours.hours.filter(h => h.store_id === storeId),
    holidays: hours.holidays.filter(h => (h.store_id === '*' || h.store_id === storeId) && h.date >= ymdOffset_(-1)),
    commands: [],
  };

  const sh = ss.getSheetByName(SHEET_LINEJS_CMDS);
  if (!sh || sh.getLastRow() < 2) return out;

  const done = Array.isArray(body.done) ? body.done : [];
  withLock_(() => {
    const headers = headersOf_(sh);
    const last = sh.getLastRow();
    const n = Math.min(60, last - 1);
    const start = last - n + 1;
    const data = sh.getRange(start, 1, n, headers.length).getValues();
    const c = (k) => headers.indexOf(k);
    let changed = false;
    const doneById = {};
    done.forEach(d => (doneById[String(d.cmd_id)] = d));
    const nowMs = Date.now();
    data.forEach(r => {
      const id = String(r[c('cmd_id')]);
      const status = String(r[c('status')]);
      if (doneById[id] && (status === 'sent' || status === 'pending')) {
        r[c('status')] = doneById[id].ok ? 'done' : 'error';
        r[c('result')] = String(doneById[id].result || '').slice(0, 300);
        r[c('done_at')] = nowIso_();
        changed = true;
      } else if (status === 'pending') {
        const created = Number(id.replace('CMD-', '')) || 0;
        if (nowMs - created > 30 * 60000) {
          r[c('status')] = 'expired';
          changed = true;
        } else {
          let payload = {};
          try { payload = JSON.parse(r[c('payload_json')] || '{}'); } catch (e) { payload = {}; }
          out.commands.push({ cmd_id: id, cmd: String(r[c('cmd')]), payload: payload });
          r[c('status')] = 'sent';
          changed = true;
        }
      }
    });
    if (changed) {
      sh.getRange(start, 1, n, headers.length).setValues(data);
      invalidateDashboard_();
    }
  });
  return out;
}

/** ================== MAINTENANCE (triggers) ================== */
function installTriggers() {
  ScriptApp.getProjectTriggers().forEach(tr => {
    const fn = tr.getHandlerFunction();
    if (fn === 'nightlyMaintenance' || fn === 'hourlyHealthCheck') ScriptApp.deleteTrigger(tr);
  });
  ScriptApp.newTrigger('nightlyMaintenance').timeBased().atHour(3).everyDays(1).inTimezone(TZ).create();
  ScriptApp.newTrigger('hourlyHealthCheck').timeBased().everyHours(1).create();
  Logger.log('ติดตั้ง trigger แล้ว: nightlyMaintenance (ตี 3 ทุกวัน), hourlyHealthCheck (ทุกชั่วโมง)');
}

/** 03:00 every night: rebuild the last 2 days of stats, back up the whole
 *  spreadsheet, trim the error log, and on the 1st of the month archive old
 *  settled orders. Each step is independent — one failing doesn't stop the rest. */
function nightlyMaintenance() {
  const ss = getSS_();
  const props = PropertiesService.getScriptProperties();
  const step = (name, fn) => { try { fn(); } catch (err) { logError_('nightly/' + name, err); } };

  step('rebuild', () => withLock_(() => rebuildDailyStats_(ss, 2)));
  // staging data is a throw-away copy: no Drive backups, no archive spreadsheet
  if (isProd_()) step('backup', () => { backupSpreadsheet_(ss); props.setProperty('LAST_BACKUP', nowIso_()); });
  step('trim', () => trimSheet_(ss, SHEET_ERRORS, 500));
  if (isProd_() && bkk_().ymd.slice(8) === '01') {
    step('archive', () => { archiveOld_(ss); props.setProperty('LAST_ARCHIVE', nowIso_()); });
  }
  props.setProperty('LAST_NIGHTLY', nowIso_());
  invalidateDashboard_();
}

/** Run by hand to archive right now instead of waiting for the 1st. */
function archiveNow() {
  archiveOld_(getSS_());
  PropertiesService.getScriptProperties().setProperty('LAST_ARCHIVE', nowIso_());
}

function hourlyHealthCheck() {
  const st = readLineJsStatus_();
  const enabled = st.status && st.status.config && st.status.config.enabled;
  if (enabled && st.age_sec !== null && st.age_sec > 20 * 60) {
    sendAlert_('LineJs ไม่ได้ติดต่อมา ' + Math.round(st.age_sec / 60) + ' นาที',
      'โปรแกรม LineJs_v2 บนคอมที่ร้านอาจปิดอยู่ หรือเน็ตหลุด ตารางโพสต์จะไม่ทำงานจนกว่าจะเปิดใหม่',
      'ALERT_LINEJS_AT', 6 * 3600000);
  }
}

function backupSpreadsheet_(ss) {
  const name = 'POS_MultiStore_Backups';
  const it = DriveApp.getFoldersByName(name);
  const folder = it.hasNext() ? it.next() : DriveApp.createFolder(name);
  DriveApp.getFileById(ss.getId()).makeCopy('POS_backup_' + bkk_().ymd, folder);
  const cutoff = Date.now() - 30 * 86400000;
  const files = folder.getFiles();
  while (files.hasNext()) {
    const f = files.next();
    if (f.getDateCreated().getTime() < cutoff) f.setTrashed(true);
  }
}

function trimSheet_(ss, name, keepRows) {
  const sh = ss.getSheetByName(name);
  if (!sh) return;
  const extra = sh.getLastRow() - 1 - keepRows;
  if (extra > 0) sh.deleteRows(2, extra);
}

function getArchiveSS_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('ARCHIVE_SS_ID');
  if (id) {
    try { return SpreadsheetApp.openById(id); } catch (e) { /* recreate below */ }
  }
  const arch = SpreadsheetApp.create('POS_MultiStore_Archive');
  props.setProperty('ARCHIVE_SS_ID', arch.getId());
  return arch;
}

/** Moves old rows to the POS_MultiStore_Archive spreadsheet. Orders are only
 *  archived once settled (commission paid or voided; shop_b has no commission),
 *  so courier earnings never lose an unpaid order. Rows are copied to the
 *  archive FIRST and removed from the live sheet after — a failure in between
 *  can leave a duplicate in the archive, never a lost row. */
function archiveOld_(ss) {
  const days = getSettingNumber_(ss, 'archive_after_days', 90);
  const cutoff = ymdOffset_(-days);
  const arch = getArchiveSS_();
  withLock_(() => {
    ordersSheets_(ss).forEach(sh => {
      const isShopA = sh.getName() === ORDERS_PREFIX + 'shop_a';
      archiveRows_(sh, arch, o => {
        const d = formatTimestamp_(o.timestamp).slice(0, 10);
        if (!d || d >= cutoff) return false;
        return !isShopA || isTrue_(o.commission_paid) || String(o.status || '').trim() === ORDER_STATUS_VOID;
      });
    });
    const moves = ss.getSheetByName(SHEET_MOVES);
    if (moves) archiveRows_(moves, arch, o => { const d = formatTimestamp_(o.timestamp).slice(0, 10); return !!d && d < ymdOffset_(-180); });
    const cmds = ss.getSheetByName(SHEET_LINEJS_CMDS);
    if (cmds) archiveRows_(cmds, arch, o => { const d = String(o.created_at || '').slice(0, 10); return !!d && d < ymdOffset_(-30); });
    const daily = ss.getSheetByName(SHEET_DAILY);
    if (daily) archiveRows_(daily, arch, o => { const d = fmtDate_(o.date); return !!d && d < ymdOffset_(-730); });
  });
}

function archiveRows_(sh, archSS, pred) {
  const values = sh.getDataRange().getValues();
  if (values.length < 2) return 0;
  const headers = values[0];
  const keep = [], move = [];
  values.slice(1).forEach(r => {
    if (!r.some(c => c !== '' && c !== null)) return;
    const o = {};
    headers.forEach((h, i) => (o[h] = r[i]));
    (pred(o) ? move : keep).push(r);
  });
  if (!move.length) return 0;

  let target = archSS.getSheetByName(sh.getName());
  if (!target) target = archSS.insertSheet(sh.getName());
  if (target.getLastRow() === 0) target.appendRow(headers);
  const th = headersOf_(target);
  headers.forEach(h => {
    if (th.indexOf(h) === -1) { th.push(h); target.getRange(1, th.length).setValue(h); }
  });
  const rows = move.map(r => th.map(h => { const i = headers.indexOf(h); return i === -1 ? '' : r[i]; }));
  target.getRange(target.getLastRow() + 1, 1, rows.length, th.length).setValues(rows);
  SpreadsheetApp.flush();

  sh.getRange(2, 1, values.length - 1, headers.length).clearContent();
  if (keep.length) sh.getRange(2, 1, keep.length, headers.length).setValues(keep);
  return move.length;
}

/** ================== LINE ORDERS (customers order from the LINE OA) ==================
 *  The customer taps "สั่งน้ำ" in the shop's LINE OA rich menu, which opens
 *  order/ (a LIFF page) inside LINE. Their order waits in LineOrders as
 *  รอส่ง. After delivery the courier / shop tablet confirms it in the POS
 *  ("LINE orders" page): that saves a normal order through submitOrderV2_
 *  (stock, stats, courier earnings exactly as a POS order) and marks the
 *  LINE order ส่งแล้ว. Nothing here changes how POS orders are saved.
 *
 *  Who the customer is comes from LINE: the page sends the LIFF ID token,
 *  verified here with LINE (Stores.line_channel_id), so nobody can order or
 *  read history as someone else. Staging also accepts "DEV:<id>:<name>"
 *  tokens so the page can be tested in an ordinary browser.
 *  Per-store config lives in the Stores sheet: liff_id, line_channel_id,
 *  promptpay_id, shop_phone — a second branch is one more filled-in row. */
const SHEET_LINE_ORDERS = 'LineOrders';
const SHEET_LINE_CUSTOMERS = 'LineCustomers';
const LINE_ORDER_HEADERS = ['line_order_id', 'created_at', 'store_id', 'line_user_id', 'line_name',
  'customer_name', 'customer_phone', 'customer_address', 'customer_note',
  'items_json', 'item_summary', 'total', 'payment_method', 'slip_at', 'status', 'client_uid',
  'order_id', 'courier', 'confirmed_by', 'confirmed_at', 'cancelled_by', 'cancel_reason'];
// slips live in their own tab: ~49,000 characters each would make every read of
// LineOrders (badge counts, the POS list) drag every image along
const SHEET_LINE_SLIPS = 'LineSlips';
const LINE_SLIP_HEADERS = ['line_order_id', 'uploaded_at', 'slip'];
const LINE_CUSTOMER_HEADERS = ['line_user_id', 'store_id', 'line_name', 'name', 'phone', 'address', 'note', 'created_at', 'updated_at'];
const LINE_STORE_COLUMNS = ['liff_id', 'line_channel_id', 'promptpay_id', 'shop_phone'];
const LINE_PENDING = 'รอส่ง';
const LINE_DONE = 'ส่งแล้ว';
const LINE_CANCELLED = 'ยกเลิก';
const LINE_MAX_PENDING = 5;      // open orders one LINE user may have at once
const LINE_SCAN_ROWS = 1500;     // LineOrders rows looked at (newest); older ones are history only
const SLIP_MAX_CHARS = 49000;    // one sheet cell holds ~50,000 characters

function ensureLineSheets_(ss) {
  const o = ensureTextSheet_(ss, SHEET_LINE_ORDERS, LINE_ORDER_HEADERS,
    ['line_order_id', 'created_at', 'store_id', 'line_user_id', 'customer_phone', 'slip_at', 'client_uid', 'order_id', 'confirmed_at']);
  const c = ensureTextSheet_(ss, SHEET_LINE_CUSTOMERS, LINE_CUSTOMER_HEADERS,
    ['line_user_id', 'store_id', 'phone', 'created_at', 'updated_at']);
  const s = ensureTextSheet_(ss, SHEET_LINE_SLIPS, LINE_SLIP_HEADERS, ['line_order_id', 'uploaded_at']);
  return { orders: o, customers: c, slips: s };
}

function lineStore_(ss, storeId) {
  const s = sheetToObjects_(ss.getSheetByName(SHEET_STORES))
    .find(r => String(r.store_id) === String(storeId || '') && isTrue_(r.active));
  if (!s) throw new Error('ไม่พบร้านนี้');
  return s;
}

/** LINE user behind a LIFF ID token: { sub, name }. Throws if it isn't valid. */
function lineUserFromToken_(store, idToken) {
  const token = String(idToken || '').trim();
  if (!token) throw new Error('กรุณาเปิดหน้านี้จากแอป LINE');
  if (!isProd_() && token.indexOf('DEV:') === 0) {
    const parts = token.split(':');
    if (!parts[1]) throw new Error('DEV token ไม่ถูกต้อง');
    return { sub: 'DEV-' + parts[1], name: parts.slice(2).join(':') || 'ทดสอบ' };
  }
  // a LIFF ID is "<channel id>-<suffix>", so line_channel_id may be left blank
  const channel = String(store.line_channel_id || '').trim() || String(store.liff_id || '').trim().split('-')[0];
  if (!channel) throw new Error('ร้านนี้ยังไม่ได้ตั้งค่า LINE (liff_id)');
  const cache = CacheService.getScriptCache();
  const key = 'lt_' + token.slice(-80);
  const hit = cache.get(key);
  if (hit) return JSON.parse(hit);
  const res = UrlFetchApp.fetch('https://api.line.me/oauth2/v2.1/verify', {
    method: 'post', payload: { id_token: token, client_id: channel }, muteHttpExceptions: true,
  });
  const j = safeJson_(res.getContentText()) || {};
  if (res.getResponseCode() !== 200 || !j.sub || String(j.aud) !== channel) {
    throw new Error('ยืนยันตัวตน LINE ไม่ผ่าน — ปิดแล้วเปิดหน้านี้ใหม่');
  }
  const who = { sub: String(j.sub), name: String(j.name || '') };
  const ttl = Math.min(600, Math.max(30, Number(j.exp || 0) - Math.floor(Date.now() / 1000)));
  try { cache.put(key, JSON.stringify(who), ttl); } catch (e) { /* ignore */ }
  return who;
}

/** Menu for the LIFF page: what a customer may see — never cost or stock. */
function lineMenu_(ss, storeId) {
  const cache = CacheService.getScriptCache();
  const key = 'line_menu_' + storeId;
  const hit = cache.get(key);
  if (hit) return JSON.parse(hit);
  const s = lineStore_(ss, storeId);
  const items = sheetToObjects_(ss.getSheetByName(SHEET_INVENTORY))
    .filter(i => isTrue_(i.active) && String(i.store_id) === String(storeId))
    .sort((a, b) => Number(a.sort_order || 0) - Number(b.sort_order || 0))
    .map(i => ({
      item_id: String(i.item_id), item_name: String(i.item_name), price: Number(i.price || 0),
      bundle_group: String(i.bundle_group || ''), bundle_price: i.bundle_price === '' ? '' : Number(i.bundle_price || 0),
      image_url: String(i.image_url || ''), category: String(i.category || ''),
    }));
  const out = {
    ok: true,
    store: {
      store_id: String(s.store_id), name: String(s.name), logo_url: String(s.logo_url || ''), color: String(s.color || ''),
      liff_id: String(s.liff_id || ''), promptpay_id: String(s.promptpay_id || '').replace(/[^0-9]/g, ''),
      shop_phone: String(s.shop_phone || ''),
    },
    items: items,
  };
  try { cache.put(key, JSON.stringify(out), 120); } catch (e) { /* ignore */ }
  return out;
}

function lineOrderView_(r) {
  return {
    line_order_id: String(r.line_order_id), created_at: formatTimestamp_(r.created_at), store_id: String(r.store_id),
    line_name: String(r.line_name || ''), customer_name: String(r.customer_name || ''), customer_phone: String(r.customer_phone || ''),
    customer_address: String(r.customer_address || ''), customer_note: String(r.customer_note || ''),
    items: safeJson_(r.items_json) || [], item_summary: String(r.item_summary || ''), total: Number(r.total || 0),
    payment_method: String(r.payment_method || ''), has_slip: !!String(r.slip_at || ''), slip_at: formatTimestamp_(r.slip_at),
    status: String(r.status || ''), order_id: String(r.order_id || ''), courier: String(r.courier || ''),
    confirmed_at: formatTimestamp_(r.confirmed_at), cancel_reason: String(r.cancel_reason || ''),
  };
}

/** Finds one LineOrders row (newest first): { row (1-based), obj, headers } or null. */
function findLineOrder_(sh, lineOrderId) {
  const last = sh.getLastRow();
  if (last < 2) return null;
  const headers = headersOf_(sh);
  const cnt = Math.min(LINE_SCAN_ROWS, last - 1);
  const first = last - cnt + 1;
  const vals = sh.getRange(first, 1, cnt, headers.length).getValues();
  const idCol = headers.indexOf('line_order_id');
  for (let i = vals.length - 1; i >= 0; i--) {
    if (String(vals[i][idCol]) === String(lineOrderId)) {
      const obj = {};
      headers.forEach((h, c) => (obj[h] = vals[i][c]));
      return { row: first + i, obj: obj, headers: headers };
    }
  }
  return null;
}

function setLineOrderFields_(sh, hit, fields) {
  Object.keys(fields).forEach(k => {
    const c = hit.headers.indexOf(k);
    if (c > -1) sh.getRange(hit.row, c + 1).setValue(fields[k]);
    hit.obj[k] = fields[k];
  });
}

function slipFromBody_(body) {
  if (!body.slip_base64) return '';
  const uri = buildAvatarDataUri_(body.slip_base64, body.slip_mime || 'image/jpeg');
  if (uri.length > SLIP_MAX_CHARS) throw new Error('รูปสลิปใหญ่เกินไป ลองเลือกรูปใหม่');
  return uri;
}

/** Customer: saved contact details + their recent orders for this store. */
function lineMe_(ss, body) {
  const store = lineStore_(ss, body.store_id);
  const who = lineUserFromToken_(store, body.id_token);
  const sh = ensureLineSheets_(ss);
  const prof = readTail_(sh.customers, 3000)
    .find(r => String(r.line_user_id) === who.sub && String(r.store_id) === String(store.store_id));
  const orders = readTail_(sh.orders, LINE_SCAN_ROWS)
    .filter(r => String(r.line_user_id) === who.sub && String(r.store_id) === String(store.store_id))
    .reverse().slice(0, 20).map(lineOrderView_);
  return {
    ok: true,
    line_name: who.name,
    profile: prof ? { name: String(prof.name || ''), phone: String(prof.phone || ''), address: String(prof.address || ''), note: String(prof.note || '') } : null,
    orders: orders,
  };
}

function upsertLineCustomer_(sh, storeId, who, c) {
  const last = sh.getLastRow();
  const headers = headersOf_(sh);
  const now = nowIso_();
  if (last >= 2) {
    const vals = sh.getRange(2, 1, last - 1, headers.length).getValues();
    const uc = headers.indexOf('line_user_id'), sc = headers.indexOf('store_id');
    for (let i = 0; i < vals.length; i++) {
      if (String(vals[i][uc]) === who.sub && String(vals[i][sc]) === String(storeId)) {
        const row = vals[i].slice();
        const set = (k, v) => { const j = headers.indexOf(k); if (j > -1) row[j] = v; };
        set('line_name', who.name); set('name', c.name); set('phone', c.phone);
        set('address', c.address); set('note', c.note); set('updated_at', now);
        sh.getRange(i + 2, 1, 1, headers.length).setValues([row]);
        return;
      }
    }
  }
  appendObjects_(sh, [{ line_user_id: who.sub, store_id: String(storeId), line_name: who.name, name: c.name,
    phone: c.phone, address: c.address, note: c.note, created_at: now, updated_at: now }]);
}

/** Customer places an order. Prices come from the Inventory sheet, never the page. */
function linePlaceOrder_(ss, body) {
  const store = lineStore_(ss, body.store_id);
  const who = lineUserFromToken_(store, body.id_token);
  const c = body.customer || {};
  const cust = {
    name: String(c.name || '').trim().slice(0, 80),
    phone: String(c.phone || '').replace(/[^0-9+]/g, '').slice(0, 20),
    address: String(c.address || '').trim().slice(0, 400),
    note: String(c.note || '').trim().slice(0, 300),
  };
  if (!cust.name) return { ok: false, error: 'กรุณากรอกชื่อ' };
  if (cust.phone.replace(/\D/g, '').length < 9) return { ok: false, error: 'กรุณากรอกเบอร์โทรให้ถูกต้อง' };
  if (!cust.address) return { ok: false, error: 'กรุณากรอกที่อยู่จัดส่ง' };
  const pay = paymentLabel_(body.payment_method);
  if (!pay) return { ok: false, error: 'เลือกวิธีชำระเงิน' };
  const want = (Array.isArray(body.items) ? body.items : [])
    .map(it => ({ item_id: String(it.item_id || ''), qty: Math.floor(Number(it.qty)) }))
    .filter(it => it.item_id && it.qty > 0);
  if (!want.length) return { ok: false, error: 'ยังไม่ได้เลือกสินค้า' };
  if (want.length > 30 || want.some(it => it.qty > 99)) return { ok: false, error: 'จำนวนสินค้ามากเกินไป' };
  const slip = pay === PAYMENT_LABELS.transfer ? slipFromBody_(body) : '';
  const uid = String(body.client_uid || '').slice(0, 80);

  return withLock_(() => {
    const sh = ensureLineSheets_(ss);
    const recent = readTail_(sh.orders, LINE_SCAN_ROWS);
    if (uid) {
      const dup = recent.find(r => String(r.client_uid) === uid && String(r.line_user_id) === who.sub);
      if (dup) return { ok: true, duplicate: true, order: lineOrderView_(dup) };
    }
    const open = recent.filter(r => String(r.line_user_id) === who.sub && String(r.status) === LINE_PENDING).length;
    if (open >= LINE_MAX_PENDING) return { ok: false, error: 'มีออเดอร์ที่รอส่งอยู่หลายรายการแล้ว กรุณาติดต่อร้าน' };

    const inv = readInventory_(ss);
    const items = [];
    for (let i = 0; i < want.length; i++) {
      const row = inv.byId[want[i].item_id];
      if (!row || !isTrue_(row.active) || String(row.store_id) !== String(store.store_id)) {
        return { ok: false, error: 'มีสินค้าที่ร้านไม่มีขายแล้ว กรุณาเปิดหน้าใหม่' };
      }
      items.push({ item_id: want[i].item_id, item_name: String(row.item_name), price: Number(row.price || 0), qty: want[i].qty });
    }
    const lineTotals = calcLineTotals_(items, inv.byId);
    items.forEach((it, i) => (it.line_total = lineTotals[i]));
    const total = round2_(lineTotals.reduce((s, v) => s + v, 0));
    const now = new Date();
    const ts = nowIso_();
    const rec = {
      line_order_id: 'LN-' + now.getTime() + '-' + Math.floor(Math.random() * 900 + 100),
      created_at: ts, store_id: String(store.store_id), line_user_id: who.sub, line_name: who.name,
      customer_name: cust.name, customer_phone: cust.phone, customer_address: cust.address, customer_note: cust.note,
      items_json: JSON.stringify(items),
      item_summary: items.map(it => `${it.item_name} x${it.qty} (${it.line_total}.-)`).join(', '),
      total: total, payment_method: pay, slip_at: slip ? ts : '', status: LINE_PENDING, client_uid: uid,
    };
    appendObjects_(sh.orders, [rec]);
    if (slip) appendObjects_(sh.slips, [{ line_order_id: rec.line_order_id, uploaded_at: ts, slip: slip }]);
    try { upsertLineCustomer_(sh.customers, store.store_id, who, cust); } catch (err) { logError_('linePlaceOrder/customer', err); }
    return { ok: true, order: lineOrderView_(rec) };
  });
}

/** Customer's own order: attach the transfer slip, or cancel while still รอส่ง. */
function lineCustomerOrder_(ss, body, fn) {
  const store = lineStore_(ss, body.store_id);
  const who = lineUserFromToken_(store, body.id_token);
  return withLock_(() => {
    const sheets = ensureLineSheets_(ss);
    const hit = findLineOrder_(sheets.orders, body.line_order_id);
    if (!hit || String(hit.obj.line_user_id) !== who.sub) return { ok: false, error: 'ไม่พบออเดอร์นี้' };
    return fn(sheets.orders, hit, sheets);
  });
}

function lineAttachSlip_(ss, body) {
  const slip = slipFromBody_(body);
  if (!slip) return { ok: false, error: 'ยังไม่ได้เลือกรูปสลิป' };
  return lineCustomerOrder_(ss, body, (sh, hit, sheets) => {
    if (String(hit.obj.status) === LINE_CANCELLED) return { ok: false, error: 'ออเดอร์นี้ถูกยกเลิกแล้ว' };
    const ts = nowIso_();
    appendObjects_(sheets.slips, [{ line_order_id: String(hit.obj.line_order_id), uploaded_at: ts, slip: slip }]);
    setLineOrderFields_(sh, hit, { slip_at: ts, payment_method: PAYMENT_LABELS.transfer });
    return { ok: true, order: lineOrderView_(hit.obj) };
  });
}

function lineCancelOrder_(ss, body) {
  return lineCustomerOrder_(ss, body, (sh, hit) => {
    if (String(hit.obj.status) === LINE_CANCELLED) return { ok: true, duplicate: true, order: lineOrderView_(hit.obj) };
    if (String(hit.obj.status) !== LINE_PENDING) return { ok: false, error: 'ออเดอร์นี้ส่งแล้ว ยกเลิกไม่ได้ — ติดต่อร้าน' };
    setLineOrderFields_(sh, hit, { status: LINE_CANCELLED, cancelled_by: 'ลูกค้า', cancel_reason: 'ลูกค้ายกเลิกเอง', confirmed_at: nowIso_() });
    return { ok: true, order: lineOrderView_(hit.obj) };
  });
}

/** POS: waiting LINE orders of one store (+ today's finished ones), no slip images. */
function lineOrdersForPos_(ss, storeId) {
  const sh = ss.getSheetByName(SHEET_LINE_ORDERS);
  if (!sh) return { pending: [], recent: [] };
  const today = bkk_().ymd;
  const rows = readTail_(sh, LINE_SCAN_ROWS).filter(r => String(r.store_id) === String(storeId));
  return {
    pending: rows.filter(r => String(r.status) === LINE_PENDING).map(lineOrderView_),
    recent: rows.filter(r => String(r.status) !== LINE_PENDING && formatTimestamp_(r.confirmed_at || r.created_at).slice(0, 10) === today)
      .reverse().slice(0, 30).map(lineOrderView_),
  };
}

function getLineOrders_(ss, p) {
  if (!findUser_(ss, p.client_id)) return { ok: false, error: 'ไม่พบผู้ใช้' };
  if (!p.store_id) return { ok: false, error: 'missing store_id' };
  return Object.assign({ ok: true }, lineOrdersForPos_(ss, p.store_id));
}

/** The newest slip of one LINE order. Reads the id column first and then only
 *  the matching row, so the other images are never loaded. */
function getLineSlip_(ss, p) {
  if (!findUser_(ss, p.client_id)) return { ok: false, error: 'ไม่พบผู้ใช้' };
  return readLineSlip_(ss, p.line_order_id);
}

/** Customer: the slip of one of their own orders (newest one if re-attached). */
function lineGetSlip_(ss, body) {
  const store = lineStore_(ss, body.store_id);
  const who = lineUserFromToken_(store, body.id_token);
  const sh = ss.getSheetByName(SHEET_LINE_ORDERS);
  const hit = sh && findLineOrder_(sh, body.line_order_id);
  if (!hit || String(hit.obj.line_user_id) !== who.sub) return { ok: false, error: 'ไม่พบออเดอร์นี้' };
  return readLineSlip_(ss, body.line_order_id);
}

function readLineSlip_(ss, lineOrderId) {
  const p = { line_order_id: lineOrderId };
  const sh = ss.getSheetByName(SHEET_LINE_SLIPS);
  const last = sh ? sh.getLastRow() : 0;
  if (last >= 2) {
    const headers = headersOf_(sh);
    const ids = sh.getRange(2, headers.indexOf('line_order_id') + 1, last - 1, 1).getValues();
    for (let i = ids.length - 1; i >= 0; i--) {
      if (String(ids[i][0]) === String(p.line_order_id)) {
        const slip = sh.getRange(i + 2, headers.indexOf('slip') + 1).getValues()[0][0];
        if (String(slip || '')) return { ok: true, slip: String(slip) };
      }
    }
  }
  return { ok: false, error: 'ออเดอร์นี้ยังไม่มีสลิป' };
}

/** POS, after delivery: saves the LINE order as a normal order (same rules as
 *  submitOrder: a Store device must pick the courier, staff are the courier
 *  themselves, the owner may pick). client_uid "LINE-<id>" makes a retry, or
 *  two phones confirming at once, land on one order. */
function confirmLineOrder_(ss, body) {
  const user = findUser_(ss, body.client_id);
  if (!user) return { ok: false, error: 'ไม่พบผู้ใช้ — กรอกชื่อในแอปก่อน' };
  const sh = ss.getSheetByName(SHEET_LINE_ORDERS);
  const hit = sh && findLineOrder_(sh, body.line_order_id);
  if (!hit) return { ok: false, error: 'ไม่พบออเดอร์ LINE นี้' };
  const o = hit.obj;
  if (String(o.status) === LINE_DONE) return { ok: true, duplicate: true, order_id: String(o.order_id), courier: String(o.courier), total: Number(o.total) };
  if (String(o.status) === LINE_CANCELLED) return { ok: false, error: 'ออเดอร์นี้ถูกยกเลิกแล้ว' };

  const items = (safeJson_(o.items_json) || []).map(it => ({ item_id: it.item_id, item_name: it.item_name, price: it.price, qty: it.qty }));
  const res = submitOrderV2_(ss, {
    client_id: body.client_id, store_id: String(o.store_id), user_name: user.name, items: items,
    courier_client_id: body.courier_client_id || '',
    customer_name: String(o.customer_name || ''), customer_phone: String(o.customer_phone || ''),
    customer_address: String(o.customer_address || ''),
    customer_note: ['LINE', String(o.customer_note || '')].filter(Boolean).join(' · '),
    save_customer: false, payment_method: String(o.payment_method || ''),
    client_uid: 'LINE-' + String(o.line_order_id),
  });
  if (!res.ok) return res;
  return withLock_(() => {
    const again = findLineOrder_(sh, body.line_order_id);
    if (again && String(again.obj.status) === LINE_PENDING) {
      setLineOrderFields_(sh, again, { status: LINE_DONE, order_id: res.order_id, courier: res.courier || '', confirmed_by: user.name, confirmed_at: nowIso_() });
    }
    return Object.assign({}, res, { line_order_id: String(o.line_order_id) });
  });
}

/** POS: the shop cancels a LINE order (customer changed their mind, can't deliver...). */
function cancelLineOrder_(ss, body) {
  const user = findUser_(ss, body.client_id);
  if (!user) return { ok: false, error: 'ไม่พบผู้ใช้' };
  return withLock_(() => {
    const sh = ss.getSheetByName(SHEET_LINE_ORDERS);
    const hit = sh && findLineOrder_(sh, body.line_order_id);
    if (!hit) return { ok: false, error: 'ไม่พบออเดอร์ LINE นี้' };
    if (String(hit.obj.status) === LINE_CANCELLED) return { ok: true, duplicate: true };
    if (String(hit.obj.status) !== LINE_PENDING) return { ok: false, error: 'ออเดอร์นี้บันทึกส่งแล้ว — ยกเลิกจากประวัติออเดอร์แทน' };
    setLineOrderFields_(sh, hit, { status: LINE_CANCELLED, cancelled_by: user.name,
      cancel_reason: String(body.reason || '').trim().slice(0, 200) || 'ร้านยกเลิก', confirmed_at: nowIso_() });
    return { ok: true };
  });
}

/** How many LINE orders are waiting, per store, for the bootstrap / badge. */
function linePendingCounts_(ss) {
  const sh = ss.getSheetByName(SHEET_LINE_ORDERS);
  if (!sh) return {};
  const out = {};
  readTail_(sh, LINE_SCAN_ROWS).forEach(r => {
    if (String(r.status) === LINE_PENDING) out[String(r.store_id)] = (out[String(r.store_id)] || 0) + 1;
  });
  return out;
}

/** ================== GET ================== */
function doGet(e) {
  const p = (e && e.parameter) || {};
  const action = p.action;
  try {
    const ss = getSS_();

    if (action === 'ping') return jsonOut_({ ok: true, version: 'v2', env: envName_(), server_now: nowIso_() });
    if (MEMBER_GET.indexOf(action) > -1) requireMember_(ss, p.client_id);

    if (action === 'getBootstrap') {
      const boot = buildBootstrap_(ss, p.client_id);
      return jsonOut_(Object.assign({ ok: true, env: envName_(), server_now: nowIso_() }, boot));
    }

    if (action === 'getDashboard') {
      requireOwner_(ss, p.client_id, p.pin_token);
      return jsonOut_({ ok: true, dashboard: getDashboard_(ss, p.fresh === '1') });
    }

    if (action === 'getStores') {
      return jsonOut_({ ok: true, stores: sheetToObjects_(ss.getSheetByName(SHEET_STORES)).filter(s => isTrue_(s.active)) });
    }
    if (action === 'getInventory') {
      const storeId = p.store_id;
      const items = sheetToObjects_(ss.getSheetByName(SHEET_INVENTORY))
        .filter(i => isTrue_(i.active) && (!storeId || String(i.store_id) === storeId))
        .sort((a, b) => Number(a.sort_order || 0) - Number(b.sort_order || 0));
      return jsonOut_({ ok: true, items: items });
    }
    if (action === 'getCouriers') {
      return jsonOut_({ ok: true, couriers: sheetToObjects_(ss.getSheetByName(SHEET_COURIERS)).filter(c => isTrue_(c.active)) });
    }
    if (action === 'getUser') return jsonOut_({ ok: true, user: findUser_(ss, p.client_id) });
    if (action === 'getCourierEarnings') return jsonOut_({ ok: true, earnings: earningsFor_(ss, p.client_id, p.pin_token) });
    if (action === 'getCourierEarningDetail') return jsonOut_(getCourierEarningDetail_(ss, p));
    if (action === 'getCustomers') return jsonOut_({ ok: true, customers: sheetToObjects_(ss.getSheetByName(SHEET_CUSTOMERS)) });
    if (action === 'getOrders') {
      if (!p.store_id) return jsonOut_({ ok: false, error: 'missing store_id' });
      return jsonOut_({ ok: true, orders: getOrders_(ss, p.store_id, p.limit) });
    }
    if (action === 'getDamageReports') {
      if (!p.store_id) return jsonOut_({ ok: false, error: 'missing store_id' });
      return jsonOut_(getDamageReports_(ss, p));
    }
    if (action === 'getDamagePhoto') return jsonOut_(getDamagePhoto_(ss, p));
    if (action === 'lineMenu') return jsonOut_(lineMenu_(ss, p.store_id));
    if (action === 'getLineOrders') return jsonOut_(getLineOrders_(ss, p));
    if (action === 'getLineSlip') return jsonOut_(getLineSlip_(ss, p));

    return jsonOut_({ ok: false, error: 'unknown action' });
  } catch (err) {
    if (err && err.notMember) return notMemberOut_(err);
    if (err && err.notOwner) return jsonOut_({ ok: false, not_owner: true, need_pin: !!err.needPin, error: err.message });
    logError_('doGet/' + action, err);
    return jsonOut_({ ok: false, error: String((err && err.message) || err) });
  }
}

/** ================== POST ================== */
const OWNER_ACTIONS = {
  receiveStock: receiveStock_,
  setStock: setStock_,
  saveItemSettings: saveItemSettings_,
  recordDamage: recordDamage_,
  voidDamage: voidDamage_,
  approveDamage: (ss, body, user) => decideDamage_(ss, body, user, true),
  rejectDamage: (ss, body, user) => decideDamage_(ss, body, user, false),
  saveStoreHours: saveStoreHours_,
  addHoliday: (ss, body) => saveHoliday_(ss, body, false),
  removeHoliday: (ss, body) => saveHoliday_(ss, body, true),
  lineJsCommand: lineJsCommand_,
  setDeviceStatus: setDeviceStatus_,
};

/** Shop-side actions: the device must be registered AND approved.
 *  Not listed (open on purpose): ping, getBootstrap (answers "pending" itself),
 *  registerUser, lineJsSync (own secret), the LINE customer actions (LINE ID
 *  token) and lineMenu (the public menu, no costs). */
const MEMBER_GET = ['getStores', 'getInventory', 'getCouriers', 'getUser', 'getCourierEarnings',
  'getCourierEarningDetail', 'getCustomers', 'getOrders', 'getDamageReports', 'getDamagePhoto',
  'getLineOrders', 'getLineSlip', 'getDashboard'];
const MEMBER_POST = ['submitOrder', 'voidOrder', 'editOrder', 'resetCourierEarnings', 'reportDamage',
  'verifyOwnerPin', 'confirmLineOrder', 'cancelLineOrder'];

function notMemberOut_(err) {
  return jsonOut_({ ok: false, not_approved: true, device_state: err.deviceState, error: err.message });
}

function doPost(e) {
  let action = '';
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    action = body.action;
    const ss = getSS_();
    if (MEMBER_POST.indexOf(action) > -1 || OWNER_ACTIONS[action]) requireMember_(ss, body.client_id);

    if (action === 'submitOrder') return jsonOut_(submitOrderV2_(ss, body));
    if (action === 'voidOrder') return jsonOut_(voidOrderV2_(ss, body));
    if (action === 'editOrder') return jsonOut_(editOrderV2_(ss, body));
    if (action === 'registerUser') return jsonOut_(registerUser_(ss, body));
    if (action === 'resetCourierEarnings') return jsonOut_(resetCourierEarnings_(ss, body));
    if (action === 'lineJsSync') return jsonOut_(lineJsSync_(ss, body));
    if (action === 'reportDamage') return jsonOut_(reportDamage_(ss, body));
    if (action === 'verifyOwnerPin') return jsonOut_(verifyOwnerPin_(ss, body));
    // customers, from the LINE order page (identity = the LINE ID token)
    if (action === 'lineMe') return jsonOut_(lineMe_(ss, body));
    if (action === 'linePlaceOrder') return jsonOut_(linePlaceOrder_(ss, body));
    if (action === 'lineAttachSlip') return jsonOut_(lineAttachSlip_(ss, body));
    if (action === 'lineCancelOrder') return jsonOut_(lineCancelOrder_(ss, body));
    if (action === 'lineGetSlip') return jsonOut_(lineGetSlip_(ss, body));
    // shop side (POS "LINE orders" page)
    if (action === 'confirmLineOrder') return jsonOut_(confirmLineOrder_(ss, body));
    if (action === 'cancelLineOrder') return jsonOut_(cancelLineOrder_(ss, body));

    if (OWNER_ACTIONS[action]) {
      const user = requireOwner_(ss, body.client_id, body.pin_token);
      const res = idempotent_(body.client_uid, () => OWNER_ACTIONS[action](ss, body, user));
      // hand the refreshed dashboard back in the same response: saves the
      // owner's phone a second request in the shared queue
      if (res && res.ok) {
        try { res.dashboard = getDashboard_(ss, true); } catch (err) { logError_('post/dashboard', err); }
      }
      return jsonOut_(res);
    }

    return jsonOut_({ ok: false, error: 'unknown action' });
  } catch (err) {
    if (err && err.notMember) return notMemberOut_(err);
    if (err && err.notOwner) return jsonOut_({ ok: false, not_owner: true, need_pin: !!err.needPin, error: err.message });
    logError_('doPost/' + action, err);
    return jsonOut_({ ok: false, error: String((err && err.message) || err) });
  }
}
