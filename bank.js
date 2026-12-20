// Bank account details and statement import. Everything stays in the local database.
// Only the last 4 digits of the account number are kept.
import { inflateRawSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { db, getSettings, setSettings } from './db.js';

for (const c of ['stmt_key TEXT', 'stmt_balance REAL']) { try { db.exec(`ALTER TABLE bank_txns ADD COLUMN ${c}`); } catch { /* already there */ } }

export const CATEGORIES = ['COD remittance', 'Supplier payout', 'Gateway payout', 'Owner capital', 'Refund received', 'Ads', 'Supplier', 'Courier', 'Tools', 'Salary', 'Withdrawal', 'Other'];

// ---------- Account details ----------
const kvGet = k => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value || '';
const kvSet = (k, v) => db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v));
export const getAccount = () => { try { return JSON.parse(kvGet('bank_account') || '{}'); } catch { return {}; } };

export function saveAccount(a) {
  const text = (v, n = 60) => String(v || '').trim().slice(0, n);
  const ifsc = text(a.ifsc, 11).toUpperCase();
  if (ifsc && !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) throw new Error('IFSC should be 11 characters, like HDFC0001234.');
  const digits = String(a.number || '').replace(/\D/g, '');
  kvSet('bank_account', JSON.stringify({ bank: text(a.bank), holder: text(a.holder), type: text(a.type, 20), ifsc, last4: digits.slice(-4) }));
}

// Latest closing balance printed on an imported statement, next to what the dashboard adds up to
export function bankStatus() {
  const dash = getSettings().opening_balance + db.prepare("SELECT COALESCE(SUM(CASE WHEN type='in' THEN amount ELSE -amount END),0) b FROM bank_txns").get().b;
  // Statements list newest or oldest first, so the last line of the latest day is the one whose balance no other line that day starts from
  const last = db.prepare('SELECT day FROM bank_txns WHERE stmt_balance IS NOT NULL ORDER BY day DESC LIMIT 1').get();
  let statement = null;
  if (last) {
    const rows = db.prepare('SELECT type, amount, stmt_balance b FROM bank_txns WHERE day=? AND stmt_balance IS NOT NULL').all(last.day);
    const startsFrom = rows.map(r => r.type === 'in' ? r.b - r.amount : r.b + r.amount);
    const end = rows.find(r => !startsFrom.some(s => Math.abs(s - r.b) < 0.005)) || rows[0];
    const upTo = db.prepare("SELECT COALESCE(SUM(CASE WHEN type='in' THEN amount ELSE -amount END),0) b FROM bank_txns WHERE day <= ?").get(last.day).b;
    statement = { day: last.day, balance: end.b, dashboard: getSettings().opening_balance + upTo };
  }
  return { account: getAccount(), balance: dash, statement, categories: CATEGORIES };
}

export function matchBalance() {
  const { statement } = bankStatus();
  if (!statement) throw new Error('Upload a statement with a balance column first.');
  setSettings({ opening_balance: (getSettings().opening_balance + statement.balance - statement.dashboard).toFixed(2) });
}

// ---------- Reading the file ----------
const unxml = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n)).replace(/&amp;/g, '&');

function unzip(buf) {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('This Excel file could not be opened.');
  const files = {};
  for (let i = 0, p = buf.readUInt32LE(e + 16); i < buf.readUInt16LE(e + 10); i++) {
    const method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20), nameLen = buf.readUInt16LE(p + 28), local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    files[name] = () => { const d = buf.subarray(start, start + size); return (method === 8 ? inflateRawSync(d, { maxOutputLength: 30e6 }) : d).toString('utf8'); };
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return files;
}

function xlsxRows(buf) {
  const z = unzip(buf);
  const text = xml => unxml([...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map(m => m[1]).join(''));
  const shared = z['xl/sharedStrings.xml'] ? [...z['xl/sharedStrings.xml']().matchAll(/<si>([\s\S]*?)<\/si>/g)].map(m => text(m[1])) : [];
  const sheet = z['xl/worksheets/sheet1.xml'] || z[Object.keys(z).find(n => /^xl\/worksheets\/.*\.xml$/.test(n))];
  if (!sheet) throw new Error('No sheet found in this Excel file.');
  return [...sheet().matchAll(/<row[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)].map(r => {
    const row = [];
    for (const c of (r[1] || '').matchAll(/<c\s([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = c[1].match(/r="([A-Z]+)/)?.[1], type = c[1].match(/t="(\w+)"/)?.[1], body = c[2] || '';
      const col = ref ? [...ref].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1 : row.length;
      const v = body.match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? '';
      row[col] = type === 's' ? shared[+v] || '' : type === 'inlineStr' ? text(body) : unxml(v);
    }
    return Array.from(row, v => v ?? '');
  });
}

function textRows(s) {
  if (/<table/i.test(s)) return [...s.matchAll(/<tr[\s\S]*?<\/tr>/gi)].map(r => [...r[0].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(c => unxml(c[1].replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ')).trim()));
  const head = s.split(/\r?\n/).slice(0, 40).join('\n');
  const sep = ['\t', ';', ','].sort((a, b) => head.split(b).length - head.split(a).length)[0];
  const rows = [[]]; let cell = '', quoted = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) { if (ch === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += ch; }
    else if (ch === '"' && !cell.trim()) { quoted = true; cell = ''; }
    else if (ch === sep) { rows.at(-1).push(cell.trim()); cell = ''; }
    else if (ch === '\n') { rows.at(-1).push(cell.trim()); cell = ''; rows.push([]); }
    else if (ch !== '\r') cell += ch;
  }
  rows.at(-1).push(cell.trim());
  return rows;
}

function readRows(buf) {
  if (buf.subarray(0, 4).toString('latin1') === '%PDF') throw new Error('PDF statements cannot be read. Download the CSV or Excel (.xlsx) version from your bank.');
  if (buf.readUInt32LE(0) === 0xe011cfd0) throw new Error('This is an old or password-protected Excel file. Open it and save it as CSV or .xlsx without a password.');
  return buf.subarray(0, 2).toString('latin1') === 'PK' ? xlsxRows(buf) : textRows(buf.toString('utf8').replace(/^﻿/, ''));
}

// ---------- Understanding the columns ----------
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
export function toDay(v) {
  const s = String(v ?? '').trim();
  const make = (y, m, d) => {
    y = +y < 100 ? 2000 + +y : +y;
    const t = new Date(Date.UTC(y, m - 1, +d));
    return t.getUTCMonth() === m - 1 && t.getUTCDate() === +d ? t.toISOString().slice(0, 10) : '';
  };
  let m;
  if ((m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) return make(m[1], +m[2], m[3]);
  if ((m = s.match(/^(\d{1,2})[\/.\- ]([A-Za-z]{3})[A-Za-z]*[\/.\- ,]+(\d{2,4})/))) return make(m[3], MONTHS.indexOf(m[2].toLowerCase()) + 1, m[1]);
  if ((m = s.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2,4})/))) return make(m[3], +m[2], m[1]);   // Indian order: day first
  if (/^\d{5}(\.\d+)?$/.test(s)) return new Date(Math.round((+s - 25569) * 864e5)).toISOString().slice(0, 10);   // Excel date number
  return '';
}
const toNum = v => { const n = Number(String(v ?? '').replace(/₹|INR|Rs\.?|,|\s|(cr|dr)\.?$/gi, '')); return Number.isFinite(n) ? n : NaN; };

const COLS = {
  day: /^(txn|tran|transaction|posting|value)?\s*date$|^date/i,
  note: /narration|description|particulars|remarks|details/i,
  out: /withdrawal|debit/i,
  in: /deposit|credit/i,
  amount: /^(transaction\s*)?amount/i,
  drcr: /^(dr\s*\/?\s*cr|cr\s*\/?\s*dr|type|debit\s*\/\s*credit)/i,
  balance: /balance/i
};

export function parseStatement(buf) {
  const rows = readRows(buf);
  let cols, head = -1;
  for (let i = 0; i < Math.min(rows.length, 60) && head < 0; i++) {
    const c = {};
    (rows[i] || []).forEach((cell, j) => {
      const h = String(cell).trim();
      const key = COLS.drcr.test(h) ? 'drcr' : COLS.balance.test(h) ? 'balance' : ['day', 'note', 'amount', 'out', 'in'].find(k => COLS[k].test(h));
      if (key && c[key] === undefined) c[key] = j;
    });
    if (c.day !== undefined && ((c.out !== undefined && c.in !== undefined) || (c.amount !== undefined && c.drcr !== undefined))) { cols = c; head = i; }
  }
  if (head < 0) throw new Error('Could not find the columns. The statement needs a date column and debit and credit columns.');
  const out = [];
  for (const r of rows.slice(head + 1)) {
    const day = toDay(r[cols.day]);
    if (!day) continue;
    let type, amount;
    if (cols.out !== undefined && cols.in !== undefined) {
      const d = toNum(r[cols.out]), c = toNum(r[cols.in]);
      if (d > 0) { type = 'out'; amount = d; } else if (c > 0) { type = 'in'; amount = c; }
    } else {
      amount = Math.abs(toNum(r[cols.amount]));
      type = /^\s*c/i.test(r[cols.drcr]) ? 'in' : 'out';
    }
    if (!(amount > 0)) continue;
    const raw = cols.balance === undefined ? '' : String(r[cols.balance] ?? '');
    let balance = raw.trim() ? toNum(raw) : NaN;
    if (/dr\.?\s*$/i.test(raw)) balance = -Math.abs(balance);
    out.push({ day, type, amount, note: String(r[cols.note] ?? '').replace(/\s+/g, ' ').trim().slice(0, 160), balance: Number.isFinite(balance) ? balance : null });
  }
  if (!out.length) throw new Error('No transactions were found in this file.');
  return out;
}

export function guessCategory(type, note) {
  const has = re => re.test(note);
  if (has(/facebook|facebk|meta ?(ads|platforms)/i)) return type === 'out' ? 'Ads' : 'Refund received';
  if (has(/dropship|citymall|shipeaso/i)) return type === 'in' ? 'Supplier payout' : 'Supplier';
  if (has(/razorpay|payu|cashfree|phonepe pg|gokwik/i)) return type === 'in' ? 'Gateway payout' : 'Other';
  if (type === 'out' && has(/shopify|godaddy|google|openai|anthropic|microsoft|canva/i)) return 'Tools';
  if (type === 'out' && has(/delhivery|ekart|xpressbees|shiprocket/i)) return 'Courier';
  if (type === 'out' && has(/salary/i)) return 'Salary';
  if (type === 'out' && has(/atm|cash wdl/i)) return 'Withdrawal';
  if (has(/refund|reversal/i) && type === 'in') return 'Refund received';
  return 'Other';
}

// ---------- Matching and saving ----------
// Each statement line is new, already imported, or the same payment as an entry you (or the supplier sync) added earlier.
function plan(lines) {
  const seen = new Map(), used = new Set();
  const byKey = db.prepare('SELECT id FROM bank_txns WHERE stmt_key=?');
  const byBalance = db.prepare('SELECT id FROM bank_txns WHERE day=? AND type=? AND ABS(amount-?)<0.005 AND ABS(stmt_balance-?)<0.005');
  const near = db.prepare(`SELECT id, category FROM bank_txns WHERE stmt_key IS NULL AND type=? AND ABS(amount-?)<0.005
    AND ABS(julianday(day)-julianday(?))<=3 ORDER BY ABS(julianday(day)-julianday(?))`);
  return lines.map(l => {
    const base = [l.day, l.type, l.amount.toFixed(2), l.note, l.balance ?? ''].join('|');
    const n = seen.get(base) || 0; seen.set(base, n + 1);
    const key = createHash('sha1').update(base + '|' + n).digest('hex');
    if (byKey.get(key) || (l.balance !== null && byBalance.get(l.day, l.type, l.amount, l.balance))) return { ...l, key, state: 'imported' };
    const m = near.all(l.type, l.amount, l.day, l.day).find(r => !used.has(r.id));
    if (m) { used.add(m.id); return { ...l, key, state: 'matched', id: m.id, category: m.category }; }
    return { ...l, key, state: 'new', category: guessCategory(l.type, l.note) };
  });
}

const fromUpload = data => {
  const buf = Buffer.from(String(data || ''), 'base64');
  if (buf.length < 8) throw new Error('The file is empty.');
  if (buf.length > 8e6) throw new Error('The file is too large. Upload a shorter date range.');
  return parseStatement(buf);
};

export const previewStatement = data => ({ rows: plan(fromUpload(data)) });

export function importStatement(data, categories = {}) {
  const rows = plan(fromUpload(data));
  const add = db.prepare("INSERT INTO bank_txns(day,type,amount,category,note,source,stmt_key,stmt_balance) VALUES(?,?,?,?,?,'statement',?,?)");
  // A matched entry keeps your category and note, and takes the date the bank shows
  const link = db.prepare('UPDATE bank_txns SET stmt_key=?, stmt_balance=?, day=? WHERE id=?');
  const out = { added: 0, matched: 0, skipped: 0 };
  db.exec('BEGIN');
  try {
    for (const r of rows) {
      if (r.state === 'new') { add.run(r.day, r.type, r.amount, CATEGORIES.includes(categories[r.key]) ? categories[r.key] : r.category, r.note, r.key, r.balance); out.added++; }
      else if (r.state === 'matched') { link.run(r.key, r.balance, r.day, r.id); out.matched++; }
      else out.skipped++;
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return out;
}

// ---------- Passbook: every entry with the balance after it ----------
const signed = r => (r.type === 'in' ? r.amount : -r.amount);
const money = n => Math.round(n * 100) / 100;

export function ledger({ from = '0000-00-00', to = '9999-12-31' } = {}) {
  let bal = getSettings().opening_balance, opening = null, moneyIn = 0, moneyOut = 0;
  const rows = [];
  for (const r of db.prepare('SELECT id, day, type, amount, category, note, source FROM bank_txns ORDER BY day, id').all()) {
    if (r.day > to) break;
    if (r.day >= from) {
      opening ??= bal;
      if (r.type === 'in') moneyIn += r.amount; else moneyOut += r.amount;
    }
    bal = money(bal + signed(r));
    if (r.day >= from) rows.push({ ...r, balance: bal });
  }
  let checked = null; try { checked = JSON.parse(kvGet('bank_check') || 'null'); } catch { /* none yet */ }
  return { rows: rows.reverse(), opening: money(opening ?? bal), closing: bal, moneyIn: money(moneyIn), moneyOut: money(moneyOut), now: bankStatus().balance, checked, categories: CATEGORIES };
}

export function saveEntry(e) {
  const amount = money(Number(e.amount));
  if (!(amount > 0)) throw new Error('Enter an amount above 0.');
  if (!toDay(e.day) || !/^\d{4}-\d{2}-\d{2}$/.test(e.day)) throw new Error('Pick a date.');
  const type = e.type === 'in' ? 'in' : 'out', category = CATEGORIES.includes(e.category) ? e.category : 'Other', note = String(e.note || '').trim().slice(0, 160);
  if (e.id) db.prepare('UPDATE bank_txns SET day=?, type=?, amount=?, category=?, note=? WHERE id=?').run(e.day, type, amount, category, note, Number(e.id));
  else db.prepare("INSERT INTO bank_txns(day,type,amount,category,note,source) VALUES(?,?,?,?,?,'manual')").run(e.day, type, amount, category, note);
}

// Compare with what the bank shows today. 'start' moves the opening balance, 'adjust' adds one entry for the difference.
export function checkBalance({ actual, action, day }) {
  const real = Number(actual);
  if (actual === '' || !Number.isFinite(real)) throw new Error('Type the balance your bank shows.');
  const diff = money(real - bankStatus().balance);
  if (Math.abs(diff) >= 0.01) {
    if (action === 'start') setSettings({ opening_balance: money(getSettings().opening_balance + diff).toFixed(2) });
    else if (action === 'adjust') saveEntry({ day, type: diff > 0 ? 'in' : 'out', amount: Math.abs(diff), category: 'Other', note: 'Balance adjustment to match bank' });
    else throw new Error(`The dashboard is off by ${diff}.`);
  }
  kvSet('bank_check', JSON.stringify({ day, balance: real }));
}
