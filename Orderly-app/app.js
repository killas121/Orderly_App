/* Orderly — offline order manager (single PWA)
 * Storage: IndexedDB on the device.
 * Items: a catalog of things you sell. Orders are built by picking items + quantities.
 * Transfer: QR codes shown one at a time; the other phone photographs each. Compressed, not encrypted.
 * Backups: CSV file.
 */
'use strict';

/* ====================================================================
 * Compatibility for older iPhones (iOS 15.3 and earlier)
 * They don't support <dialog>, so every pop-up would show up stacked at the
 * bottom of the page. This gives them a small stand-in with the same behaviour.
 * ==================================================================== */
(function dialogFallback() {
  const supported = typeof HTMLDialogElement === 'function' && typeof HTMLDialogElement.prototype.showModal === 'function';
  if (supported) return;
  document.documentElement.classList.add('no-dialog');
  const stack = [];
  const backdrop = document.createElement('div');
  backdrop.className = 'dialog-backdrop';
  backdrop.hidden = true;
  document.body.appendChild(backdrop);
  const update = () => {
    stack.forEach((d, i) => { d.style.zIndex = String(1001 + i * 2); });
    backdrop.hidden = !stack.length;
    if (stack.length) backdrop.style.zIndex = String(1000 + (stack.length - 1) * 2);
    document.body.classList.toggle('dialog-lock', stack.length > 0);
  };
  document.querySelectorAll('dialog').forEach((d) => {
    Object.defineProperty(d, 'open', {
      configurable: true,
      get() { return this.hasAttribute('open'); },
      set(v) { if (v) this.setAttribute('open', ''); else this.removeAttribute('open'); },
    });
    d.returnValue = '';
    d.showModal = function () {
      if (this.hasAttribute('open')) return;
      this.setAttribute('open', '');
      stack.push(this); update();
      this.scrollTop = 0;
    };
    d.show = d.showModal;
    d.close = function (rv) {
      if (!this.hasAttribute('open')) return;
      if (rv !== undefined) this.returnValue = rv;
      this.removeAttribute('open');
      const i = stack.indexOf(this);
      if (i >= 0) stack.splice(i, 1);
      update();
      this.dispatchEvent(new Event('close'));
    };
    d.querySelectorAll('form[method="dialog"]').forEach((f) => f.addEventListener('submit', (e) => {
      setTimeout(() => { if (!e.defaultPrevented) d.close(); }, 0);
    }));
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !stack.length) return;
    const d = stack[stack.length - 1];
    const ev = new Event('cancel', { cancelable: true });
    d.dispatchEvent(ev);
    if (!ev.defaultPrevented) d.close();
  });
})();

const APP_VERSION = '1.6.0';


const DEFAULT_STATUSES = ['New', 'In progress', 'Ready', 'Completed', 'Cancelled'];
const DEFAULT_TYPES = ['Pickup', 'Delivery', 'In store', 'Custom'];
const STATUS_COLORS = ['#3b82f6', '#f59e0b', '#8b5cf6', '#10b981', '#6b7280', '#ef4444', '#14b8a6', '#ec4899', '#0ea5e9', '#84cc16'];

const THEMES = [
  { id: 'light', name: 'Light', c: ['#f4f6fb', '#ffffff', '#2563eb'] },
  { id: 'dark', name: 'Dark', c: ['#0f1217', '#1a1f28', '#60a5fa'] },
  { id: 'ocean', name: 'Ocean', c: ['#e9f5f8', '#ffffff', '#0e7490'] },
  { id: 'forest', name: 'Forest', c: ['#eef3ea', '#fbfdf9', '#2f6b3a'] },
  { id: 'sunset', name: 'Sunset', c: ['#fdf1ea', '#fffaf7', '#d9480f'] },
  { id: 'lavender', name: 'Lavender', c: ['#f4f1fb', '#ffffff', '#6d28d9'] },
  { id: 'midnight', name: 'Midnight', c: ['#0b1026', '#141b3a', '#f5b942'] },
  { id: 'contrast', name: 'High contrast', c: ['#000000', '#000000', '#ffff00'] },
];

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));
const enc = new TextEncoder();
const dec = new TextDecoder();

/* ====================================================================
 * Storage (IndexedDB)
 * v1: orders, kv   v2: + items
 * ==================================================================== */
const DB = {
  db: null,
  ready: null,
  open() {
    if (this.ready) return this.ready;
    this.ready = new Promise((resolve, reject) => {
      const req = indexedDB.open('orderly', 2);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('orders')) db.createObjectStore('orders', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
        if (!db.objectStoreNames.contains('items')) db.createObjectStore('items', { keyPath: 'id' });
      };
      req.onsuccess = () => {
        this.db = req.result;
        this.db.onversionchange = () => this.db.close();
        resolve();
      };
      req.onerror = () => reject(req.error);
    });
    return this.ready;
  },
  async _tx(store, mode, fn) {
    if (!this.db) await this.open();   // every operation waits until storage is ready
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(store, mode);
      const st = tx.objectStore(store);
      let result;
      const r = fn(st);
      if (r && 'onsuccess' in r) r.onsuccess = () => { result = r.result; };
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  },
  all(store) { return this._tx(store, 'readonly', (s) => s.getAll()); },
  put(store, rec) { return this._tx(store, 'readwrite', (s) => s.put(rec)); },
  putMany(store, list) { return this._tx(store, 'readwrite', (s) => { list.forEach((o) => s.put(o)); }); },
  clear(store) { return this._tx(store, 'readwrite', (s) => s.clear()); },
  get(key) { return this._tx('kv', 'readonly', (s) => s.get(key)); },
  set(key, val) { return this._tx('kv', 'readwrite', (s) => s.put(val, key)); },
  // kept for compatibility with older test helpers
  putOrder(o) { return this.put('orders', o); },
};

/* ====================================================================
 * App state
 * ==================================================================== */
const state = {
  orders: [],               // includes deleted "tombstones" so deletions sync
  items: [],                // the item catalog (also with tombstones)
  statuses: DEFAULT_STATUSES.slice(),
  types: DEFAULT_TYPES.slice(),
  theme: 'light',
  currency: '$',
  lastBackup: null,
  sendOrders: true,         // "What to send" choice on the Transfer tab (remembered)
  sendItems: true,
  editingId: null,
  editingItemId: null,
  draftLines: [],           // items in the order being edited
};

function uid() {
  const b = crypto.getRandomValues(new Uint8Array(12));
  return Date.now().toString(36) + '-' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}
const nowIso = () => new Date().toISOString();
const live = () => state.orders.filter((o) => !o.deleted);
const liveItems = () => state.items.filter((i) => !i.deleted);
const itemById = (id) => state.items.find((i) => i.id === id);

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d)) return '';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) + ' ' +
    d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}
function parseNum(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return isFinite(v) ? v : null;
  const s = String(v).trim().replace(/[^\d.,-]/g, '').replace(',', '.');
  if (!s) return null;
  const n = parseFloat(s);
  return isFinite(n) ? n : null;
}
function money(n) {
  if (n === null || n === undefined) return '';
  return state.currency + n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function fmtQty(q) {
  return Number.isInteger(q) ? String(q) : String(Math.round(q * 1000) / 1000);
}
function statusColor(status) {
  const i = state.statuses.indexOf(status);
  return STATUS_COLORS[(i < 0 ? state.statuses.length : i) % STATUS_COLORS.length];
}
function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), ms);
}

async function saveSettings() {
  await DB.set('settings', { statuses: state.statuses, types: state.types, theme: state.theme, currency: state.currency, lastBackup: state.lastBackup,
    sendOrders: state.sendOrders, sendItems: state.sendItems });
}

/* ---- Order lines ---- */
function lineName(l) {
  const it = l.itemId ? itemById(l.itemId) : null;
  return it && !it.deleted ? it.name : l.name;
}
function orderTotal(lines) {
  if (!lines.some((l) => l.price !== null)) return null;
  return lines.reduce((sum, l) => sum + l.qty * (l.price || 0), 0);
}
function linesText(lines, sep = ', ') {
  return lines.map((l) => `${fmtQty(l.qty)} × ${lineName(l)}`).join(sep);
}

/* ====================================================================
 * Record cleaning (used for storage, imports and transfers)
 * ==================================================================== */
const str = (v) => (v == null ? '' : String(v));
const isTrue = (v) => v === true || v === 'true' || v === '1' || v === 1;

function cleanLine(l) {
  const qty = parseNum(l && l.qty);
  return {
    itemId: str(l && l.itemId).slice(0, 100),
    name: str(l && l.name).slice(0, 300),
    qty: qty !== null && qty > 0 ? qty : 1,
    price: parseNum(l && l.price),
  };
}
function cleanOrder(o) {
  const created = str(o.createdAt) || nowIso();
  const lines = Array.isArray(o.lines) ? o.lines.map(cleanLine).filter((l) => l.name || l.itemId) : [];
  return {
    id: str(o.id) || uid(),
    name: str(o.name).slice(0, 500),
    phone: str(o.phone).slice(0, 100),
    address: str(o.address).slice(0, 2000),
    lines: lines.slice(0, 500),
    notes: str(o.notes !== undefined ? o.notes : o.details).slice(0, 20000),  // v1 orders used "details"
    type: str(o.type).slice(0, 100),
    status: str(o.status).slice(0, 100),
    createdAt: created,
    updatedAt: str(o.updatedAt) || created,
    deleted: isTrue(o.deleted),
  };
}
function cleanItem(i) {
  const created = str(i.createdAt) || nowIso();
  return {
    id: str(i.id) || uid(),
    name: str(i.name).slice(0, 300),
    price: parseNum(i.price),
    notes: str(i.notes).slice(0, 2000),
    createdAt: created,
    updatedAt: str(i.updatedAt) || created,
    deleted: isTrue(i.deleted),
  };
}

/* ====================================================================
 * Packing (compression only — no encryption)
 * Format: "ORD2" | flags(1) | body      flags bit1 = deflate-compressed
 * ==================================================================== */
const MAGIC = [0x4f, 0x52, 0x44, 0x32];          // "ORD2"
const OLD_MAGIC = [0x4f, 0x52, 0x44, 0x31];      // "ORD1" = older encrypted versions
const FLAG_DEFLATE = 2;

async function pipeBytes(bytes, transform) {
  const stream = new Blob([bytes]).stream().pipeThrough(transform);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
// Built-in compression where the phone has it (iOS 16.4+, Android), otherwise the bundled fflate library.
async function deflate(bytes) {
  if (typeof CompressionStream !== 'undefined') {
    try { return await pipeBytes(bytes, new CompressionStream('deflate-raw')); } catch (e) { /* fall through */ }
  }
  if (window.fflate) { try { return window.fflate.deflateSync(bytes, { level: 9 }); } catch (e) { /* ignore */ } }
  return null;
}
async function inflate(bytes) {
  if (typeof DecompressionStream !== 'undefined') {
    try { return await pipeBytes(bytes, new DecompressionStream('deflate-raw')); } catch (e) { /* fall through */ }
  }
  if (window.fflate) return window.fflate.inflateSync(bytes);
  throw new Error('This phone could not unpack the data. Please update Orderly.');
}
const startsWith = (bytes, sig) => bytes && bytes.length >= sig.length && sig.every((b, i) => bytes[i] === b);

async function pack(plainBytes) {
  let flags = 0, body = plainBytes;
  const packed = await deflate(plainBytes);
  if (packed && packed.length < plainBytes.length) { body = packed; flags |= FLAG_DEFLATE; }
  const out = new Uint8Array(5 + body.length);
  out.set(MAGIC, 0); out[4] = flags; out.set(body, 5);
  return out;
}
async function unpack(bytes) {
  if (startsWith(bytes, OLD_MAGIC)) throw new Error('These codes come from an older version of Orderly. Update Orderly on the other phone (open it once while online), then try again.');
  if (!startsWith(bytes, MAGIC)) throw new Error('This is not Orderly data.');
  const body = bytes.slice(5);
  return (bytes[4] & FLAG_DEFLATE) ? inflate(body) : body;
}

function b64urlEncode(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(str) {
  const s = str.replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '');
  const bin = atob(s + '==='.slice((s.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/* ====================================================================
 * Data packages (what gets sent / backed up) and merging
 * ==================================================================== */
/** What to put in a transfer. Leaving a part out sends an empty list and marks it as not included. */
function buildPackage(what = { orders: true, items: true }) {
  return {
    app: 'orderly', v: 2, sentAt: nowIso(), statuses: state.statuses, types: state.types,
    includes: { orders: !!what.orders, items: !!what.items },
    orders: what.orders ? state.orders : [],
    items: what.items ? state.items : [],
  };
}
/** Which parts a received package carries. Older packages (and CSV files) say nothing, so go by what's in them. */
function packageParts(pkg) {
  if (pkg.includes && typeof pkg.includes === 'object') return { orders: !!pkg.includes.orders, items: !!pkg.includes.items };
  return { orders: Array.isArray(pkg.orders) && pkg.orders.length > 0, items: Array.isArray(pkg.items) && pkg.items.length > 0 };
}

function mergeList(current, incoming, replace) {
  if (replace) return { list: incoming.slice(), toWrite: incoming, added: incoming.filter((r) => !r.deleted).length, updated: 0, unchanged: 0 };
  const byId = new Map(current.map((r) => [r.id, r]));
  const toWrite = [];
  let added = 0, updated = 0, unchanged = 0;
  for (const r of incoming) {
    const cur = byId.get(r.id);
    if (!cur) { byId.set(r.id, r); toWrite.push(r); if (!r.deleted) added++; }
    else if (r.updatedAt > cur.updatedAt) { byId.set(r.id, r); toWrite.push(r); updated++; }
    else unchanged++;
  }
  return { list: Array.from(byId.values()), toWrite, added, updated, unchanged };
}

/** Merge incoming orders + items. Newest edit wins; deletions carry over. */
async function applyIncoming(pkg, replace) {
  const parts = packageParts(pkg);
  const inOrders = (pkg.orders || []).map(cleanOrder);
  const inItems = (pkg.items || []).map(cleanItem);
  // "Replace" only replaces the parts that were actually sent — never wipe orders when only items arrived.
  const mi = mergeList(state.items, inItems, replace && parts.items);
  const mo = mergeList(state.orders, inOrders, replace && parts.orders);
  if (replace && parts.items) await DB.clear('items');
  if (replace && parts.orders) await DB.clear('orders');
  if (mi.toWrite.length) await DB.putMany('items', mi.toWrite);
  if (mo.toWrite.length) await DB.putMany('orders', mo.toWrite);
  state.items = mi.list;
  state.orders = mo.list;
  // Bring in any statuses/types the other phone uses
  let changed = false;
  for (const s of (pkg.statuses || [])) if (s && !state.statuses.includes(s)) { state.statuses.push(String(s)); changed = true; }
  for (const t of (pkg.types || [])) if (t && !state.types.includes(t)) { state.types.push(String(t)); changed = true; }
  if (changed) await saveSettings();
  renderAll();
  return { added: mo.added, updated: mo.updated, unchanged: mo.unchanged, itemsAdded: mi.added, itemsUpdated: mi.updated };
}

/* ====================================================================
 * CSV — one file holds both orders and items (column "record")
 * ==================================================================== */
const CSV_COLS = ['record', 'id', 'customer_name', 'phone', 'address', 'items', 'total', 'notes', 'type', 'status',
  'item_name', 'price', 'items_json', 'created_at', 'updated_at', 'deleted'];
function csvCell(v) {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d/.test(s)) s = "'" + s;   // stop spreadsheets running formulas
  return /[",\r\n]/.test(s) || /^\s|\s$/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function toCsv(orders, items) {
  const rows = [CSV_COLS.join(',')];
  const num = (n) => (n === null || n === undefined ? '' : String(Math.round(n * 100) / 100));
  for (const o of orders) {
    const lines = o.lines.map((l) => ({ ...l, name: lineName(l) }));
    rows.push(CSV_COLS.map((c) => ({
      record: 'order', id: o.id, customer_name: o.name, phone: o.phone, address: o.address,
      items: linesText(lines, '; '), total: num(orderTotal(lines)), notes: o.notes, type: o.type, status: o.status,
      items_json: lines.length ? JSON.stringify(lines) : '', created_at: o.createdAt, updated_at: o.updatedAt, deleted: o.deleted ? 'true' : '',
    }[c] ?? '')).map(csvCell).join(','));
  }
  for (const i of items) {
    rows.push(CSV_COLS.map((c) => ({
      record: 'item', id: i.id, item_name: i.name, price: num(i.price), notes: i.notes,
      created_at: i.createdAt, updated_at: i.updatedAt, deleted: i.deleted ? 'true' : '',
    }[c] ?? '')).map(csvCell).join(','));
  }
  return rows.join('\r\n') + '\r\n';
}
function parseCsv(text) {
  text = text.replace(/^\uFEFF/, '');
  const rows = []; let row = []; let cell = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}
/** Reads an Orderly CSV (or a simple spreadsheet CSV). Returns { orders, items }. */
function csvToRecords(text) {
  const rows = parseCsv(text);
  if (!rows.length) return { orders: [], items: [] };
  const head = rows[0].map((h) => h.trim().toLowerCase().replace(/[\s-]+/g, '_'));
  const idx = (...names) => { for (const n of names) { const i = head.indexOf(n); if (i >= 0) return i; } return -1; };
  const col = {
    record: idx('record', 'record_type'), id: idx('id', 'order_id'),
    name: idx('customer_name', 'name', 'customer'), phone: idx('phone', 'phone_number', 'telephone'),
    address: idx('address', 'customer_address'), items: idx('items', 'order_items'), itemsJson: idx('items_json'),
    notes: idx('notes', 'details', 'order_details'), type: idx('type', 'order_type'), status: idx('status', 'order_status'),
    itemName: idx('item_name', 'item'), price: idx('price', 'unit_price'),
    createdAt: idx('created_at', 'created', 'date'), updatedAt: idx('updated_at', 'updated'), deleted: idx('deleted'),
  };
  const get = (r, k) => {
    if (col[k] < 0) return '';
    const v = r[col[k]] ?? '';
    return v.startsWith("'") && /^'[=+\-@\t\r]/.test(v) ? v.slice(1) : v;
  };
  const isoOrEmpty = (v) => (v && !isNaN(new Date(v)) ? new Date(v).toISOString() : '');
  const items = [], orders = [];
  // items first, so orders can refer to them by name
  for (const r of rows.slice(1)) {
    if (get(r, 'record').toLowerCase() !== 'item') continue;
    items.push(cleanItem({ id: get(r, 'id'), name: get(r, 'itemName') || get(r, 'name'), price: get(r, 'price'), notes: get(r, 'notes'),
      createdAt: isoOrEmpty(get(r, 'createdAt')), updatedAt: get(r, 'updatedAt'), deleted: get(r, 'deleted') }));
  }
  const byName = new Map();
  for (const i of liveItems().concat(items.filter((x) => !x.deleted))) byName.set(i.name.trim().toLowerCase(), i);
  const findOrMakeItem = (name, price) => {
    const k = name.trim().toLowerCase();
    if (byName.has(k)) return byName.get(k);
    const it = cleanItem({ name: name.trim(), price });
    items.push(it); byName.set(k, it);
    return it;
  };
  for (const r of rows.slice(1)) {
    const kind = get(r, 'record').toLowerCase();
    if (kind && kind !== 'order') continue;
    if (col.name < 0) throw new Error('The CSV needs a "customer_name" (or "name") column.');
    let lines = [];
    const json = get(r, 'itemsJson');
    if (json) { try { lines = JSON.parse(json); } catch (e) { lines = []; } }
    if (!lines.length && get(r, 'items')) {
      // Readable form: "2 x Chocolate cake; 1 × Tray"
      for (const part of get(r, 'items').split(/[;\n]+/)) {
        const p = part.trim();
        if (!p) continue;
        const m = /^([\d.,]+)\s*[x×*]\s*(.+)$/i.exec(p) || /^(.+?)\s*[x×*]\s*([\d.,]+)$/i.exec(p);
        let qty = 1, name = p;
        if (m) { if (/^[\d.,]+$/.test(m[1])) { qty = parseNum(m[1]) || 1; name = m[2]; } else { name = m[1]; qty = parseNum(m[2]) || 1; } }
        const it = findOrMakeItem(name, null);
        lines.push({ itemId: it.id, name: it.name, qty, price: it.price });
      }
    }
    orders.push(cleanOrder({
      id: get(r, 'id'), name: get(r, 'name'), phone: get(r, 'phone'), address: get(r, 'address'), lines,
      notes: get(r, 'notes'), type: get(r, 'type'), status: get(r, 'status'),
      createdAt: isoOrEmpty(get(r, 'createdAt')), updatedAt: get(r, 'updatedAt'), deleted: get(r, 'deleted'),
    }));
  }
  return { orders, items };
}

const OLD_BACKUP_HEADER = 'ORDERLY-ENCRYPTED-CSV-1';

/* ====================================================================
 * QR transfer
 * Frame text: OQ1:<session>:<index>:<total>:<base64url chunk>
 * ==================================================================== */
function makeFrames(bytes, chunkSize) {
  const payload = b64urlEncode(bytes);
  const sid = b64urlEncode(crypto.getRandomValues(new Uint8Array(4))).slice(0, 6);
  const n = Math.max(1, Math.ceil(payload.length / chunkSize));
  const frames = [];
  for (let i = 0; i < n; i++) frames.push(`OQ1:${sid}:${i + 1}:${n}:${payload.slice(i * chunkSize, (i + 1) * chunkSize)}`);
  return frames;
}
const FRAME_RE = /^OQ1:([A-Za-z0-9_-]{4,10}):(\d{1,5}):(\d{1,5}):([A-Za-z0-9_-]*)$/;
function parseFrame(text) {
  const m = FRAME_RE.exec(text || '');
  if (!m) return null;
  const i = +m[2], n = +m[3];
  if (n < 1 || i < 1 || i > n) return null;
  return { sid: m[1], i, n, data: m[4] };
}
class FrameCollector {
  constructor() { this.reset(); }
  reset() { this.sid = null; this.n = 0; this.parts = new Map(); }
  add(text) {
    const f = parseFrame(text);
    if (!f) return { ok: false };
    if (f.sid !== this.sid || f.n !== this.n) { this.sid = f.sid; this.n = f.n; this.parts = new Map(); }
    const isNew = !this.parts.has(f.i);
    this.parts.set(f.i, f.data);
    return { ok: true, isNew, got: this.parts.size, total: this.n, index: f.i };
  }
  get complete() { return this.n > 0 && this.parts.size === this.n; }
  assemble() {
    let s = '';
    for (let i = 1; i <= this.n; i++) s += this.parts.get(i);
    return b64urlDecode(s);
  }
}

function drawQr(canvas, text, cssSize, ecc = 'L') {
  const qr = qrcode(0, ecc);
  qr.addData(text, 'Byte');
  qr.make();
  const count = qr.getModuleCount();
  const quiet = 4;
  const total = count + quiet * 2;
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const scale = Math.max(1, Math.floor((cssSize * dpr) / total));
  const px = total * scale;
  canvas.width = px; canvas.height = px;
  canvas.style.width = Math.round(px / dpr) + 'px';
  canvas.style.height = Math.round(px / dpr) + 'px';
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, px, px);
  ctx.fillStyle = '#000';
  for (let r = 0; r < count; r++)
    for (let c = 0; c < count; c++)
      if (qr.isDark(r, c)) ctx.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
  return count;
}

/* ---- Sender: shows one code at a time; the other phone photographs each one ---- */
const sender = { frames: [], idx: 0, chunk: 800, packed: null, wakeLock: null };

async function openSender() {
  const what = { orders: $('#sendOrders').checked, items: $('#sendItems').checked };
  if (!what.orders && !what.items) { toast('Tick Orders, Items, or both.'); return; }
  const no = live().length, ni = liveItems().length;
  if ((!what.orders || !state.orders.length) && (!what.items || !state.items.length)) {
    toast(what.orders && what.items ? 'There is nothing to send yet.' : `You have no ${what.orders ? 'orders' : 'items'} to send yet.`);
    return;
  }
  try {
    sender.packed = await pack(enc.encode(JSON.stringify(buildPackage(what))));
  } catch (e) { toast(e.message); return; }
  $('#sendSummary').textContent = 'Sending: ' + [
    what.orders ? `${no} order${no === 1 ? '' : 's'}` : '',
    what.items ? `${ni} item${ni === 1 ? '' : 's'}` : '',
  ].filter(Boolean).join(' + ');
  buildSenderFrames();
  $('#sendDialog').showModal();
  try { if ('wakeLock' in navigator) sender.wakeLock = await navigator.wakeLock.request('screen'); } catch (e) { /* optional */ }
}
function buildSenderFrames() {
  sender.frames = makeFrames(sender.packed, sender.chunk);
  sender.idx = 0;
  $$('[data-density]').forEach((b) => b.classList.toggle('primary', +b.dataset.density === sender.chunk));
  showSenderFrame();
}
function senderSize() { return Math.min(window.innerWidth - 60, window.innerHeight - 330, 480); }
function showSenderFrame() {
  const n = sender.frames.length;
  drawQr($('#sendCanvas'), sender.frames[sender.idx], Math.max(220, senderSize()));
  $('#sendStatus').textContent = n === 1 ? 'Only 1 code — one photo is enough' : `Code ${sender.idx + 1} of ${n}`;
  $('#prevBtn').disabled = n === 1;
  $('#nextBtn').disabled = n === 1;
  $('#nextBtn').textContent = sender.idx === n - 1 && n > 1 ? 'Back to code 1 ▶' : 'Next code ▶';
}
function stepSender(d) {
  if (!sender.frames.length) return;
  sender.idx = (sender.idx + d + sender.frames.length) % sender.frames.length;
  showSenderFrame();
}
function closeSender() {
  if (sender.wakeLock) { sender.wakeLock.release().catch(() => {}); sender.wakeLock = null; }
  if ($('#sendDialog').open) $('#sendDialog').close();
}

/* ---- Receiver: photos only ----
 * Uses <input type="file" capture>, which opens the phone's normal camera.
 * No live camera, no camera permission — works the same on iPhone and Android.
 */
const scanner = { collector: new FrameCollector() };

function openReceiver() {
  scanner.collector.reset();
  updateScanUi(null);
  $('#scanDialog').showModal();
}

function loadImageEl(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { resolve({ src: img, w: img.naturalWidth, h: img.naturalHeight, done: () => URL.revokeObjectURL(url) }); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not open that photo.')); };
    img.src = url;
  });
}
async function decodeQrFromFile(file) {
  // <img> applies the photo's rotation (EXIF) the same way on iPhone and Android.
  const im = await loadImageEl(file);
  try {
    const c = document.createElement('canvas');
    const ctx = c.getContext('2d', { willReadFrequently: true });
    const sizes = [1600, 1000, 2400];
    for (const maxDim of sizes) {
      const k = Math.min(1, maxDim / Math.max(im.w, im.h));
      const w = Math.max(1, Math.round(im.w * k)), h = Math.max(1, Math.round(im.h * k));
      c.width = w; c.height = h;
      ctx.drawImage(im.src, 0, 0, w, h);
      const data = ctx.getImageData(0, 0, w, h);
      const code = jsQR(data.data, w, h, { inversionAttempts: 'attemptBoth' });
      if (code && code.data) return code.data;
      if (k === 1 && maxDim >= Math.max(im.w, im.h)) break;
    }
    return null;
  } finally { im.done(); }
}
async function handlePhotoFiles(files) {
  if (!files || !files.length) return;
  const list = Array.from(files);
  let none = 0, notOurs = 0;
  $('#scanStatus').textContent = `Reading ${list.length === 1 ? 'photo' : list.length + ' photos'}…`;
  for (const f of list) {
    let text = null;
    try { text = await decodeQrFromFile(f); } catch (e) { text = null; }
    if (!text) { none++; continue; }
    if (!parseFrame(text)) { notOurs++; continue; }
    if (handleScanText(text)) return;   // all codes in — import started
  }
  const c = scanner.collector;
  updateScanUi(c.n ? { got: c.parts.size, total: c.n } : null);
  const parts = [];
  if (none) parts.push(list.length === 1 ? 'No code found in that photo. Get a little closer, hold steady, and make sure the whole code is in the picture.' : `${none} photo${none === 1 ? '' : 's'} had no readable code.`);
  if (notOurs) parts.push('That code isn’t from Orderly’s “Show codes” screen.');
  if (parts.length) toast(parts.join(' '), 4500);
}

/** Returns true when all codes are in and the import has started. */
function handleScanText(text) {
  const r = scanner.collector.add(text);
  if (!r.ok) return false;
  if (r.isNew && navigator.vibrate) navigator.vibrate(15);
  updateScanUi(r);
  if (scanner.collector.complete) {
    const bytes = scanner.collector.assemble();
    $('#scanDialog').close();
    receiveBytes(bytes, 'the other phone');
    return true;
  }
  return false;
}
function updateScanUi(r) {
  const dots = $('#scanDots');
  if (!r) {
    $('#scanStatus').textContent = 'Take a photo of the first code.';
    $('#scanBar').style.width = '0%'; dots.innerHTML = ''; $('#scanMissing').textContent = '';
    return;
  }
  $('#scanStatus').textContent = `Got ${r.got} of ${r.total} codes` + (r.got < r.total ? ' — ask them to tap Next code, then take another photo' : '');
  $('#scanBar').style.width = Math.round((100 * r.got) / r.total) + '%';
  if (dots.children.length !== r.total) dots.innerHTML = r.total <= 200 ? '<i></i>'.repeat(r.total) : '';
  if (dots.children.length) scanner.collector.parts.forEach((_, i) => dots.children[i - 1] && dots.children[i - 1].classList.add('got'));
  const missing = [];
  for (let i = 1; i <= r.total; i++) if (!scanner.collector.parts.has(i)) missing.push(i);
  $('#scanMissing').textContent = missing.length && missing.length <= 30 && r.got > 0 ? `Still needed: code ${missing.join(', ')}` : '';
}

/* ---- Common receive flow (QR or file) ---- */
async function confirmAndApply(pkg, source) {
  const parts = packageParts(pkg);
  const n = (pkg.orders || []).filter((o) => !isTrue(o.deleted)).length;
  const ni = (pkg.items || []).filter((i) => !isTrue(i.deleted)).length;
  const plural = (k, word) => `${k} ${word}${k === 1 ? '' : 's'}`;
  const got = [parts.orders ? plural(n, 'order') : '', parts.items ? plural(ni, 'item') : ''].filter(Boolean).join(' and ') || 'nothing';
  const mine = [parts.orders ? plural(live().length, 'order') : '', parts.items ? plural(liveItems().length, 'item') : ''].filter(Boolean).join(' and ');
  const have = (parts.orders && live().length) || (parts.items && liveItems().length);
  const what = parts.orders && parts.items ? 'everything' : parts.orders ? 'all my orders' : 'my item list';
  const res = await ask({
    title: `Received ${got}`,
    message: `From ${source}.\n\n` +
      (!parts.orders ? 'Only items were sent — your orders stay as they are.\n\n' : '') +
      (!parts.items ? 'Only orders were sent — your item list stays as it is.\n\n' : '') +
      (have
        ? `They'll be merged with what's on this phone (${mine}). If the same one is on both phones, the most recently edited version is kept.`
        : `They'll be added to this phone.`),
    checkbox: have ? `Replace ${what} instead (deletes mine first)` : null,
    okText: 'Import',
  });
  if (!res) { toast('Import cancelled.'); return; }
  if (res.checked) {
    const sure = await ask({ title: `Replace ${what}?`, message: `This deletes ${mine} on this phone and keeps only what you received.`, okText: 'Replace', danger: true });
    if (!sure) { toast('Import cancelled.'); return; }
  }
  const r = await applyIncoming(pkg, res.checked);
  requestPersistence();
  const msg = [];
  if (parts.orders) msg.push(res.checked ? `${r.added} orders now on this phone` : `Orders: ${r.added} new, ${r.updated} updated`);
  if (parts.items) msg.push(res.checked ? `${r.itemsAdded} items now on this phone` : `Items: ${r.itemsAdded} new, ${r.itemsUpdated} updated`);
  toast((res.checked ? 'Replaced. ' : '') + msg.join('. ') + '.', 4500);
}
async function receiveBytes(bytes, source) {
  try {
    const pkg = JSON.parse(dec.decode(await unpack(bytes)));
    if (pkg.app !== 'orderly' || !Array.isArray(pkg.orders)) throw new Error('This is not Orderly data.');
    await confirmAndApply(pkg, source);
  } catch (e) { await ask({ title: 'Could not import', message: e.message || String(e), cancelText: null }); }
}

/* ====================================================================
 * Files: export / import
 * ==================================================================== */
async function shareOrDownload(filename, text, mime) {
  const blob = new Blob([text], { type: mime });
  const file = new File([blob], filename, { type: mime });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: filename }); return true; }
    catch (e) { if (e && e.name === 'AbortError') return false; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  return true;
}
const today = () => new Date().toISOString().slice(0, 10);

async function exportBackup() {
  if (!live().length && !liveItems().length) { toast('There is nothing to back up yet.'); return; }
  const ok = await shareOrDownload(`orderly-backup-${today()}.csv`, '\uFEFF' + toCsv(live(), liveItems()), 'text/csv');
  if (ok) { state.lastBackup = nowIso(); await saveSettings(); renderBackupInfo(); toast('Backup saved.'); }
}
async function importFile(file) {
  try {
    const text = await file.text();
    const trimmed = text.replace(/^\uFEFF/, '').trimStart();
    if (trimmed.startsWith(OLD_BACKUP_HEADER)) throw new Error('This backup was made by an older version of Orderly that encrypted backups, and this version no longer opens those files.');
    const recs = csvToRecords(text);
    const source = `file “${file.name}”`;
    if (!recs.orders.length && !recs.items.length) throw new Error('No orders or items found in that file.');
    await confirmAndApply(recs, source);
  } catch (e) { await ask({ title: 'Could not import', message: e.message || String(e), cancelText: null }); }
}

/* ====================================================================
 * Ask dialog (alert / confirm / prompt in one)
 * ==================================================================== */
function ask({ title, message = '', input = null, checkbox = null, okText = 'OK', cancelText = 'Cancel', danger = false }) {
  return new Promise((resolve) => {
    const d = $('#askDialog');
    $('#askTitle').textContent = title;
    $('#askMessage').textContent = message;
    const inp = $('#askInput');
    inp.hidden = !input; inp.value = '';
    if (input) { inp.type = input.type || 'text'; inp.placeholder = input.placeholder || ''; }
    $('#askCheckWrap').hidden = !checkbox; $('#askCheck').checked = false;
    $('#askCheckText').textContent = checkbox || '';
    $('#askOk').textContent = okText;
    $('#askOk').className = 'btn ' + (danger ? 'danger' : 'primary');
    $('#askCancel').hidden = cancelText === null;
    $('#askCancel').textContent = cancelText || '';
    let done = false;
    const finish = (val) => { if (done) return; done = true; cleanup(); if (d.open) d.close(); resolve(val); };
    const onSubmit = (e) => { e.preventDefault(); finish(input || checkbox ? { value: inp.value, checked: $('#askCheck').checked } : true); };
    const onCancel = () => finish(cancelText === null ? true : null);
    // A late "close" signal from a previous pop-up can arrive after this one has opened — ignore it.
    const onClose = () => { if (d.open) return; finish(cancelText === null ? true : null); };
    function cleanup() {
      $('#askForm').removeEventListener('submit', onSubmit);
      $('#askCancel').removeEventListener('click', onCancel);
      d.removeEventListener('close', onClose);
    }
    $('#askForm').addEventListener('submit', onSubmit);
    $('#askCancel').addEventListener('click', onCancel);
    d.addEventListener('close', onClose);
    d.showModal();
    if (input) setTimeout(() => inp.focus(), 50);
  });
}

/* ====================================================================
 * Rendering — orders
 * ==================================================================== */
function fillSelect(sel, values, current, allLabel) {
  const opts = values.slice();
  if (current && !opts.includes(current)) opts.push(current);
  sel.innerHTML = (allLabel ? `<option value="">${escapeHtml(allLabel)}</option>` : '') +
    opts.map((v) => `<option value="${escapeHtml(v)}"${v === current ? ' selected' : ''}>${escapeHtml(v)}</option>`).join('');
}

function renderFilters() {
  fillSelect($('#filterStatus'), state.statuses, $('#filterStatus').value, 'All statuses');
  fillSelect($('#filterType'), state.types, $('#filterType').value, 'All types');
}

function filteredOrders() {
  const q = $('#search').value.trim().toLowerCase();
  const qDigits = q.replace(/\D/g, '');
  const fs = $('#filterStatus').value, ft = $('#filterType').value;
  const list = live().filter((o) => {
    if (fs && o.status !== fs) return false;
    if (ft && o.type !== ft) return false;
    if (!q) return true;
    const hay = `${o.name}\n${o.phone}\n${o.address}\n${o.lines.map(lineName).join('\n')}\n${o.notes}\n${o.type}\n${o.status}`.toLowerCase();
    if (q.split(/\s+/).every((w) => hay.includes(w))) return true;
    return qDigits.length >= 3 && o.phone.replace(/\D/g, '').includes(qDigits);
  });
  const sort = $('#sortBy').value;
  const cmp = {
    updated: (a, b) => b.updatedAt.localeCompare(a.updatedAt),
    newest: (a, b) => b.createdAt.localeCompare(a.createdAt),
    oldest: (a, b) => a.createdAt.localeCompare(b.createdAt),
    name: (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
    status: (a, b) => (state.statuses.indexOf(a.status) - state.statuses.indexOf(b.status)) || b.updatedAt.localeCompare(a.updatedAt),
  }[sort];
  return list.sort(cmp);
}

function renderOrders() {
  const list = filteredOrders();
  const total = live().length;
  $('#orderCount').textContent = total ? (list.length === total ? `${total} order${total === 1 ? '' : 's'}` : `Showing ${list.length} of ${total} orders`) : '';
  $('#emptyState').hidden = list.length > 0;
  $('#emptyText').innerHTML = total ? 'No orders match your search.'
    : (liveItems().length ? 'No orders yet.<br>Tap <b>+</b> to add your first order.' : 'No orders yet.<br>Start by adding the things you sell in the <b>Items</b> tab,<br>then tap <b>+</b> here to make an order.');
  $('#orderList').innerHTML = list.map((o) => {
    const color = statusColor(o.status);
    const statusOpts = state.statuses.includes(o.status) || !o.status ? state.statuses : state.statuses.concat([o.status]);
    const telHref = o.phone.replace(/[^\d+*#]/g, '');
    const tot = orderTotal(o.lines);
    const itemsHtml = o.lines.map((l) => `<b>${escapeHtml(fmtQty(l.qty))}×</b> ${escapeHtml(lineName(l))}`).join(' · ');
    return `<li class="order-card" data-id="${escapeHtml(o.id)}" style="--c:${color}">
      <div class="row1">
        <div class="name">${escapeHtml(o.name) || '<span class="muted">(no name)</span>'}</div>
        <select class="status-select" data-id="${escapeHtml(o.id)}" aria-label="Status">
          ${statusOpts.map((s) => `<option${s === o.status ? ' selected' : ''}>${escapeHtml(s)}</option>`).join('')}
        </select>
      </div>
      <div class="meta">${escapeHtml(o.type || 'No type')} · ${escapeHtml(fmtDate(o.createdAt))}${tot !== null ? ` · <span class="total">${escapeHtml(money(tot))}${o.lines.some((l) => l.price === null) ? '+' : ''}</span>` : ''}</div>
      ${itemsHtml ? `<div class="items-sum">${itemsHtml}</div>` : ''}
      ${o.notes ? `<div class="notes">${escapeHtml(o.notes)}</div>` : ''}
      ${o.phone || o.address ? `<div class="contact">${o.phone ? `<a href="tel:${escapeHtml(telHref)}">📞 ${escapeHtml(o.phone)}</a>` : ''}${o.phone && o.address ? ' · ' : ''}${o.address ? '📍 ' + escapeHtml(o.address) : ''}</div>` : ''}
    </li>`;
  }).join('');
}

function renderCustomers() {
  const seen = new Map();
  for (const o of live().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
    const k = o.name.trim().toLowerCase();
    if (k && !seen.has(k)) seen.set(k, o);
  }
  $('#customerList').innerHTML = Array.from(seen.values()).map((o) => `<option value="${escapeHtml(o.name)}">`).join('');
  return seen;
}

/* ====================================================================
 * Rendering — items
 * ==================================================================== */
function itemUsage() {
  const use = new Map();
  for (const o of live()) for (const l of o.lines) if (l.itemId) use.set(l.itemId, (use.get(l.itemId) || 0) + 1);
  return use;
}
function sortedItems(q) {
  q = (q || '').trim().toLowerCase();
  return liveItems()
    .filter((i) => !q || q.split(/\s+/).every((w) => `${i.name}\n${i.notes}`.toLowerCase().includes(w)))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }));
}
function renderItems() {
  const list = sortedItems($('#itemSearch').value);
  const total = liveItems().length;
  const use = itemUsage();
  $('#itemCount').textContent = total ? (list.length === total ? `${total} item${total === 1 ? '' : 's'}` : `Showing ${list.length} of ${total} items`) : '';
  $('#itemsEmpty').hidden = list.length > 0;
  $('#itemsEmptyText').innerHTML = total ? 'No items match your search.' : 'No items yet.<br>Tap <b>+</b> to add the things you sell.<br>Orders are made by picking from this list.';
  $('#itemList').innerHTML = list.map((i) => {
    const n = use.get(i.id) || 0;
    return `<li class="order-card item-card" data-item-id="${escapeHtml(i.id)}">
      <div class="row1"><div class="name">${escapeHtml(i.name)}</div>${i.price !== null ? `<div class="price">${escapeHtml(money(i.price))}</div>` : ''}</div>
      ${i.notes ? `<div class="details">${escapeHtml(i.notes)}</div>` : ''}
      <div class="meta">${n ? `In ${n} order${n === 1 ? '' : 's'}` : 'Not in any orders yet'}</div>
    </li>`;
  }).join('');
}

/* ====================================================================
 * Rendering — settings, all
 * ==================================================================== */
function renderThemes() {
  $('#themes').innerHTML = THEMES.map((t) => `
    <div class="theme-swatch${t.id === state.theme ? ' selected' : ''}" data-theme-id="${t.id}" style="background:${t.c[0]};color:${t.id === 'dark' || t.id === 'midnight' || t.id === 'contrast' ? '#fff' : '#222'}">
      <div class="dots">${t.c.map((c) => `<i style="background:${c}"></i>`).join('')}</div>${escapeHtml(t.name)}
    </div>`).join('');
}
function applyTheme(id) {
  state.theme = id;
  document.documentElement.setAttribute('data-theme', id);
  try { localStorage.setItem('orderly-theme', id); } catch (e) { /* ignore */ }
  const surface = getComputedStyle(document.documentElement).getPropertyValue('--surface').trim();
  document.querySelector('meta[name="theme-color"]').setAttribute('content', surface || '#ffffff');
}

function renderChips(el, list, kind) {
  el.innerHTML = list.map((v, i) => `<span class="chip"${kind === 'status' ? ` style="border-left:4px solid ${STATUS_COLORS[i % STATUS_COLORS.length]}"` : ''}>${escapeHtml(v)}<button aria-label="Remove ${escapeHtml(v)}" data-kind="${kind}" data-i="${i}">×</button></span>`).join('');
}
function renderSettings() {
  renderThemes();
  renderChips($('#statusChips'), state.statuses, 'status');
  renderChips($('#typeChips'), state.types, 'type');
  if (document.activeElement !== $('#currency')) $('#currency').value = state.currency;
  renderStorageInfo();
}
async function renderStorageInfo() {
  let text = `${live().length} orders and ${liveItems().length} items stored on this phone.`;
  try {
    if (navigator.storage && navigator.storage.persisted) {
      const p = await navigator.storage.persisted();
      text += p ? ' Storage is protected from automatic clearing.' : ' Make regular backups — the phone may clear app data if it runs very low on space.';
    }
    if (navigator.storage && navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      if (est.usage != null) text += ` Using ${(est.usage / 1024 / 1024).toFixed(1)} MB.`;
    }
  } catch (e) { /* ignore */ }
  $('#storageInfo').textContent = text;
}
function renderSendChoice() {
  const no = live().length, ni = liveItems().length;
  $('#sendOrders').checked = state.sendOrders;
  $('#sendItems').checked = state.sendItems;
  $('#sendOrdersCount').textContent = `(${no})`;
  $('#sendItemsCount').textContent = `(${ni})`;
  let hint = '';
  if (!state.sendOrders && !state.sendItems) hint = 'Tick at least one.';
  else if (state.sendOrders && !state.sendItems) hint = 'Orders still show their item names on the other phone, but its Items list won’t change.';
  else if (!state.sendOrders && state.sendItems) hint = 'Only your item list is sent. The other phone’s orders won’t change.';
  $('#sendChoiceHint').textContent = hint;
  $('#sendBtn').disabled = !state.sendOrders && !state.sendItems;
}
function renderBackupInfo() {
  if (!state.lastBackup) { $('#backupInfo').textContent = 'No backup made yet. Back up regularly and keep the file somewhere safe.'; return; }
  const days = Math.floor((Date.now() - new Date(state.lastBackup)) / 86400000);
  $('#backupInfo').textContent = 'Last backup: ' + (days <= 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`) + '.';
}
function renderAll() {
  renderFilters();
  renderOrders();
  renderItems();
  renderCustomers();
  renderSettings();
  renderBackupInfo();
  renderSendChoice();
}

/* ====================================================================
 * Order editor (with item lines)
 * ==================================================================== */
function openEditor(id) {
  const o = id ? state.orders.find((x) => x.id === id) : null;
  state.editingId = o ? o.id : null;
  state.draftLines = o ? o.lines.map((l) => ({ ...l })) : [];
  $('#orderDialogTitle').textContent = o ? 'Edit order' : 'New order';
  $('#fName').value = o ? o.name : '';
  $('#fPhone').value = o ? o.phone : '';
  $('#fAddress').value = o ? o.address : '';
  $('#fNotes').value = o ? o.notes : '';
  fillSelect($('#fType'), state.types, o ? o.type : state.types[0] || '');
  fillSelect($('#fStatus'), state.statuses, o ? o.status : state.statuses[0] || '');
  $('#deleteOrderBtn').hidden = !o;
  $('#orderMeta').textContent = o ? `Created ${fmtDate(o.createdAt)} · last changed ${fmtDate(o.updatedAt)}` : '';
  renderCustomers();
  renderLines();
  $('#orderDialog').showModal();
  if (!o) setTimeout(() => $('#fName').focus(), 60);
}

function renderLines() {
  $('#lineList').innerHTML = state.draftLines.map((l, i) => {
    const it = l.itemId ? itemById(l.itemId) : null;
    const removed = !it || it.deleted;
    const sub = [l.price !== null ? `${money(l.price)} each` : '', removed ? 'no longer in your item list' : ''].filter(Boolean).join(' · ');
    return `<div class="line" data-i="${i}">
      <div class="line-name">${escapeHtml(lineName(l))}${sub ? `<span class="sub">${escapeHtml(sub)}</span>` : ''}</div>
      <div class="qty">
        <button type="button" data-act="dec" aria-label="One less">−</button>
        <input type="number" inputmode="decimal" min="0" step="any" value="${escapeHtml(fmtQty(l.qty))}" aria-label="Quantity of ${escapeHtml(lineName(l))}">
        <button type="button" data-act="inc" aria-label="One more">+</button>
      </div>
      <button type="button" class="line-del" data-act="del" aria-label="Remove ${escapeHtml(lineName(l))}">×</button>
    </div>`;
  }).join('');
  renderDraftTotal();
}
function renderDraftTotal() {
  const tot = orderTotal(state.draftLines);
  const qty = state.draftLines.reduce((s, l) => s + (l.qty > 0 ? l.qty : 0), 0);
  const el = $('#orderTotal');
  el.hidden = !state.draftLines.length;
  const unpriced = tot !== null && state.draftLines.some((l) => l.price === null);
  el.textContent = `${state.draftLines.length} item${state.draftLines.length === 1 ? '' : 's'} · qty ${fmtQty(qty)}` +
    (tot !== null ? ` · ${money(tot)}${unpriced ? ' + unpriced items' : ''}` : '');
}
function addItemToDraft(item, qty = 1) {
  const existing = state.draftLines.find((l) => l.itemId === item.id);
  if (existing) existing.qty = Math.round((existing.qty + qty) * 1000) / 1000;
  else state.draftLines.push({ itemId: item.id, name: item.name, qty, price: item.price });
  renderLines();
}

async function saveEditor() {
  const name = $('#fName').value.trim();
  if (!name) { toast('Please enter the customer name.'); $('#fName').focus(); return false; }
  // read any quantity still being typed
  $$('#lineList .line').forEach((row) => {
    const l = state.draftLines[+row.dataset.i];
    if (l) l.qty = parseNum(row.querySelector('input').value) ?? 0;
  });
  if (!state.draftLines.length) { toast('Add at least one item to the order.'); return false; }
  const bad = state.draftLines.find((l) => !(l.qty > 0));
  if (bad) { toast(`Enter a quantity for ${lineName(bad)}.`); return false; }
  const lines = state.draftLines.map((l) => cleanLine({ ...l, name: lineName(l) }));
  const data = {
    name, phone: $('#fPhone').value.trim(), address: $('#fAddress').value.trim(), notes: $('#fNotes').value.trim(),
    lines, type: $('#fType').value, status: $('#fStatus').value,
  };
  let o;
  if (state.editingId) {
    o = state.orders.find((x) => x.id === state.editingId);
    Object.assign(o, data, { updatedAt: nowIso() });
  } else {
    const t = nowIso();
    o = { id: uid(), ...data, createdAt: t, updatedAt: t, deleted: false };
    state.orders.push(o);
  }
  await DB.put('orders', o);
  requestPersistence();
  renderAll();
  toast(state.editingId ? 'Order saved.' : 'Order added.');
  return true;
}
async function deleteEditing() {
  const o = state.orders.find((x) => x.id === state.editingId);
  if (!o) return;
  const ok = await ask({ title: 'Delete order?', message: `Delete the order for ${o.name}? This can't be undone.`, okText: 'Delete', danger: true });
  if (!ok) { $('#orderDialog').showModal(); return; }
  // Keep a "tombstone" (no personal data) so the deletion carries over when syncing.
  Object.assign(o, { name: '', phone: '', address: '', notes: '', lines: [], deleted: true, updatedAt: nowIso() });
  await DB.put('orders', o);
  renderAll();
  toast('Order deleted.');
}

/* ---- Item picker (inside the order editor) ---- */
function openPicker() {
  $('#pickerSearch').value = '';
  renderPicker();
  $('#pickerDialog').showModal();
}
function renderPicker() {
  const list = sortedItems($('#pickerSearch').value);
  const inOrder = new Map(state.draftLines.map((l) => [l.itemId, l.qty]));
  if (!liveItems().length) {
    $('#pickerList').innerHTML = `<li class="none">You haven't made any items yet.<br>Tap <b>＋ New item</b> to create one — it will be saved in your Items list.</li>`;
    return;
  }
  if (!list.length) { $('#pickerList').innerHTML = '<li class="none">No items match your search.</li>'; return; }
  $('#pickerList').innerHTML = list.map((i) => {
    const q = inOrder.get(i.id);
    return `<li data-item-id="${escapeHtml(i.id)}" class="${q ? 'in-order' : ''}">
      <div class="info"><b>${escapeHtml(i.name)}</b><span>${escapeHtml([i.price !== null ? money(i.price) : '', i.notes].filter(Boolean).join(' · '))}</span></div>
      ${q ? `<span class="badge">×${escapeHtml(fmtQty(q))}</span>` : ''}<span class="plus">+</span>
    </li>`;
  }).join('');
}

/* ====================================================================
 * Item editor
 * ==================================================================== */
let itemSavedCallback = null;
function openItemEditor(id, onSaved = null) {
  const it = id ? itemById(id) : null;
  state.editingItemId = it ? it.id : null;
  itemSavedCallback = onSaved;
  $('#itemDialogTitle').textContent = it ? 'Edit item' : 'New item';
  $('#iName').value = it ? it.name : '';
  $('#iPrice').value = it && it.price !== null ? String(it.price) : '';
  $('#iNotes').value = it ? it.notes : '';
  $('#deleteItemBtn').hidden = !it;
  const n = it ? (itemUsage().get(it.id) || 0) : 0;
  $('#itemMeta').textContent = it ? `Used in ${n} order${n === 1 ? '' : 's'}. Changing the price only affects new orders.` : '';
  $('#itemDialog').showModal();
  if (!it) setTimeout(() => $('#iName').focus(), 60);
}
async function saveItemEditor() {
  const name = $('#iName').value.trim();
  if (!name) { toast('Please enter the item name.'); $('#iName').focus(); return null; }
  const dup = liveItems().find((i) => i.id !== state.editingItemId && i.name.trim().toLowerCase() === name.toLowerCase());
  if (dup) { toast('You already have an item with that name.'); $('#iName').focus(); return null; }
  const priceText = $('#iPrice').value.trim();
  const price = parseNum(priceText);
  if (priceText && (price === null || price < 0)) { toast('Price must be a number, like 4.50'); $('#iPrice').focus(); return null; }
  const data = { name, price, notes: $('#iNotes').value.trim() };
  let it;
  if (state.editingItemId) {
    it = itemById(state.editingItemId);
    Object.assign(it, data, { updatedAt: nowIso() });
  } else {
    const t = nowIso();
    it = { id: uid(), ...data, createdAt: t, updatedAt: t, deleted: false };
    state.items.push(it);
  }
  await DB.put('items', it);
  requestPersistence();
  renderAll();
  toast(state.editingItemId ? 'Item saved.' : 'Item added.');
  return it;
}
async function deleteEditingItem() {
  const it = itemById(state.editingItemId);
  if (!it) return;
  const n = itemUsage().get(it.id) || 0;
  const ok = await ask({ title: `Delete “${it.name}”?`, message: n ? `It's used in ${n} order${n === 1 ? '' : 's'}. Those orders keep it, but it won't be offered for new orders.` : 'It will be removed from your item list.', okText: 'Delete', danger: true });
  if (!ok) { $('#itemDialog').showModal(); return; }
  Object.assign(it, { deleted: true, updatedAt: nowIso() });
  await DB.put('items', it);
  renderAll();
  if ($('#pickerDialog').open) renderPicker();
  toast('Item deleted.');
}

/* ====================================================================
 * Persistence + install
 * ==================================================================== */
let persistAsked = false;
async function requestPersistence() {
  if (persistAsked) return;
  persistAsked = true;
  try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch (e) { /* ignore */ }
  renderStorageInfo();
}

let deferredInstall = null;
const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
const isIos = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function setupInstall() {
  const btn = $('#installBtn');
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferredInstall = e; if (!isStandalone()) btn.hidden = false; });
  window.addEventListener('appinstalled', () => { btn.hidden = true; deferredInstall = null; toast('Orderly installed.'); });
  if (!isStandalone() && isIos()) btn.hidden = false;
  btn.addEventListener('click', async () => {
    if (deferredInstall) {
      deferredInstall.prompt();
      try { await deferredInstall.userChoice; } catch (e) { /* ignore */ }
      deferredInstall = null; btn.hidden = true;
    } else {
      $('#installDialog').showModal();
    }
  });
}

function showAppQr() {
  const url = new URL('./', location.href).href;
  $('#appUrl').textContent = url;
  if (!/^https:\/\//.test(url)) $('#appUrl').textContent += ' — note: this needs to be an https:// address for others to install it.';
  drawQr($('#appQrCanvas'), url, Math.min(window.innerWidth - 80, 300), 'M');
  $('#appQrDialog').showModal();
}

/* ====================================================================
 * Wire up
 * ==================================================================== */
const VIEWS = ['orders', 'items', 'transfer', 'settings'];
let currentView = 'orders';
function showView(name) {
  const from = VIEWS.indexOf(currentView), to = VIEWS.indexOf(name);
  currentView = name;
  $$('.tabbar button').forEach((x) => x.classList.toggle('active', x.dataset.view === name));
  $('#addBtn').hidden = name !== 'orders';
  $('#addItemBtn').hidden = name !== 'items';
  $$('.view').forEach((v) => {
    const on = v.id === 'view-' + name;
    v.classList.toggle('active', on);
    v.classList.remove('from-right', 'from-left');
    v.style.transform = '';
    if (on && from !== to && from >= 0) { void v.offsetWidth; v.classList.add(to > from ? 'from-right' : 'from-left'); }
  });
  window.scrollTo(0, 0);
  if (name === 'settings') renderStorageInfo();
}

function bindEvents() {
  $$('.tabbar button').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));

  // Orders list
  $('#search').addEventListener('input', renderOrders);
  $('#filterStatus').addEventListener('change', renderOrders);
  $('#filterType').addEventListener('change', renderOrders);
  $('#sortBy').addEventListener('change', renderOrders);
  $('#addBtn').addEventListener('click', () => openEditor(null));

  $('#orderList').addEventListener('click', (e) => {
    if (e.target.closest('select, a')) return;
    const card = e.target.closest('.order-card');
    if (card) openEditor(card.dataset.id);
  });
  $('#orderList').addEventListener('change', async (e) => {
    const sel = e.target.closest('.status-select');
    if (!sel) return;
    const o = state.orders.find((x) => x.id === sel.dataset.id);
    if (!o) return;
    o.status = sel.value; o.updatedAt = nowIso();
    await DB.put('orders', o);
    renderOrders();
    toast(`${o.name}: ${o.status}`);
  });

  // Order editor
  $('#orderForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      if (await saveEditor()) $('#orderDialog').close();
    } catch (err) {
      $('#orderDialog').close();
      await ask({ title: 'Could not save', message: 'The order could not be saved on this phone.\n\n' + (err && err.message ? err.message : String(err)), cancelText: null });
    }
  });
  $('#cancelOrderBtn').addEventListener('click', () => $('#orderDialog').close());
  $('#deleteOrderBtn').addEventListener('click', () => { $('#orderDialog').close(); deleteEditing(); });
  $('#fName').addEventListener('change', () => {
    // Fill in phone/address for a returning customer
    const match = renderCustomers().get($('#fName').value.trim().toLowerCase());
    if (match && !state.editingId) {
      if (!$('#fPhone').value) $('#fPhone').value = match.phone;
      if (!$('#fAddress').value) $('#fAddress').value = match.address;
    }
  });
  $('#addLineBtn').addEventListener('click', openPicker);
  $('#lineList').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const i = +btn.closest('.line').dataset.i;
    const l = state.draftLines[i];
    if (!l) return;
    const typed = parseNum(btn.closest('.line').querySelector('input').value);
    if (typed !== null) l.qty = typed;
    if (btn.dataset.act === 'inc') l.qty = Math.round(((l.qty > 0 ? l.qty : 0) + 1) * 1000) / 1000;
    if (btn.dataset.act === 'dec') l.qty = Math.max(1, Math.round((l.qty - 1) * 1000) / 1000);
    if (btn.dataset.act === 'del') state.draftLines.splice(i, 1);
    renderLines();
  });
  $('#lineList').addEventListener('input', (e) => {
    const inp = e.target.closest('.line input');
    if (!inp) return;
    const l = state.draftLines[+inp.closest('.line').dataset.i];
    if (l) { const v = parseNum(inp.value); l.qty = v === null ? 0 : v; renderDraftTotal(); }
  });

  // Item picker
  $('#pickerSearch').addEventListener('input', renderPicker);
  $('#pickerList').addEventListener('click', (e) => {
    const li = e.target.closest('li[data-item-id]');
    if (!li) return;
    const it = itemById(li.dataset.itemId);
    if (!it) return;
    addItemToDraft(it, 1);
    renderPicker();
    if (navigator.vibrate) navigator.vibrate(10);
  });
  $('#pickerDoneBtn').addEventListener('click', () => $('#pickerDialog').close());
  $('#pickerNewBtn').addEventListener('click', () => {
    openItemEditor(null, (it) => { addItemToDraft(it, 1); renderPicker(); });
  });

  // Items tab
  $('#itemSearch').addEventListener('input', renderItems);
  $('#addItemBtn').addEventListener('click', () => openItemEditor(null));
  $('#itemList').addEventListener('click', (e) => {
    const card = e.target.closest('[data-item-id]');
    if (card) openItemEditor(card.dataset.itemId);
  });
  $('#itemForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const it = await saveItemEditor();
      if (it) {
        $('#itemDialog').close();
        if (itemSavedCallback) { const cb = itemSavedCallback; itemSavedCallback = null; cb(it); }
      }
    } catch (err) {
      $('#itemDialog').close();
      await ask({ title: 'Could not save', message: 'The item could not be saved.\n\n' + (err && err.message ? err.message : String(err)), cancelText: null });
    }
  });
  $('#cancelItemBtn').addEventListener('click', () => { itemSavedCallback = null; $('#itemDialog').close(); });
  $('#deleteItemBtn').addEventListener('click', () => { $('#itemDialog').close(); deleteEditingItem(); });

  // Transfer
  $('#sendBtn').addEventListener('click', openSender);
  ['#sendOrders', '#sendItems'].forEach((sel) => $(sel).addEventListener('change', async () => {
    state.sendOrders = $('#sendOrders').checked;
    state.sendItems = $('#sendItems').checked;
    renderSendChoice();
    await saveSettings();
  }));
  $('#closeSendBtn').addEventListener('click', closeSender);
  $('#sendDialog').addEventListener('close', closeSender);
  $('#prevBtn').addEventListener('click', () => stepSender(-1));
  $('#nextBtn').addEventListener('click', () => stepSender(1));
  $('#sendCanvas').addEventListener('click', () => stepSender(1));   // tapping the code also moves on
  $$('[data-density]').forEach((b) => b.addEventListener('click', () => { sender.chunk = +b.dataset.density; buildSenderFrames(); }));

  $('#receivePhotoBtn').addEventListener('click', openReceiver);
  $('#cancelScanBtn').addEventListener('click', () => $('#scanDialog').close());
  $('#takePhotoBtn').addEventListener('click', () => $('#photoInput').click());
  $('#choosePhotosBtn').addEventListener('click', () => $('#photoPick').click());
  ['#photoInput', '#photoPick'].forEach((sel) => $(sel).addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    await handlePhotoFiles(files);
  }));

  $('#exportCsvBtn').addEventListener('click', exportBackup);
  $('#importBtn').addEventListener('click', () => $('#importFile').click());
  $('#importFile').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (f) importFile(f);
  });
  $('#shareAppBtn').addEventListener('click', showAppQr);

  // Settings
  $('#themes').addEventListener('click', async (e) => {
    const sw = e.target.closest('.theme-swatch');
    if (!sw) return;
    applyTheme(sw.dataset.themeId);
    renderThemes();
    await saveSettings();
  });
  $('#currency').addEventListener('change', async () => {
    state.currency = $('#currency').value.trim();
    await saveSettings();
    renderAll();
    toast('Currency updated.');
  });
  const addListValue = async (inputSel, list) => {
    const v = $(inputSel).value.trim();
    if (!v) return;
    if (list.some((x) => x.toLowerCase() === v.toLowerCase())) { toast('Already in the list.'); return; }
    list.push(v); $(inputSel).value = '';
    await saveSettings(); renderAll();
  };
  $('#addStatusBtn').addEventListener('click', () => addListValue('#newStatus', state.statuses));
  $('#addTypeBtn').addEventListener('click', () => addListValue('#newType', state.types));
  $('#newStatus').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addListValue('#newStatus', state.statuses); } });
  $('#newType').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addListValue('#newType', state.types); } });
  ['#statusChips', '#typeChips'].forEach((sel) => $(sel).addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-kind]');
    if (!b) return;
    const list = b.dataset.kind === 'status' ? state.statuses : state.types;
    if (list.length <= 1) { toast('Keep at least one.'); return; }
    const v = list[+b.dataset.i];
    const inUse = live().filter((o) => (b.dataset.kind === 'status' ? o.status : o.type) === v).length;
    if (inUse) {
      const ok = await ask({ title: `Remove “${v}”?`, message: `${inUse} order${inUse === 1 ? '' : 's'} still use it. They'll keep it, but it won't be offered for new orders.`, okText: 'Remove' });
      if (!ok) return;
    }
    list.splice(+b.dataset.i, 1);
    await saveSettings(); renderAll();
  }));
  $('#wipeBtn').addEventListener('click', async () => {
    const res = await ask({ title: 'Delete all orders?', message: `This permanently deletes all ${live().length} orders on this phone. Your item list is kept. Make a backup first if you might need them.\n\nType DELETE to confirm.`, input: { type: 'text', placeholder: 'DELETE' }, okText: 'Delete all', danger: true });
    if (!res || res.value.trim().toUpperCase() !== 'DELETE') { if (res) toast('Not deleted — you must type DELETE.'); return; }
    await DB.clear('orders'); state.orders = []; renderAll(); toast('All orders deleted.');
  });
  $('#howInstallBtn').addEventListener('click', () => $('#installDialog').showModal());
  $$('[data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));
}

/* Swipe left / right anywhere on the page to move between Orders, Items, Transfer and Settings. */
function setupSwipe() {
  const area = document.querySelector('main');
  let sx = 0, sy = 0, st = 0, tracking = false, horizontal = null, view = null;
  const anyDialogOpen = () => !!document.querySelector('dialog[open]');
  const reset = () => { if (view) { view.style.transition = ''; view.style.transform = ''; } tracking = false; horizontal = null; view = null; };
  area.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1 || anyDialogOpen()) { tracking = false; return; }
    if (e.target.closest('input, textarea, select, .no-swipe')) { tracking = false; return; }
    const p = e.touches[0];
    if (p.clientX < 12 || p.clientX > window.innerWidth - 12) { tracking = false; return; }   // leave screen edges to the phone
    sx = p.clientX; sy = p.clientY; st = Date.now(); tracking = true; horizontal = null;
    view = document.querySelector('.view.active');
  }, { passive: true });
  area.addEventListener('touchmove', (e) => {
    if (!tracking) return;
    const p = e.touches[0];
    const dx = p.clientX - sx, dy = p.clientY - sy;
    if (horizontal === null && (Math.abs(dx) > 10 || Math.abs(dy) > 10)) horizontal = Math.abs(dx) > Math.abs(dy) * 1.3;
    if (horizontal === false) { reset(); return; }
    if (horizontal && view) {
      const i = VIEWS.indexOf(currentView);
      const edge = (dx > 0 && i === 0) || (dx < 0 && i === VIEWS.length - 1);
      view.style.transition = 'none';
      view.style.transform = `translateX(${dx * (edge ? 0.12 : 0.35)}px)`;   // follow the finger a little
    }
  }, { passive: true });
  const end = (e) => {
    if (!tracking) return;
    const p = e.changedTouches[0];
    const dx = p.clientX - sx, dy = p.clientY - sy, dt = Date.now() - st;
    const wasHorizontal = horizontal;
    reset();
    if (!wasHorizontal || Math.abs(dx) < 55 || Math.abs(dx) < Math.abs(dy) * 1.3 || dt > 800) return;
    const i = VIEWS.indexOf(currentView);
    const j = dx < 0 ? i + 1 : i - 1;
    if (j < 0 || j >= VIEWS.length) return;
    showView(VIEWS[j]);
  };
  area.addEventListener('touchend', end, { passive: true });
  area.addEventListener('touchcancel', reset, { passive: true });
}

async function init() {
  DB.open().catch(() => { /* reported below */ });
  $('#appVersion').textContent = APP_VERSION;
  if (document.documentElement.classList.contains('no-dialog')) $('#compatNote').textContent = ' (older-iPhone mode)';
  bindEvents();
  setupSwipe();
  setupInstall();
  try {
    await DB.open();
    const s = await DB.get('settings');
    if (s) {
      if (Array.isArray(s.statuses) && s.statuses.length) state.statuses = s.statuses;
      if (Array.isArray(s.types) && s.types.length) state.types = s.types;
      if (s.theme) state.theme = s.theme;
      if (typeof s.currency === 'string') state.currency = s.currency;
      state.lastBackup = s.lastBackup || null;
      if (typeof s.sendOrders === 'boolean') state.sendOrders = s.sendOrders;
      if (typeof s.sendItems === 'boolean') state.sendItems = s.sendItems;
    } else {
      try { state.theme = localStorage.getItem('orderly-theme') || 'light'; } catch (e) { /* ignore */ }
    }
    state.items = (await DB.all('items')).map(cleanItem);
    state.orders = (await DB.all('orders')).map(cleanOrder);   // also upgrades v1 orders ("details" → notes)
  } catch (e) {
    await ask({ title: 'Storage problem', message: 'Orderly could not open its storage on this phone. If you are in a private/incognito tab, open it normally.\n\n' + (e && e.message ? e.message : ''), cancelText: null });
  }
  applyTheme(state.theme);
  renderAll();
  if (state.orders.length || state.items.length) requestPersistence();

  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(() => { /* offline install not available here */ });
  }
}

// Exposed for testing/debugging only
window.Orderly = { state, pack, unpack, makeFrames, FrameCollector, toCsv, csvToRecords, parseCsv, applyIncoming,
  b64urlEncode, b64urlDecode, buildPackage, drawQr, DB, cleanOrder, cleanItem, decodeQrFromFile, scanner, pack, unpack, showView, sender, packageParts };

init();
