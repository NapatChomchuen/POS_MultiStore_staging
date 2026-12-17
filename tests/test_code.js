// End-to-end test of Code.gs against an in-memory fake Google Sheet.
// Run before EVERY deploy (see RELEASE.md):   node tests/test_code.js
const path = require('path');
const assert = require('assert');
const { createEnv } = require('./gasmock');

const CODE = process.argv[2] || path.join(__dirname, '..', 'Code.gs');
const env = createEnv(CODE); // staging mode: own script id, SS_ID = 'MAIN'
const { api, main, get, post, props } = env;
let passed = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); passed++; console.log('  ✓', msg); };

function sheetObjs(name) {
  const sh = main.getSheetByName(name);
  const [h, ...rows] = sh.data;
  return rows.filter(r => r.some(v => v !== '')).map(r => Object.fromEntries(h.map((k, i) => [k, r[i] === undefined ? '' : r[i]])));
}
const isTrue = v => v === true || String(v).toUpperCase() === 'TRUE';
const round2 = n => Math.round(n * 100) / 100;
function stock(id) { return sheetObjs('Inventory').find(r => r.item_id === id).stock_qty; }
function setCell(sheet, matchCol, matchVal, col, val) {
  const sh = main.getSheetByName(sheet);
  const h = sh.data[0];
  const r = sh.data.findIndex((row, i) => i > 0 && row[h.indexOf(matchCol)] === matchVal);
  sh.data[r][h.indexOf(col)] = val;
}

console.log('1. v1-shaped sheet');
api.setup();
const V1_HEADERS = ['order_id', 'timestamp', 'store_id', 'client_id', 'user_name', 'customer_name', 'customer_phone', 'customer_address', 'customer_note', 'items_json', 'item_summary', 'total', 'courier', 'status', 'commission_paid', 'client_uid'];
for (const sid of ['shop_a', 'shop_b']) main.getSheetByName('Orders_' + sid).data = [V1_HEADERS.slice()];
const today = api.bkk_().ymd;
const yday = api.ymdOffset_(-1);
const oldA = main.getSheetByName('Orders_shop_a');
oldA.appendRow(['ORD-1', yday + ' 10:15:00', 'shop_a', 'CID-x', 'Nice', 'ป้า', '', '', '', JSON.stringify([{ item_id: 'a1', item_name: 'Ammarit 600ml x3', qty: 1, price: 100, line_total: 100 }]), 'Ammarit 600ml x3 x1 (100.-)', 100, 'ไนซ์', 'บันทึกแล้ว', '', 'U-1']);
oldA.appendRow(['ORD-2', yday + ' 11:00:00', 'shop_a', 'CID-x', 'Nice', '', '', '', '', JSON.stringify([{ item_id: 'a5', item_name: 'Crystal 600ml', qty: 2, price: 55, line_total: 110 }]), 'x', 110, 'เอฟ', 'ยกเลิก', true, 'U-2']);
ok(!main.getSheetByName('Inventory').data[0].includes('stock_qty'), 'v1 Inventory has no stock columns');

console.log('2. setupV2');
api.setupV2();
const invH = main.getSheetByName('Inventory').data[0];
ok(['stock_item_id', 'stock_per_unit', 'stock_qty', 'low_stock_alert'].every(h => invH.includes(h)), 'Inventory got the 4 stock columns');
const inv = sheetObjs('Inventory');
ok(inv.find(r => r.item_id === 'a1').stock_item_id === 'a3' && inv.find(r => r.item_id === 'a1').stock_per_unit === 3, 'Ammarit 600ml x3 linked to Ammarit 600ml ×3');
ok(inv.find(r => r.item_id === 'a2').stock_item_id === 'a4', 'Ammarit 1500ml x3 linked to Ammarit 1500ml');
ok(['after_hours', 'outsourced', 'stock_json'].every(h => main.getSheetByName('Orders_shop_a').data[0].includes(h)), 'existing Orders tab got the 3 new columns');
ok(sheetObjs('StoreHours').length === 14, 'StoreHours seeded 7 days × 2 stores');
ok(props.LINEJS_SECRET && props.LINEJS_SECRET.length >= 20, 'LineJs secret generated');
ok(env.triggers.length === 2, 'nightly + hourly triggers installed');
api.setupV2();
ok(env.triggers.length === 2 && sheetObjs('StoreHours').length === 14, 'setupV2 is safe to re-run');
const dsY = sheetObjs('DailyStats').find(r => r.date === yday && r.store_id === 'shop_a' && r.dim === 'total');
ok(dsY && dsY.orders === 1 && dsY.revenue === 100 && dsY.voided === 1, 'DailyStats backfilled from history (1 order, 1 voided)');

console.log('3. users / owner gate');
const reg = post({ action: 'registerUser', client_id: 'CID-owner', name: 'เจ้าของ', permission: 'Owner' });
ok(reg.ok && reg.user.permission === 'Staff', 'a phone cannot register itself as Owner');
ok(reg.device_state === 'pending' && reg.device_code === 'WNER', 'a new phone starts as pending, with a short device code');
post({ action: 'registerUser', client_id: 'CID-rider', name: 'ไนซ์' });

console.log('3b. device approval');
ok(main.getSheetByName('Users').data[0].includes('status'), 'Users has a status column');
const bootPending = get({ action: 'getBootstrap', client_id: 'CID-rider' });
ok(bootPending.ok && bootPending.device_state === 'pending' && bootPending.stores.length === 0
  && Object.keys(bootPending.inventory).length === 0 && bootPending.customers.length === 0, 'pending phone: bootstrap has no stores / stock / customers');
const bootStranger = get({ action: 'getBootstrap', client_id: 'CID-nobody' });
ok(bootStranger.device_state === 'unregistered' && bootStranger.stores.length === 0 && !bootStranger.user, 'unknown phone: nothing either');
ok(get({ action: 'getBootstrap' }).stores.length === 0, 'no client_id at all: nothing');
for (const a of ['getCustomers', 'getOrders', 'getInventory', 'getCouriers', 'getStores', 'getDamageReports', 'getLineOrders']) {
  const res = get({ action: a, store_id: 'shop_a' });
  ok(!res.ok && res.not_approved && !res.customers && !res.orders && !res.items, `${a} without a client_id is refused`);
}
let pend = get({ action: 'getOrders', store_id: 'shop_a', client_id: 'CID-rider' });
ok(!pend.ok && pend.not_approved && pend.device_state === 'pending', 'pending phone cannot read orders');
pend = post({ action: 'submitOrder', store_id: 'shop_a', client_id: 'CID-rider', items: [{ item_id: 'a3', qty: 1 }], client_uid: 'P-1' });
ok(!pend.ok && pend.not_approved, 'pending phone cannot save an order');
ok(!post({ action: 'verifyOwnerPin', client_id: 'CID-rider', pin: '1' }).ok, 'pending phone cannot try the PIN');
ok(post({ action: 'registerUser', client_id: 'CID-rider', name: 'ไนซ์' }).device_state === 'pending', 're-registering does not approve itself');
ok(get({ action: 'lineMenu', store_id: 'shop_a' }).ok, 'the public LINE menu stays open');
ok(get({ action: 'ping' }).ok, 'ping stays open');

let d = get({ action: 'getDashboard', client_id: 'CID-owner' });
ok(!d.ok && d.not_approved, 'dashboard refused to a pending phone');
setCell('Users', 'client_id', 'CID-owner', 'permission', 'Owner');
ok(get({ action: 'getBootstrap', client_id: 'CID-owner' }).device_state === 'approved', 'Owner permission counts as approved even with status pending');
const devs = get({ action: 'getDashboard', client_id: 'CID-owner' }).dashboard.devices;
ok(devs[0].client_id === 'CID-rider' && devs[0].state === 'pending' && !('avatar_url' in devs[0]), 'dashboard lists devices, pending first, no avatar photos');
const setDev = (target, status, by) => post({ action: 'setDeviceStatus', client_id: by || 'CID-owner', client_uid: 'D-' + Math.random(), target_client_id: target, status });
ok(!setDev('CID-owner', 'revoked').ok, 'owner cannot change their own device');
ok(!setDev('CID-nope', 'approved').ok, 'unknown device refused');
ok(!setDev('CID-rider', 'owner').ok, 'only approved / revoked accepted');
const ap = setDev('CID-rider', 'approved');
ok(ap.ok && ap.dashboard.devices.find(x => x.client_id === 'CID-rider').state === 'approved', 'owner approves the rider (fresh list returned)');
ok(get({ action: 'getBootstrap', client_id: 'CID-rider' }).stores.length === 2, 'approved phone gets the stores');
ok(!setDev('CID-owner', 'approved', 'CID-rider').ok, 'staff cannot approve devices');
setDev('CID-rider', 'revoked');
const rv = get({ action: 'getOrders', store_id: 'shop_a', client_id: 'CID-rider' });
ok(!rv.ok && rv.device_state === 'revoked', 'revoked phone is locked out at once');
ok(get({ action: 'getBootstrap', client_id: 'CID-rider' }).device_state === 'revoked', 'bootstrap tells it it was revoked');
setDev('CID-rider', 'approved');
d = get({ action: 'getDashboard', client_id: 'CID-owner' });
d = get({ action: 'getDashboard', client_id: 'CID-owner' });
ok(d.ok && d.dashboard.stores.length === 2, 'Owner gets the dashboard');
setCell('Users', 'client_id', 'CID-rider', 'permission', 'Admin');

ok(!setDev('CID-rider', 'revoked').ok, 'an owner/admin device cannot be revoked from the dashboard');
ok(get({ action: 'getDashboard', client_id: 'CID-rider' }).ok, '"Admin" (v1 owner label) also counts as owner');
setCell('Users', 'client_id', 'CID-rider', 'permission', 'Staff');
ok(!post({ action: 'receiveStock', client_id: 'CID-rider', item_id: 'a3', qty: 5 }).ok, 'Staff cannot change stock');

console.log('4. stock + orders');
const own = (action, body) => post(Object.assign({ action, client_id: 'CID-owner', client_uid: 'X-' + Math.random() }, body));
for (const sid of ['shop_a', 'shop_b']) {
  own('saveStoreHours', { store_id: sid, rows: [0, 1, 2, 3, 4, 5, 6].map(day => ({ day, open_time: '00:00', close_time: '00:00', closed: false })) });
}
ok(own('setStock', { item_id: 'a3', qty: 10 }).ok && stock('a3') === 10, 'count a3 = 10 packs');
let r = own('receiveStock', { item_id: 'a4', qty: 2 });
ok(r.ok && stock('a4') === 2 && r.dashboard, 'receive into an untracked item starts tracking (a4 = 2) and returns dashboard');
own('receiveStock', { item_id: 'a4', qty: 1, client_uid: 'X-dup' });
const again = own('receiveStock', { item_id: 'a4', qty: 1, client_uid: 'X-dup' });
ok(again.duplicate && stock('a4') === 3, 'owner action retried with same uid is applied once (a4 = 3)');

const order = (items, uid) => post({ action: 'submitOrder', store_id: 'shop_a', client_id: 'CID-rider', user_name: 'ไนซ์', courier: 'ไนซ์', customer_name: 'ลูกค้า', items, client_uid: uid });
const I = (id, qty) => { const it = inv.find(x => x.item_id === id); return { item_id: id, item_name: it.item_name, qty, price: it.price }; };

const o1 = order([I('a1', 2)], 'U-o1');
ok(o1.ok && !o1.after_hours && o1.outsourced_items.length === 0 && stock('a3') === 4, 'sell 2 × "x3" packs -> 6 packs off a3 (10 -> 4)');
ok(o1.stock_after.a3 === 4, 'response carries the new stock for the phone');
ok(order([I('a1', 2)], 'U-o1').duplicate && stock('a3') === 4, 'retried save is not double-counted');
const o2 = order([I('a1', 2), I('a3', 1)], 'U-o2');
ok(o2.ok && o2.outsourced_items.length === 1 && o2.outsourced_items[0].includes('x3'), 'short line (needs 6, has 4) labelled "ซื้อจากร้านอื่น"');
ok(stock('a3') === 3, 'short line deducts nothing, the other line still deducts (4 -> 3); never negative');
const row2 = sheetObjs('Orders_shop_a').find(x => x.order_id === o2.order_id);
ok(row2.outsourced.includes('Ammarit 600ml x3') && JSON.parse(row2.stock_json)[0].qty === 1, 'order row stores outsourced text + exact deduction');
const o3 = order([I('a5', 1)], 'U-o3');
ok(o3.ok && o3.outsourced_items.length === 0, 'untracked item sells with no stock change and no label');

console.log('5. store hours');
const t = api.bkk_();
own('saveStoreHours', { store_id: 'shop_a', rows: [0, 1, 2, 3, 4, 5, 6].map(day => ({ day, open_time: '08:00', close_time: '20:00', closed: day === t.dow })) });
const o4 = order([I('a5', 1)], 'U-o4');
ok(o4.ok && o4.after_hours === true, 'order saved on a closed day gets after_hours');
const hist = get({ action: 'getOrders', store_id: 'shop_a', limit: 10, client_id: 'CID-rider' });
ok(hist.orders[0].after_hours === true && hist.orders.find(x => x.order_id === o2.order_id).outsourced, 'rider history returns both labels');
own('addHoliday', { date: today, store_id: '*', note: 'ทดสอบ' });
ok(api.storeOpenState_(api.readHours_(main), 'shop_b', new Date()).reason === 'holiday', 'holiday closes every store');
own('removeHoliday', { date: today, store_id: '*' });
ok(api.readHours_(main).holidays.length === 0, 'holiday removed');
const cfgN = { holidays: [], hours: [{ store_id: 's', day: 0, open_time: '18:00', close_time: '02:00', closed: false }, { store_id: 's', day: 1, open_time: '', close_time: '', closed: true }] };
ok(api.storeOpenState_(cfgN, 's', new Date('2026-11-16T01:00:00+07:00')).open === true, 'overnight hours: Monday 01:00 still open from Sunday 18:00-02:00');
ok(api.storeOpenState_(cfgN, 's', new Date('2026-11-16T03:00:00+07:00')).open === false, 'overnight hours: Monday 03:00 closed');

console.log('6. void');
const beforeVoid = stock('a3');
ok(post({ action: 'voidOrder', store_id: 'shop_a', order_id: o1.order_id, client_id: 'CID-rider' }).ok && stock('a3') === beforeVoid + 6, 'void puts the 6 packs back');
ok(post({ action: 'voidOrder', store_id: 'shop_a', order_id: o1.order_id, client_id: 'CID-rider' }).already && stock('a3') === beforeVoid + 6, 'voiding twice does nothing more');

console.log('7. damaged goods');
const a4before = stock('a4');
r = own('recordDamage', { item_id: 'a2', qty: 1, reason: 'แตก / รั่ว' });
ok(r.ok && stock('a4') === Math.max(0, a4before - 3), 'damaged "1500ml x3" takes 3 packs off a4 (capped at 0)');
ok(sheetObjs('Damaged')[0].cost_loss === 75, 'cost loss from cost_price (75)');
ok(own('voidDamage', { damage_id: r.damage_id }).ok && stock('a4') === a4before, 'cancelling the damage record restores stock');

console.log('8. stats: incremental == nightly rebuild');
d = get({ action: 'getDashboard', client_id: 'CID-owner', fresh: '1' }).dashboard;
const rowsToday = d.daily.rows.filter(x => x[0] === today && x[1] === 'shop_a' && x[2] === 'total');
const liveOrders = sheetObjs('Orders_shop_a').filter(x => String(x.timestamp).startsWith(today) && x.status !== 'ยกเลิก');
const liveRevenue = liveOrders.reduce((s, x) => s + Number(x.total), 0);
ok(rowsToday.length === 1 && rowsToday[0][5] === liveOrders.length && Math.abs(rowsToday[0][7] - liveRevenue) < 0.01, `today: ${liveOrders.length} orders / ${liveRevenue} baht match the sheet`);
ok(rowsToday[0][10] === 1 && rowsToday[0][11] === 1 && rowsToday[0][12] === 1, 'today: 1 after-hours, 1 outsourced, 1 voided');
const key = x => [x.store_id, x.dim, x.key, x.orders, x.qty, x.revenue, x.cost, x.revenue_costed, x.after_hours, x.outsourced, x.voided];
const nonZero = x => !(x.orders === 0 && x.qty === 0 && x.revenue === 0 && x.voided === 0);
const snap = JSON.stringify(sheetObjs('DailyStats').filter(x => x.date === today && nonZero(x)).map(key).sort());
api.nightlyMaintenance();
const rebuilt = JSON.stringify(sheetObjs('DailyStats').filter(x => x.date === today && nonZero(x)).map(key).sort());
ok(rebuilt === snap, 'nightly rebuild from orders reproduces the incremental stats exactly');
const dsToday = sheetObjs('DailyStats').filter(x => x.date === today && x.store_id === 'shop_a');
const payRev = round2(dsToday.filter(x => x.dim === 'pay').reduce((t, x) => t + x.revenue, 0));
ok(dsToday.some(x => x.dim === 'pay') && payRev === round2(dsToday.find(x => x.dim === 'total').revenue), 'payment-method stats add up to the day total');
ok(env.copies.length === 0, 'staging nightly makes NO Drive backup');
const outRow = sheetObjs('DailyStats').find(x => x.date === today && x.dim === 'item' && x.key === 'a1');
const a1Cost = Number(sheetObjs('Inventory').find(r => r.item_id === 'a1').cost_price);
ok(outRow.outsourced > 0 && round2(outRow.cost) === round2(a1Cost * outRow.qty) && outRow.revenue_costed === outRow.revenue, 'outsourced line is costed at our own cost price (only labelled)');

console.log('9. courier earnings');
const outLine = get({ action: 'getCourierEarningDetail', client_id: 'CID-owner', courier: 'ไนซ์' }).orders.map(o => o.lines.find(l => l.outsourced)).find(Boolean);
ok(outLine && !outLine.skipped && outLine.cost !== null && outLine.commission > 0, 'a line bought from another shop earns commission like any other (labelled outsourced)');
ok(Array.isArray(get({ action: 'getCourierEarnings', client_id: 'CID-owner' }).earnings), 'earnings computed');
const w0 = main.writes;
ok(post({ action: 'resetCourierEarnings', client_id: 'CID-owner', courier: 'ไนซ์' }).ok, 'reset ok');
ok(main.writes - w0 === 1, 'reset wrote the paid column in a single setValues');

console.log('10. LineJs relay');
ok(own('lineJsCommand', { cmd: 'run_now' }).ok, 'dashboard queued "post now"');
ok(!own('lineJsCommand', { cmd: 'rm -rf' }).ok, 'unknown command rejected');
ok(post({ action: 'lineJsSync', secret: 'wrong' }).error === 'unauthorized', 'sync with wrong secret refused');
const s1 = post({ action: 'lineJsSync', secret: props.LINEJS_SECRET, status: { config: { enabled: true } } });
ok(s1.ok && s1.commands.length === 1 && s1.commands[0].cmd === 'run_now' && s1.hours.length === 7, 'sync hands over the command + shop_a hours');
const s2 = post({ action: 'lineJsSync', secret: props.LINEJS_SECRET, status: { config: { enabled: true } }, done: [{ cmd_id: s1.commands[0].cmd_id, ok: true, result: 'ok' }] });
ok(s2.commands.length === 0 && sheetObjs('LineJsCommands')[0].status === 'done', 'next sync reports it done and does not resend');
main.getSheetByName('LineJsCommands').appendRow(['CMD-' + (Date.now() - 40 * 60000), '', 'run_now', '{}', 'pending', '', '', 'x']);
const s3 = post({ action: 'lineJsSync', secret: props.LINEJS_SECRET });
ok(s3.commands.length === 0 && sheetObjs('LineJsCommands')[1].status === 'expired', 'a 40-minute-old command expires instead of firing late');
env.ctx.PropertiesService.getScriptProperties().setProperty('LINEJS_HEARTBEAT', String(Date.now() - 30 * 60000));
api.hourlyHealthCheck();
ok(env.mails.length === 0, 'staging never emails the owner');

console.log('11. archiving keeps unpaid orders');
const old = api.ymdOffset_(-120);
oldA.appendRow(['ORD-old-paid', old + ' 09:00:00', 'shop_a', '', '', '', '', '', '', '[]', '', 50, 'ไนซ์', 'บันทึกแล้ว', true, '']);
oldA.appendRow(['ORD-old-unpaid', old + ' 09:05:00', 'shop_a', '', '', '', '', '', '', '[]', '', 60, 'เทพ', 'บันทึกแล้ว', '', '']);
const before = sheetObjs('Orders_shop_a').length;
api.archiveNow();
const after = sheetObjs('Orders_shop_a');
ok(after.length === before - 1 && !after.find(x => x.order_id === 'ORD-old-paid') && after.find(x => x.order_id === 'ORD-old-unpaid'), 'old paid order archived, old unpaid order kept');

console.log('12. cache');
get({ action: 'getDashboard', client_id: 'CID-owner', fresh: '1' });
ok(get({ action: 'getDashboard', client_id: 'CID-owner' }).dashboard.from_cache === true, 'second dashboard read comes from cache');
own('setStock', { item_id: 'a3', qty: 7 });
ok(get({ action: 'getDashboard', client_id: 'CID-owner' }).dashboard.inventory.find(i => i.item_id === 'a3').stock_qty === 7, 'after an owner write the cached dashboard already shows the new stock');
order([I('a5', 1)], 'U-cache');
ok(get({ action: 'getDashboard', client_id: 'CID-owner' }).dashboard.from_cache === false, 'a rider order invalidates the dashboard cache');
ok(!post({ action: 'voidOrder', store_id: 'nope', order_id: 'x' }).ok, 'bad request answered with ok:false, not a crash');
const boot = get({ action: 'getBootstrap', client_id: 'CID-rider' });
ok(boot.ok && boot.hours.hours.length === 14 && boot.inventory.shop_a.find(i => i.item_id === 'a3').stock_qty === 7, 'rider bootstrap carries hours + stock');

console.log('13. purchase price + optional cost update');
const costOf = id => sheetObjs('Inventory').find(r => r.item_id === id).cost_price;
const a5cost0 = costOf('a5');
r = own('receiveStock', { item_id: 'a5', qty: 20, total_price: 860 });
ok(r.ok && r.unit_cost === 43 && costOf('a5') === a5cost0, 'price recorded (860/20 = 43) but cost_price untouched when not ticked');
const mv = sheetObjs('StockMoves').filter(m => m.type === 'รับของเข้า').pop();
ok(mv.total_price === 860 && mv.unit_cost === 43, 'StockMoves row carries total_price and unit_cost');
ok(!own('receiveStock', { item_id: 'a5', qty: 1, set_cost: true }).ok, 'ticking "new cost" without a price is refused');
r = own('receiveStock', { item_id: 'a3', qty: 10, total_price: 260, set_cost: true });
ok(r.ok && costOf('a3') === 26 && costOf('a1') === 78, 'ticked: a3 cost 26, linked "x3" pack a1 becomes 78');
ok(r.cost_updated.length === 2, 'response lists both updated items');
ok(own('receiveStock', { item_id: 'a3', qty: 3 }).unit_cost === null, 'receiving without a price still works');
d = get({ action: 'getDashboard', client_id: 'CID-owner', fresh: '1' }).dashboard;
ok(d.moves.find(m => m.total_price === 260).unit_cost === 26, 'dashboard moves expose the purchase price');
own('lineJsCommand', { cmd: 'set_config', payload: { enabled: false, intervalMinutes: 67 } });
d = get({ action: 'getDashboard', client_id: 'CID-owner' }).dashboard;
ok(d.linejs_commands[0].cmd === 'set_config' && d.linejs_commands[0].payload.enabled === false && d.linejs_commands[0].status === 'pending', 'switch command visible as pending with its target state');

console.log('14. environments');
ok(get({ action: 'ping' }).env === 'staging' && boot.env === 'staging' && d.env === 'staging', 'this project reports env "staging" (ping, bootstrap, dashboard)');
const noSheet = createEnv(CODE, { ssProp: null });
let msg = '';
try { noSheet.api.getSS_(); } catch (e) { msg = e.message; }
ok(msg.includes('SS_ID'), 'staging without SS_ID refuses to start');
const onReal = createEnv(CODE, { ssProp: 'X' });
onReal.props.SS_ID = onReal.prodSsId;
msg = '';
try { onReal.api.getSS_(); } catch (e) { msg = e.message; }
ok(msg.includes('ห้ามใช้ Sheet จริง'), 'staging pointed at the REAL sheet refuses to start');
const prod = createEnv(CODE, { scriptId: 'PROD', ssProp: null });
ok(prod.api.envName_() === 'production' && prod.api.sheetId_() === prod.prodSsId, 'production project uses the real sheet with no setting');
prod.api.setup();
prod.api.setupV2();
prod.api.nightlyMaintenance();
ok(prod.copies.length === 1, 'production nightly DOES make a Drive backup');
prod.ctx.PropertiesService.getScriptProperties().setProperty('LINEJS_HEARTBEAT', String(Date.now() - 30 * 60000));
prod.ctx.PropertiesService.getScriptProperties().setProperty('LINEJS_STATUS', JSON.stringify({ config: { enabled: true } }));
prod.api.hourlyHealthCheck();
ok(prod.mails.some(m => m.subj.includes('LineJs')), 'production emails the owner when LineJs is silent');

console.log('15. staff damage reports (rider app)');
own('setStock', { item_id: 'a5', qty: 10 });
own('setStock', { item_id: 'a3', qty: 12 });
const photoB64 = Buffer.from('fake-jpeg-bytes').toString('base64');
const rep = (body) => post(Object.assign({ action: 'reportDamage', client_id: 'CID-rider', store_id: 'shop_a', reason: 'แตก / รั่ว', client_uid: 'R-' + Math.random() }, body));
ok(!post({ action: 'reportDamage', client_id: 'CID-nobody', store_id: 'shop_a', reason: 'x', items: [{ item_id: 'a5', qty: 1 }] }).ok, 'unregistered phone cannot report');
ok(!rep({ items: [] }).ok, 'report with no items refused');
ok(!rep({ reason: '', items: [{ item_id: 'a5', qty: 1 }] }).ok, 'report without a reason refused');
ok(!rep({ items: [{ item_id: 'b1', qty: 1 }] }).ok, 'item from another store refused');
const rUid = 'R-fixed';
const r1 = rep({ client_uid: rUid, note: 'ตกจากรถ', items: [{ item_id: 'a5', qty: 2 }, { item_id: 'a3', qty: 1 }], photo_base64: photoB64, photo_mime: 'image/jpeg' });
ok(r1.ok && r1.count === 2 && r1.report_id, 'staff report with 2 items + photo accepted');
ok(stock('a5') === 10 && stock('a3') === 12, 'pending report does NOT touch stock');
const r1again = rep({ client_uid: rUid, items: [{ item_id: 'a5', qty: 2 }, { item_id: 'a3', qty: 1 }] });
ok(r1again.duplicate && sheetObjs('Damaged').filter(x => x.report_id === r1.report_id).length === 2, 'retried report is not saved twice');
const dmgRows = sheetObjs('Damaged').filter(x => x.report_id === r1.report_id);
ok(dmgRows.every(x => x.status === 'รอตรวจ' && x.user_name === 'ไนซ์'), 'rows are pending and carry the reporter name');
ok(dmgRows[0].photo.startsWith('data:image/jpeg;base64,') && dmgRows[1].photo === '', 'photo stored once, on the first row');
ok(!rep({ items: [{ item_id: 'a5', qty: 1 }], photo_base64: 'A'.repeat(60000) }).ok, 'oversized photo refused (sheet cell limit)');

const list = get({ action: 'getDamageReports', client_id: 'CID-rider', store_id: 'shop_a' });
const mineRows = list.reports.filter(x => x.report_id === r1.report_id);
ok(list.ok && mineRows.length === 2 && mineRows.every(x => x.mine && x.has_photo), 'rider list shows both lines as mine, with photo flag');
ok(list.reports.every(x => !('cost_loss' in x) && !('photo' in x)), 'rider list carries no cost and no photo data');
ok(get({ action: 'getDamageReports', client_id: 'CID-owner', store_id: 'shop_a' }).reports.find(x => x.report_id === r1.report_id).mine === false, '"mine" is per phone');
const ph = get({ action: 'getDamagePhoto', client_id: 'CID-rider', damage_id: mineRows[1].damage_id });
ok(ph.ok && ph.photo.startsWith('data:image/jpeg'), 'photo fetched for any line of the report');
ok(!get({ action: 'getDamagePhoto', client_id: 'CID-nobody', damage_id: mineRows[1].damage_id }).ok, 'unregistered phone cannot fetch photos');

d = get({ action: 'getDashboard', client_id: 'CID-owner', fresh: '1' }).dashboard;
const dashRows = d.damaged.filter(x => x.report_id === r1.report_id);
ok(dashRows.length === 2 && dashRows.every(x => x.status === 'รอตรวจ') && dashRows.some(x => x.has_photo) && !('photo' in dashRows[0]), 'dashboard sees pending lines, photo flag, no photo data');
ok(!post({ action: 'approveDamage', client_id: 'CID-rider', damage_id: dashRows[0].damage_id }).ok, 'staff cannot approve');
const a5line = dashRows.find(x => x.item_id === 'a5'), a3line = dashRows.find(x => x.item_id === 'a3');
r = own('approveDamage', { damage_id: a5line.damage_id });
ok(r.ok && stock('a5') === 8, 'approve takes stock off now (a5 10 -> 8)');
ok(own('approveDamage', { damage_id: a5line.damage_id }).already && stock('a5') === 8, 'approving twice does nothing more');
r = own('rejectDamage', { damage_id: a3line.damage_id });
ok(r.ok && stock('a3') === 12, 'reject leaves stock alone');
const decided = sheetObjs('Damaged').filter(x => x.report_id === r1.report_id);
ok(decided.find(x => x.item_id === 'a5').status === 'บันทึกแล้ว' && decided.find(x => x.item_id === 'a3').status === 'ไม่อนุมัติ' && decided.every(x => x.approved_by === 'เจ้าของ'), 'statuses + approver recorded');
ok(own('voidDamage', { damage_id: a5line.damage_id }).ok && stock('a5') === 10, 'cancelling an approved line gives the stock back');

console.log('16. courier = app user, courier_name mapping, earnings ⓘ');
ok(main.getSheetByName('Users').data[0].includes('courier_name'), 'setupV2 added Users.courier_name');
post({ action: 'registerUser', client_id: 'CID-f1', name: 'F เอง' });
post({ action: 'registerUser', client_id: 'CID-f2', name: 'F เอง' }); // same person, second phone
ok(!get({ action: 'getBootstrap', client_id: 'CID-owner' }).courier_choices.some(c => c.courier === 'F เอง'), 'a pending phone is not offered as a courier');
setDev('CID-f1', 'approved'); setDev('CID-f2', 'approved');
setCell('Users', 'client_id', 'CID-f1', 'courier_name', 'เอฟ');
setCell('Users', 'client_id', 'CID-f2', 'courier_name', 'เอฟ');
// an old unpaid order under the old courier name "เอฟ"
oldA.appendRow(['ORD-old-f', today + ' 00:00:00', 'shop_a', 'CID-x', 'x', '', '', '', '', JSON.stringify([{ item_id: 'a3', item_name: 'Ammarit 600ml', qty: 3, price: 40, line_total: 110 }]), 'x', 110, 'เอฟ', 'บันทึกแล้ว', '', 'U-old-f']);
// rows are found by client_uid: orders saved in the same millisecond share an ORD- id here
const ord = (cid, items, extra) => { const uid = 'U-' + Math.random(); return Object.assign(post(Object.assign({ action: 'submitOrder', store_id: 'shop_a', client_id: cid, customer_name: 'ลูกค้า', items, client_uid: uid }, extra || {})), { uid }); };
let ro = ord('CID-rider', [I('a5', 1)], { courier: 'เทพ' });
ok(ro.ok && ro.courier === 'ไนซ์', 'rider order is credited to the rider; a courier sent by the phone is ignored');
let row = sheetObjs('Orders_shop_a').find(x => x.client_uid === ro.uid);
ok(row.courier === 'ไนซ์' && row.courier_client_id === 'CID-rider' && row.user_name === 'ไนซ์', 'order row stores courier name + courier_client_id from the user');
ro = ord('CID-rider', [I('a5', 1)], { courier_client_id: 'CID-f1' });
ok(ro.courier === 'ไนซ์', 'staff cannot record an order for someone else');
ro = ord('CID-f2', [I('a1', 1)]);
ok(ro.courier === 'เอฟ', 'courier_name maps "F เอง" to the old courier name "เอฟ"');
ro = ord('CID-owner', [I('a5', 1)], { courier_client_id: 'CID-f1' });
row = sheetObjs('Orders_shop_a').find(x => x.client_uid === ro.uid);
ok(ro.courier === 'เอฟ' && row.courier_client_id === 'CID-f1' && row.user_name === 'เจ้าของ', 'owner records for F: courier เอฟ, saved by เจ้าของ');
ro = ord('CID-owner', [I('a5', 1)]);
ok(ro.courier === 'เจ้าของ', 'owner without a choice is the courier themself');
ok(!ord('CID-owner', [I('a5', 1)], { courier_client_id: 'CID-ghost' }).ok, 'owner choosing an unknown user is refused');

const eOwner = get({ action: 'getCourierEarnings', client_id: 'CID-owner' }).earnings;
const eF = get({ action: 'getCourierEarnings', client_id: 'CID-f1' }).earnings;
ok(eOwner.length >= 3 && eOwner.some(e => e.courier === 'เอฟ') && eOwner.some(e => e.courier === 'ไนซ์'), 'owner sees every courier');
ok(eF.length === 1 && eF[0].courier === 'เอฟ', 'F sees only their own total (old + new orders under "เอฟ" together)');
ok(!get({ action: 'getCourierEarnings' }).earnings && get({ action: 'getCourierEarnings' }).not_approved, 'no client_id: refused, nothing shown');

const det = get({ action: 'getCourierEarningDetail', client_id: 'CID-f2', courier: 'เอฟ' });
ok(det.ok && Math.abs(det.total - eF[0].total) < 0.01, `ⓘ breakdown total = panel total (${det.total})`);
ok(det.orders.some(o => o.order_id === 'ORD-old-f') && det.orders.length === det.count, 'breakdown includes the old "เอฟ" order');
ok(det.orders[0].timestamp >= det.orders[det.orders.length - 1].timestamp, 'newest order first');
const sumOrders = det.orders.reduce((s, o) => s + o.commission, 0);
ok(Math.abs(sumOrders - det.total) < 0.05, 'per-order commissions add up to the total');
const oldF = det.orders.find(o => o.order_id === 'ORD-old-f').lines[0];
ok(oldF.margin === round2(110 - costOf('a3') * 3) && oldF.commission === round2(oldF.margin * det.rate), 'line shows sale − cost = margin × rate');
ok(!get({ action: 'getCourierEarningDetail', client_id: 'CID-f1', courier: 'ไนซ์' }).ok, 'F cannot open ไนซ์\'s breakdown');
ok(get({ action: 'getCourierEarningDetail', client_id: 'CID-owner', courier: 'ไนซ์' }).ok, 'owner can open anyone\'s breakdown');
const sing = ord('CID-rider', [I('a7', 1)]);
const detN = get({ action: 'getCourierEarningDetail', client_id: 'CID-rider', courier: 'ไนซ์' });
ok(detN.orders.find(o => o.order_id === sing.order_id).lines[0].skipped === 'no_cost', 'item without cost is listed as skipped (no_cost)');

const bootOwner = get({ action: 'getBootstrap', client_id: 'CID-owner' });
const bootF = get({ action: 'getBootstrap', client_id: 'CID-f1' });
ok(bootOwner.courier_choices.filter(c => c.courier === 'เอฟ').length === 1, 'owner picker lists "เอฟ" once (two phones)');
ok(bootF.courier_choices.length === 0 && bootF.my_courier === 'เอฟ', 'staff gets no picker, and knows their courier name');
ok(!post({ action: 'resetCourierEarnings', client_id: 'CID-f1', courier: 'เอฟ' }).ok, 'staff cannot mark themselves paid');

const multi = post({ action: 'reportDamage', client_id: 'CID-rider', store_id: 'shop_a', reasons: ['แตก / รั่ว', 'บุบ / ฉลากเสีย', 'แตก / รั่ว'], items: [{ item_id: 'a5', qty: 1 }], client_uid: 'R-multi' });
ok(multi.ok && sheetObjs('Damaged').find(x => x.report_id === multi.report_id).reason === 'แตก / รั่ว, บุบ / ฉลากเสีย', 'several reasons stored as one text, duplicates dropped');
ok(!post({ action: 'reportDamage', client_id: 'CID-rider', store_id: 'shop_a', reasons: [], items: [{ item_id: 'a5', qty: 1 }] }).ok, 'no reason ticked is refused');

console.log('17. Store device (shared tablet) + owner PIN');
post({ action: 'registerUser', client_id: 'CID-tab', name: 'แท็บเล็ตหน้าร้าน' });
setDev('CID-tab', 'approved');
setCell('Users', 'client_id', 'CID-tab', 'permission', 'Store');
ok(main.getSheetByName('Inventory').data[0].includes('category'), 'setupV2 added Inventory.category');
const bootTab = get({ action: 'getBootstrap', client_id: 'CID-tab' });
ok(bootTab.store_device === true && bootTab.my_courier === '' && bootTab.courier_choices.length > 0, 'tablet: store_device, no own courier, gets the courier list');
ok(!bootTab.courier_choices.some(c => c.client_id === 'CID-tab'), 'the tablet itself is not offered as a courier');
const noCourier = post({ action: 'submitOrder', client_id: 'CID-tab', store_id: 'shop_a', items: [I('a5', 1)], client_uid: 'T-1' });
ok(!noCourier.ok, 'tablet order without a courier is refused');
const tabOrder = post({ action: 'submitOrder', client_id: 'CID-tab', store_id: 'shop_a', items: [I('a5', 1)], courier_client_id: 'CID-f1', client_uid: 'T-2' });
ok(tabOrder.ok && tabOrder.courier === 'เอฟ', 'tablet order is credited to the picked courier');
ok(!post({ action: 'submitOrder', client_id: 'CID-tab', store_id: 'shop_a', items: [I('a5', 1)], courier_client_id: 'CID-tab', client_uid: 'T-3' }).ok, 'tablet cannot pick itself as courier');
ok(get({ action: 'getCourierEarnings', client_id: 'CID-tab' }).earnings.length === 0, 'tablet without PIN sees no earnings');
const dashNo = get({ action: 'getDashboard', client_id: 'CID-tab' });
ok(!dashNo.ok && dashNo.not_owner && dashNo.need_pin, 'tablet dashboard without PIN: refused, asks for PIN');
ok(!post({ action: 'setStock', client_id: 'CID-tab', store_id: 'shop_a', item_id: 'a5', qty: 9, client_uid: 'T-s1' }).ok, 'tablet owner action without PIN refused');
ok(/ยังไม่ได้ตั้ง PIN/.test(post({ action: 'verifyOwnerPin', client_id: 'CID-tab', pin: '1234' }).error), 'no owner_pin in Settings yet: clear message');
setCell('Settings', 'setting_key', 'owner_pin', 'setting_value', '0428');
const wrong = post({ action: 'verifyOwnerPin', client_id: 'CID-tab', pin: '1111' });
ok(!wrong.ok && wrong.wrong && /เหลือ 4/.test(wrong.error), 'wrong PIN refused, counts down');
const good = post({ action: 'verifyOwnerPin', client_id: 'CID-tab', pin: '0428' });
ok(good.ok && good.pin_token && good.expires_in === 300, 'right PIN gives a 5-minute token');
ok(post({ action: 'verifyOwnerPin', client_id: 'CID-tab', pin: 428 }).ok, 'PIN kept as a number in the sheet (lost leading 0) still matches');
ok(get({ action: 'getDashboard', client_id: 'CID-tab', pin_token: good.pin_token }).ok, 'tablet + token opens the dashboard');
ok(get({ action: 'getCourierEarnings', client_id: 'CID-tab', pin_token: good.pin_token }).earnings.length >= 3, 'tablet + token sees every courier');
ok(!get({ action: 'getDashboard', client_id: 'CID-f1', pin_token: good.pin_token }).ok, 'a token is bound to the device that unlocked it');
ok(!post({ action: 'verifyOwnerPin', client_id: 'CID-f1', pin: '0428' }).ok, 'PIN cannot turn a staff phone into owner');
for (let i = 0; i < 5; i++) post({ action: 'verifyOwnerPin', client_id: 'CID-tab', pin: '9999' });
const locked = post({ action: 'verifyOwnerPin', client_id: 'CID-tab', pin: '0428' });
ok(!locked.ok && locked.locked, 'after 5 wrong PINs even the right one is refused (lock-out)');

console.log('18. payment method');
const payT = post({ action: 'submitOrder', client_id: 'CID-f1', store_id: 'shop_a', items: [I('a5', 1)], payment_method: 'transfer', client_uid: 'P-1' });
const payC = post({ action: 'submitOrder', client_id: 'CID-f1', store_id: 'shop_a', items: [I('a5', 1)], payment_method: 'cash', client_uid: 'P-2' });
const payX = post({ action: 'submitOrder', client_id: 'CID-f1', store_id: 'shop_a', items: [I('a5', 1)], payment_method: 'bitcoin', client_uid: 'P-3' });
ok(main.getSheetByName('Orders_shop_a').data[0].includes('payment_method'), 'Orders sheets get a payment_method column');
// by client_uid: three saves in one millisecond share an ORD- timestamp id here
const rowOf = uid => sheetObjs('Orders_shop_a').find(r => r.client_uid === uid);
ok(rowOf('P-1').payment_method === 'โอน' && rowOf('P-2').payment_method === 'เงินสด', 'transfer / cash stored as โอน / เงินสด');
ok(rowOf('P-3').payment_method === '', 'unknown payment method stored blank');
const payDs = k => sheetObjs('DailyStats').find(x => x.date === today && x.store_id === 'shop_a' && x.dim === 'pay' && x.key === k);
ok(payDs('โอน') && payDs('เงินสด') && payDs('ไม่ระบุ'), 'stats keep โอน / เงินสด / ไม่ระบุ apart');
const dashInv = get({ action: 'getDashboard', client_id: 'CID-owner', fresh: '1' }).dashboard.inventory;
ok(dashInv.some(i => 'image_url' in i), 'dashboard inventory carries image_url (top-items table)');
const histP = get({ action: 'getOrders', store_id: 'shop_a', limit: 10, client_id: 'CID-rider' }).orders;
ok(histP.some(o => o.payment_method === 'โอน') && histP.some(o => o.payment_method === 'เงินสด'), 'history shows the payment method');

console.log('18b. edit order (void + re-save in one step)');
api.nightlyMaintenance(); // start from rebuilt stats (earlier tests write some rows straight into the sheet)
const ordRow = pred => sheetObjs('Orders_shop_a').find(pred);
const sA3 = stock('a3');
const e0 = post({ action: 'submitOrder', client_id: 'CID-f1', store_id: 'shop_a', items: [I('a3', 1)], payment_method: 'transfer', client_uid: 'E-0' });
ok(e0.ok, 'order to edit saved');
const orig = ordRow(r => r.client_uid === 'E-0');
const rowsBefore = sheetObjs('Orders_shop_a').length;
ok(!post({ action: 'editOrder', client_id: 'CID-rider', store_id: 'shop_a', order_id: e0.order_id, items: [I('a3', 2)], payment_method: 'cash', client_uid: 'E-x' }).ok, "a rider cannot edit someone else's order");
ok(post({ action: 'editOrder', client_id: 'CID-nobody', store_id: 'shop_a', order_id: e0.order_id, items: [I('a3', 2)], client_uid: 'E-y' }).not_approved, 'unknown phone refused (device gate)');
const e1 = post({ action: 'editOrder', client_id: 'CID-f1', store_id: 'shop_a', order_id: e0.order_id, items: [I('a3', 3)], payment_method: 'cash', customer_name: 'ลุงชม', client_uid: 'E-1' });
ok(e1.ok && e1.order_id !== e0.order_id && e1.edited_from === e0.order_id, 'the saver can edit: a new order replaces the old one');
const oldR = ordRow(r => r.order_id === e0.order_id), newR = ordRow(r => r.order_id === e1.order_id);
ok(oldR.status === 'ยกเลิก' && String(oldR.edit_note).indexOf('Replaced by ' + e1.order_id + ' · by ') === 0, 'old order is voided with a note pointing at the new one');
ok(newR.edited_from === e0.order_id && newR.timestamp === orig.timestamp && newR.client_id === 'CID-f1' && newR.courier === orig.courier, 'new order keeps the original time, saver and courier');
ok(newR.payment_method === 'เงินสด' && newR.customer_name === 'ลุงชม' && newR.total === e1.total && e1.total === 110, 'new order has the edited items (3-pack price), payment and customer');
ok(stock('a3') === sA3 - 3, 'stock: old qty returned, new qty taken (net = the edited order)');
const e1b = post({ action: 'editOrder', client_id: 'CID-f1', store_id: 'shop_a', order_id: e0.order_id, items: [I('a3', 3)], payment_method: 'cash', client_uid: 'E-1' });
ok(e1b.ok && e1b.duplicate && sheetObjs('Orders_shop_a').length === rowsBefore + 1, 'retrying the same edit does not save twice');
ok(!post({ action: 'editOrder', client_id: 'CID-f1', store_id: 'shop_a', order_id: e0.order_id, items: [I('a3', 1)], client_uid: 'E-2' }).ok, 'a replaced (voided) order cannot be edited again');
ok(!post({ action: 'editOrder', client_id: 'CID-f1', store_id: 'shop_a', order_id: e1.order_id, items: [], client_uid: 'E-3' }).ok, 'an edit with no items is refused (nothing voided)');
ok(ordRow(r => r.order_id === e1.order_id).status === 'บันทึกแล้ว', '...and the order is still there');
const e2 = post({ action: 'editOrder', client_id: 'CID-owner', store_id: 'shop_a', order_id: e1.order_id, items: [I('a3', 3)], payment_method: 'cash', courier_client_id: 'CID-rider', client_uid: 'E-4' });
ok(e2.ok && ordRow(r => r.order_id === e2.order_id).courier === 'ไนซ์', 'the owner can edit anyone\'s order and move it to another courier');
const e3 = post({ action: 'editOrder', client_id: 'CID-owner', store_id: 'shop_a', order_id: e2.order_id, items: [I('a3', 2)], payment_method: 'cash', client_uid: 'E-5' });
ok(e3.ok && ordRow(r => r.order_id === e3.order_id).courier === 'ไนซ์' && ordRow(r => r.order_id === e3.order_id).client_id === 'CID-f1', 'no courier picked = courier and saver unchanged');
ok(stock('a3') === sA3 - 2, 'stock still matches after three edits');
const snapE = JSON.stringify(sheetObjs('DailyStats').filter(x => x.date === today && nonZero(x)).map(key).sort());
api.nightlyMaintenance();
ok(JSON.stringify(sheetObjs('DailyStats').filter(x => x.date === today && nonZero(x)).map(key).sort()) === snapE, 'stats after edits == nightly rebuild');

const cur = ordRow(r => r.order_id === e3.order_id);
const rowsB = sheetObjs('Orders_shop_a').length, sB = stock('a3');
const eP = post({ action: 'editOrder', client_id: 'CID-f1', store_id: 'shop_a', order_id: e3.order_id, items: [I('a3', 2)], payment_method: 'transfer',
  customer_name: cur.customer_name, customer_phone: cur.customer_phone, customer_address: cur.customer_address, customer_note: cur.customer_note, client_uid: 'E-P' });
const curA = ordRow(r => r.order_id === e3.order_id);
ok(eP.ok && eP.payment_only && eP.order_id === e3.order_id && sheetObjs('Orders_shop_a').length === rowsB, 'full edit with the same items / customer / courier = payment changed in place, no new order');
ok(curA.status === 'บันทึกแล้ว' && curA.payment_method === 'โอน' && String(curA.edit_note).indexOf('Payment changed: Cash → Transfer · by ') === 0 && stock('a3') === sB, '...order kept, note says payment changed, stock untouched');
const eP2 = post({ action: 'editOrder', client_id: 'CID-f1', store_id: 'shop_a', order_id: e3.order_id, items: [I('a3', 2)], payment_method: 'transfer',
  customer_name: cur.customer_name, client_uid: 'E-P2' });
ok(eP.courier === cur.courier && eP.timestamp === cur.timestamp, 'payment-only reply carries the order\'s own courier and time (result popup)');
ok(eP2.ok && eP2.unchanged && sheetObjs('Orders_shop_a').length === rowsB, 'saving with nothing changed does nothing');
const eC = post({ action: 'editOrder', client_id: 'CID-f1', store_id: 'shop_a', order_id: e3.order_id, items: [I('a3', 2)], payment_method: 'cash',
  customer_name: 'ป้าใหม่', client_uid: 'E-C' });
ok(eC.ok && !eC.payment_only && eC.edited_from === e3.order_id && ordRow(r => r.order_id === eC.order_id).customer_name === 'ป้าใหม่', 'changing the customer replaces the order');
e3.order_id = eC.order_id; // later checks follow the current order
const ydayRow = ordRow(r => r.order_id === 'ORD-1');
const eY = post({ action: 'editOrder', client_id: 'CID-owner', store_id: 'shop_a', order_id: 'ORD-1', items: [I('a5', 1)], payment_method: 'cash', client_uid: 'E-Y' });
ok(eY.ok && ordRow(r => r.order_id === eY.order_id).timestamp === ydayRow.timestamp, "editing yesterday's order keeps it on yesterday");
const snapY = JSON.stringify(sheetObjs('DailyStats').filter(x => x.date === yday && nonZero(x)).map(key).sort());
api.nightlyMaintenance();
ok(JSON.stringify(sheetObjs('DailyStats').filter(x => x.date === yday && nonZero(x)).map(key).sort()) === snapY, "yesterday's stats after the edit == nightly rebuild");

console.log('18c. edit lock once the courier is paid');
ok(post({ action: 'resetCourierEarnings', client_id: 'CID-owner', courier: 'ไนซ์' }).ok, 'owner pays ไนซ์');
const lockedO = get({ action: 'getOrders', store_id: 'shop_a', limit: 50, client_id: 'CID-f1' }).orders.find(o => o.order_id === e3.order_id);
ok(lockedO.edit_lock === 'paid', 'history marks the paid order as locked');
const cashBefore = (payDs('เงินสด') || {}).revenue || 0, transferBefore = (payDs('โอน') || {}).revenue || 0;
const e4 = post({ action: 'editOrder', client_id: 'CID-f1', store_id: 'shop_a', order_id: e3.order_id, items: [I('a3', 5)], payment_method: 'transfer', client_uid: 'E-6' });
const lockedR = ordRow(r => r.order_id === e3.order_id);
ok(e4.ok && e4.payment_only && e4.lock === 'paid' && e4.order_id === e3.order_id, 'paid order: only the payment method is changed, in place');
ok(lockedR.status === 'บันทึกแล้ว' && JSON.parse(lockedR.items_json)[0].qty === 2 && lockedR.payment_method === 'โอน' && isTrue(lockedR.commission_paid), 'items, courier and paid flag untouched; payment now โอน');
ok(round2(payDs('เงินสด').revenue) === round2(cashBefore - lockedR.total) && round2(payDs('โอน').revenue) === round2(transferBefore + lockedR.total), 'stats move the amount from เงินสด to โอน');
ok(stock('a3') === sA3 - 2, 'stock unchanged by a payment-only edit');
const snapL = JSON.stringify(sheetObjs('DailyStats').filter(x => x.date === today && nonZero(x)).map(key).sort());
api.nightlyMaintenance();
ok(JSON.stringify(sheetObjs('DailyStats').filter(x => x.date === today && nonZero(x)).map(key).sort()) === snapL, 'stats after a payment-only edit == nightly rebuild');

console.log('19. LINE orders (LIFF page -> POS confirm)');
api.setupV2();
ok(['LineOrders', 'LineCustomers', 'LineSlips'].every(n => main.getSheetByName(n)), 'setupV2 creates LineOrders / LineCustomers / LineSlips');
ok(['liff_id', 'line_channel_id', 'promptpay_id', 'shop_phone'].every(h => main.getSheetByName('Stores').data[0].includes(h)), 'Stores gets the LINE columns');
const menu = get({ action: 'lineMenu', store_id: 'shop_a' });
ok(menu.ok && menu.items.length > 0 && menu.items.every(i => !('cost_price' in i) && !('stock_qty' in i)), 'menu has items but no cost or stock');
ok(!get({ action: 'lineMenu', store_id: 'nope' }).ok, 'unknown store refused');
const CUST = { name: 'ป้าแดง', phone: '081-234-5678', address: '12/3 หมู่ 4', note: 'วางหน้าบ้าน' };
const DEV = 'DEV:u1:แดง LINE';
ok(!post({ action: 'linePlaceOrder', store_id: 'shop_a', items: [{ item_id: 'a5', qty: 1 }], customer: CUST, payment_method: 'cash' }).ok, 'no LINE token: refused');
ok(/ที่อยู่/.test(post({ action: 'linePlaceOrder', store_id: 'shop_a', id_token: DEV, items: [{ item_id: 'a5', qty: 1 }], customer: Object.assign({}, CUST, { address: '' }), payment_method: 'cash' }).error), 'address is required');
ok(!post({ action: 'linePlaceOrder', store_id: 'shop_a', id_token: DEV, items: [{ item_id: 'b1', qty: 1 }], customer: CUST, payment_method: 'cash' }).ok, 'another store\'s item refused');
const stockBeforeLine = stock('a5');
const lo1 = post({ action: 'linePlaceOrder', store_id: 'shop_a', id_token: DEV, items: [{ item_id: 'a5', qty: 2, price: 1 }, { item_id: 'a3', qty: 2 }, { item_id: 'a4', qty: 1 }], customer: CUST, payment_method: 'transfer', client_uid: 'L-1' });
ok(lo1.ok && lo1.order.status === 'รอส่ง', 'LINE order saved as รอส่ง');
ok(lo1.order.total === 55 * 2 + 110, 'price from the sheet (page price ignored), 3 Ammarit singles = bundle 110');
ok(stock('a5') === stockBeforeLine, 'a waiting LINE order takes no stock');
ok(post({ action: 'linePlaceOrder', store_id: 'shop_a', id_token: DEV, items: [{ item_id: 'a5', qty: 2 }], customer: CUST, payment_method: 'transfer', client_uid: 'L-1' }).duplicate, 'same client_uid = same order (retry safe)');
ok(sheetObjs('LineCustomers').length === 1 && sheetObjs('LineCustomers')[0].phone === '0812345678', 'customer details remembered (phone digits only)');
let me = post({ action: 'lineMe', store_id: 'shop_a', id_token: DEV });
ok(me.ok && me.profile.address === '12/3 หมู่ 4' && me.orders.length === 1 && !me.orders[0].has_slip, 'lineMe: saved profile + own order, no slip yet');
ok(post({ action: 'lineMe', store_id: 'shop_a', id_token: 'DEV:u2:คนอื่น' }).orders.length === 0, 'another LINE user sees none of it');
ok(!post({ action: 'lineAttachSlip', store_id: 'shop_a', id_token: 'DEV:u2:คนอื่น', line_order_id: lo1.order.line_order_id, slip_base64: 'QUJD', slip_mime: 'image/jpeg' }).ok, 'cannot attach a slip to someone else\'s order');
ok(post({ action: 'lineAttachSlip', store_id: 'shop_a', id_token: DEV, line_order_id: lo1.order.line_order_id, slip_base64: 'QUJD', slip_mime: 'image/jpeg' }).order.has_slip, 'slip attached afterwards');
ok(!post({ action: 'lineAttachSlip', store_id: 'shop_a', id_token: DEV, line_order_id: lo1.order.line_order_id, slip_base64: 'A'.repeat(60000) }).ok, 'oversized slip refused');
ok(/QUJD$/.test(post({ action: 'lineGetSlip', store_id: 'shop_a', id_token: DEV, line_order_id: lo1.order.line_order_id }).slip), 'customer sees own slip');
ok(!post({ action: 'lineGetSlip', store_id: 'shop_a', id_token: 'DEV:u2:คนอื่น', line_order_id: lo1.order.line_order_id }).ok, 'another LINE user cannot see the slip');
post({ action: 'lineAttachSlip', store_id: 'shop_a', id_token: DEV, line_order_id: lo1.order.line_order_id, slip_base64: 'WFla', slip_mime: 'image/jpeg' });
ok(/WFla$/.test(post({ action: 'lineGetSlip', store_id: 'shop_a', id_token: DEV, line_order_id: lo1.order.line_order_id }).slip), 're-attached slip: the newest one is shown');
ok(!sheetObjs('LineOrders')[0].hasOwnProperty('slip'), 'slip image not stored in LineOrders (own tab)');
const lo2 = post({ action: 'linePlaceOrder', store_id: 'shop_a', id_token: DEV, items: [{ item_id: 'a6', qty: 1 }], customer: CUST, payment_method: 'cash', client_uid: 'L-2' });
const boot19 = get({ action: 'getBootstrap', client_id: 'CID-tab' });
ok(boot19.line_pending.shop_a === 2, 'bootstrap carries the waiting count');
ok(!get({ action: 'getBootstrap', client_id: 'CID-nobody' }).line_pending.shop_a, 'unregistered phone gets no LINE count');
ok(!get({ action: 'getLineOrders', client_id: 'CID-nobody', store_id: 'shop_a' }).ok, 'unregistered phone cannot list LINE orders');
const posList = get({ action: 'getLineOrders', client_id: 'CID-tab', store_id: 'shop_a' });
ok(posList.ok && posList.pending.length === 2 && posList.pending.some(o => o.has_slip && o.customer_phone === '0812345678'), 'POS list: both waiting, slip flag, contact');
ok(/^data:image\/jpeg;base64,WFla/.test(get({ action: 'getLineSlip', client_id: 'CID-tab', line_order_id: lo1.order.line_order_id }).slip), 'POS opens the slip');
ok(!post({ action: 'confirmLineOrder', client_id: 'CID-tab', line_order_id: lo1.order.line_order_id }).ok, 'tablet must pick the courier');
const c1 = post({ action: 'confirmLineOrder', client_id: 'CID-tab', line_order_id: lo1.order.line_order_id, courier_client_id: 'CID-f1' });
ok(c1.ok && c1.courier === 'เอฟ' && c1.total === 220, 'confirm: saved as a normal order for the picked courier');
const saved = sheetObjs('Orders_shop_a').find(r => r.client_uid === 'LINE-' + lo1.order.line_order_id);
ok(saved && saved.payment_method === 'โอน' && saved.customer_name === 'ป้าแดง' && /^LINE/.test(saved.customer_note), 'order row has customer, payment, LINE note');
ok(stock('a5') === stockBeforeLine - 2, 'stock deducted at confirm');
ok(post({ action: 'confirmLineOrder', client_id: 'CID-tab', line_order_id: lo1.order.line_order_id, courier_client_id: 'CID-f1' }).duplicate, 'confirming twice does not save twice');
ok(sheetObjs('Orders_shop_a').filter(r => r.client_uid === 'LINE-' + lo1.order.line_order_id).length === 1, 'exactly one order row');
me = post({ action: 'lineMe', store_id: 'shop_a', id_token: DEV });
ok(me.orders.find(o => o.line_order_id === lo1.order.line_order_id).status === 'ส่งแล้ว', 'customer sees ส่งแล้ว');
ok(!post({ action: 'lineCancelOrder', store_id: 'shop_a', id_token: DEV, line_order_id: lo1.order.line_order_id }).ok, 'delivered order cannot be cancelled by the customer');
const c2 = post({ action: 'confirmLineOrder', client_id: 'CID-f1', line_order_id: lo2.order.line_order_id });
ok(c2.ok && c2.courier === 'เอฟ', 'a staff phone confirming is the courier itself');
const lo3 = post({ action: 'linePlaceOrder', store_id: 'shop_a', id_token: DEV, items: [{ item_id: 'a6', qty: 1 }], customer: CUST, payment_method: 'cash', client_uid: 'L-3' });
ok(post({ action: 'lineCancelOrder', store_id: 'shop_a', id_token: DEV, line_order_id: lo3.order.line_order_id }).order.status === 'ยกเลิก', 'customer cancels own waiting order');
ok(!post({ action: 'confirmLineOrder', client_id: 'CID-tab', line_order_id: lo3.order.line_order_id, courier_client_id: 'CID-f1' }).ok, 'cancelled order cannot be confirmed');
const lo4 = post({ action: 'linePlaceOrder', store_id: 'shop_a', id_token: DEV, items: [{ item_id: 'a6', qty: 1 }], customer: CUST, payment_method: 'cash', client_uid: 'L-4' });
ok(post({ action: 'cancelLineOrder', client_id: 'CID-tab', line_order_id: lo4.order.line_order_id, reason: 'ลูกค้าไม่อยู่' }).ok, 'shop cancels a waiting order');
const afterLine = get({ action: 'getLineOrders', client_id: 'CID-tab', store_id: 'shop_a' });
ok(afterLine.pending.length === 0 && afterLine.recent.length === 4, 'nothing waiting; today\'s finished ones listed');
for (let i = 0; i < 5; i++) post({ action: 'linePlaceOrder', store_id: 'shop_a', id_token: 'DEV:spam', items: [{ item_id: 'a6', qty: 1 }], customer: CUST, payment_method: 'cash', client_uid: 'S-' + i });
ok(!post({ action: 'linePlaceOrder', store_id: 'shop_a', id_token: 'DEV:spam', items: [{ item_id: 'a6', qty: 1 }], customer: CUST, payment_method: 'cash', client_uid: 'S-9' }).ok, 'at most 5 waiting orders per LINE user');
// real LINE tokens: verified with LINE against Stores.line_channel_id
ok(/liff_id/.test(post({ action: 'lineMe', store_id: 'shop_a', id_token: 'good:Uabc:Real:123' }).error), 'no LIFF set: clear message');
setCell('Stores', 'store_id', 'shop_a', 'liff_id', '123-AbCd');
ok(post({ action: 'lineMe', store_id: 'shop_a', id_token: 'good:Uabc:Real:123' }).ok, 'channel id taken from the LIFF ID when line_channel_id is blank');
env.fetches.length = 0;
setCell('Stores', 'store_id', 'shop_a', 'line_channel_id', '123');
CacheService_clear: for (const k of Object.keys(env.cache)) delete env.cache[k];
const real = post({ action: 'lineMe', store_id: 'shop_a', id_token: 'good:Uabc:Real:123' });
ok(real.ok && real.line_name === 'Real' && env.fetches.length === 1, 'valid token verified with LINE');
post({ action: 'lineMe', store_id: 'shop_a', id_token: 'good:Uabc:Real:123' });
ok(env.fetches.length === 1, 'verified token is cached (no second LINE call)');
ok(!post({ action: 'lineMe', store_id: 'shop_a', id_token: 'good:Uabc:Real:999' }).ok, 'token issued for another channel refused');
ok(!post({ action: 'lineMe', store_id: 'shop_a', id_token: 'bad' }).ok, 'invalid token refused');
const prodEnv = createEnv(CODE, { scriptId: 'PROD', ssProp: null });
prodEnv.api.setup(); prodEnv.api.setupV2();
ok(!prodEnv.post({ action: 'lineMe', store_id: 'shop_a', id_token: DEV }).ok, 'production never accepts DEV tokens');

console.log(`\nALL ${passed} CHECKS PASSED`);
