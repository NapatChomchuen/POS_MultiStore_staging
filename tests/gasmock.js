// Minimal in-memory imitation of the Apps Script services Code.gs uses, so the
// real Code.gs can be executed and tested under Node (no Google account needed).
//   createEnv(codePath, { scriptId, ssProp })
//     scriptId: what ScriptApp.getScriptId() returns ('PROD' = production id)
//     ssProp:   Script Property SS_ID to pre-set (staging needs one)
const fs = require('fs');
const vm = require('vm');

function fmtDate(d, tz, pattern) {
  const parts = {};
  new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short', hour12: false,
  }).formatToParts(d).forEach(p => (parts[p.type] = p.value));
  if (parts.hour === '24') parts.hour = '00';
  const u = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[parts.weekday];
  return pattern
    .replace('yyyy', parts.year).replace('MM', parts.month).replace('dd', parts.day)
    .replace('HH', parts.hour).replace('mm', parts.minute).replace('ss', parts.second)
    .replace(/^u$/, String(u));
}

class Range {
  constructor(sh, r, c, nr, nc) { Object.assign(this, { sh, r, c, nr, nc }); }
  getValues() {
    const out = [];
    for (let i = 0; i < this.nr; i++) {
      const row = [];
      for (let j = 0; j < this.nc; j++) {
        const v = (this.sh.data[this.r - 1 + i] || [])[this.c - 1 + j];
        row.push(v === undefined || v === null ? '' : v);
      }
      out.push(row);
    }
    return out;
  }
  getDisplayValues() { return this.getValues().map(r => r.map(v => (v instanceof Date ? v.toISOString() : String(v)))); }
  setValues(vals) {
    if (vals.length !== this.nr || vals[0].length !== this.nc) throw new Error(`setValues size mismatch ${vals.length}x${vals[0].length} vs ${this.nr}x${this.nc}`);
    vals.forEach((row, i) => row.forEach((v, j) => this.sh.set(this.r + i, this.c + j, v)));
    this.sh.ss.writes++;
    return this;
  }
  setValue(v) { this.sh.set(this.r, this.c, v); this.sh.ss.writes++; return this; }
  clearContent() { for (let i = 0; i < this.nr; i++) for (let j = 0; j < this.nc; j++) this.sh.set(this.r + i, this.c + j, ''); return this; }
  setNumberFormat() { return this; }
}

class Sheet {
  constructor(ss, name) { this.ss = ss; this.name = name; this.data = []; }
  getName() { return this.name; }
  set(r, c, v) {
    while (this.data.length < r) this.data.push([]);
    const row = this.data[r - 1];
    while (row.length < c) row.push('');
    row[c - 1] = v;
  }
  getLastRow() {
    for (let i = this.data.length - 1; i >= 0; i--) if (this.data[i].some(v => v !== '' && v !== null && v !== undefined)) return i + 1;
    return 0;
  }
  getLastColumn() { let m = 0; this.data.forEach(r => { for (let j = r.length - 1; j >= 0; j--) if (r[j] !== '' && r[j] !== undefined) { m = Math.max(m, j + 1); break; } }); return m; }
  getMaxRows() { return Math.max(1000, this.data.length); }
  getRange(r, c, nr, nc) { if (typeof r === 'string') return new Range(this, 1, 1, 1, 1); return new Range(this, r, c, nr || 1, nc || 1); }
  getDataRange() { return new Range(this, 1, 1, Math.max(1, this.getLastRow()), Math.max(1, this.getLastColumn())); }
  appendRow(row) { const r = this.getLastRow() + 1; row.forEach((v, j) => this.set(r, j + 1, v)); this.ss.writes++; }
  setFrozenRows() {}
  deleteRows(start, n) { this.data.splice(start - 1, n); }
  clear() { this.data = []; }
}

class Spreadsheet {
  constructor(id) { this.id = id; this.sheets = []; this.writes = 0; }
  getId() { return this.id; }
  getSheetByName(n) { return this.sheets.find(s => s.name === n) || null; }
  getSheets() { return this.sheets.slice(); }
  insertSheet(n) { const s = new Sheet(this, n); this.sheets.push(s); return s; }
  deleteSheet(s) { this.sheets = this.sheets.filter(x => x !== s); }
  getSpreadsheetTimeZone() { return 'Asia/Bangkok'; }
}

function createEnv(codePath, opts) {
  opts = Object.assign({ scriptId: 'STAGING-SCRIPT', ssProp: 'MAIN' }, opts || {});
  const code0 = fs.readFileSync(codePath, 'utf8');
  const prodScriptId = (code0.match(/const PROD_SCRIPT_ID = '([^']+)'/) || [])[1];
  const prodSsId = (code0.match(/const PROD_SS_ID = '([^']+)'/) || [])[1];
  const scriptId = opts.scriptId === 'PROD' ? prodScriptId : opts.scriptId;

  const books = {};
  const mainId = opts.ssProp || prodSsId;
  const main = new Spreadsheet(mainId);
  main.insertSheet('Sheet1');
  books[mainId] = main;
  const props = {};
  if (opts.ssProp) props.SS_ID = opts.ssProp;
  const cache = {};
  const mails = [];
  const triggers = [];
  const copies = [];
  let lockHeld = false;
  const fetches = [];

  const ctx = {
    console,
    Logger: { log: (...a) => ctx.__logs.push(a.join(' ')) },
    __logs: [],
    SpreadsheetApp: {
      openById: id => { if (!books[id]) throw new Error('no spreadsheet ' + id); return books[id]; },
      create: name => { const id = 'ARCH-' + Object.keys(books).length; books[id] = new Spreadsheet(id); books[id].name = name; return books[id]; },
      flush() {},
    },
    Utilities: {
      formatDate: fmtDate,
      getUuid: () => 'aaaaaaaa-bbbb-cccc-dddd-' + Math.random().toString(16).slice(2, 14),
      base64Encode: b => Buffer.from(b).toString('base64'),
    },
    LockService: { getScriptLock: () => ({ tryLock: () => { if (lockHeld) return false; lockHeld = true; return true; }, releaseLock: () => { lockHeld = false; } }) },
    CacheService: {
      getScriptCache: () => ({
        get: k => (k in cache ? cache[k] : null),
        put: (k, v) => { if (Buffer.byteLength(v) > 100000) throw new Error('cache value too large'); cache[k] = v; },
        putAll: o => Object.keys(o).forEach(k => { if (Buffer.byteLength(o[k]) > 100000) throw new Error('cache value too large: ' + k); cache[k] = o[k]; }),
        getAll: ks => { const o = {}; ks.forEach(k => { if (k in cache) o[k] = cache[k]; }); return o; },
        remove: k => delete cache[k],
      }),
    },
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => (k in props ? props[k] : null), setProperty: (k, v) => (props[k] = String(v)) }) },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: s => ({ content: s, setMimeType() { return this; } }) },
    Session: { getEffectiveUser: () => ({ getEmail: () => 'owner@example.test' }) },
    MailApp: { sendEmail: (to, subj, body) => mails.push({ to, subj, body }) },
    DriveApp: {
      getFoldersByName: () => ({ hasNext: () => false }),
      createFolder: n => ({ name: n, getFiles: () => ({ hasNext: () => false }) }),
      getFileById: () => ({ makeCopy: name => copies.push(name) }),
    },
    // LINE ID-token check: tokens of the form "good:<sub>:<name>:<aud>" verify, anything else fails
    UrlFetchApp: {
      fetch: (url, opt) => {
        fetches.push({ url, opt });
        const t = String((opt && opt.payload && opt.payload.id_token) || '').split(':');
        const okTok = t[0] === 'good';
        const body = okTok ? { sub: t[1], name: t[2], aud: t[3], exp: Math.floor(Date.now() / 1000) + 600 } : { error: 'invalid_request' };
        return { getResponseCode: () => (okTok ? 200 : 400), getContentText: () => JSON.stringify(body) };
      },
    },
    ScriptApp: {
      getScriptId: () => scriptId,
      getProjectTriggers: () => triggers.slice(),
      deleteTrigger: t => triggers.splice(triggers.indexOf(t), 1),
      newTrigger: fn => {
        const b = { timeBased: () => b, atHour: () => b, everyDays: () => b, everyHours: () => b, inTimezone: () => b, create: () => { triggers.push({ getHandlerFunction: () => fn }); } };
        return b;
      },
    },
  };
  vm.createContext(ctx);
  // expose top-level declarations on the context object
  const code = code0 + '\n;globalThis.__api = { ' + [
    'setup', 'setupV2', 'doGet', 'doPost', 'nightlyMaintenance', 'hourlyHealthCheck', 'archiveNow', 'rebuildDailyStatsAll',
    'readInventory_', 'getSS_', 'storeOpenState_', 'readHours_', 'ymdOffset_', 'bkk_', 'envName_', 'sheetId_',
  ].join(', ') + ' };';
  vm.runInContext(code, ctx, { filename: 'Code.gs' });
  const api = ctx.__api;
  const call = (method, payload) => {
    const res = method === 'GET' ? api.doGet({ parameter: payload }) : api.doPost({ postData: { contents: JSON.stringify(payload) } });
    return JSON.parse(res.content);
  };
  return { ctx, api, books, main, props, cache, mails, fetches, triggers, copies, prodSsId, get: p => call('GET', p), post: p => call('POST', p) };
}

module.exports = { createEnv };
