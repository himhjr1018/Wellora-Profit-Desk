import { createHash } from 'node:crypto';
import { db, todayIST, getSettings, setSettings, istDay } from './db.js';
import { loadGroups, has, scopeFor } from './scope.js';
const groupCostRto = title => { const g = loadGroups().products.find(p => has(title, p.titles)); return { cost: g?.cost ?? null, rto: g?.rto ?? null }; };

// Reads the payout CSV that Dropship India gives you: a table of orders, then a "PAYOUT CALCULATION BREAKDOWN".
// Orders it reports as RTO or delivered are marked that way in the dashboard, and the payout lands in the supplier wallet.

function parseCsv(text) {
  text = text.replace(/^﻿/, '');
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"' && text[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; }
    else cur += c;
  }
  row.push(cur); rows.push(row);
  return rows;
}
const num = v => { const n = parseFloat(String(v ?? '').replace(/[^0-9.\-]/g, '')); return Number.isFinite(n) ? n : 0; };
// "13-11-2026 07:36:10" (India time) -> ISO timestamp
const when = s => { const m = String(s || '').trim().match(/^(\d{2})-(\d{2})-(\d{4})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?$/); return m ? `${m[3]}-${m[2]}-${m[1]}T${m[4] || '00'}:${m[5] || '00'}:${m[6] || '00'}+05:30` : ''; };

export function mapStatus(s) {
  const t = String(s || '').toLowerCase().trim();
  if (/\b(rto|rvp)\b|return/.test(t)) return 'rto';
  if (/\bdelivered\b/.test(t) && !/not\s+delivered|undelivered/.test(t)) return 'delivered';   // "Out For Delivery" and "Undelivered" are not delivered
  if (/cancel/.test(t)) return 'cancelled';
  return null;   // anything else (in transit, out for delivery, picked up...) is only recorded, never used to change an order
}

export function parseSupplierCsv(text) {
  const rows = parseCsv(text);
  const hi = rows.findIndex(r => r.some(c => /^order id$/i.test(c.trim())) && r.some(c => /^order name$/i.test(c.trim())));
  if (hi < 0) return { error: 'This does not look like the supplier payout file: no "Order id" and "Order name" columns found.' };
  const head = rows[hi].map(c => c.trim().toLowerCase());
  const col = name => head.indexOf(name);
  const C = { id: col('order id'), name: col('order name'), created: col('order creation date'), sdate: col('status date'), qty: col('quantity'), product: col('product name'),
    sku: col('sku'), status: col('order status'), amount: col('order amount'), cod: col('cod charges'), margin: col('ds margin'), rto: col('rto penalty'), rvp: col('rvp penalty'),
    customer: col('customer name'), city: col('city'), state: col('state'), pin: col('pin code') };
  const orders = []; let i = hi + 1;
  for (; i < rows.length; i++) {
    const r = rows[i];
    if (r.every(c => !c.trim()) || String(r[0]).trim().startsWith('***')) break;
    const g = k => (C[k] >= 0 ? String(r[C[k]] ?? '').trim() : '');
    if (!g('name')) continue;
    orders.push({ supplier_order_id: g('id'), order_name: g('name'), created_at: when(g('created')), status_date: when(g('sdate')), qty: Math.max(1, num(g('qty'))), product: g('product'), sku: g('sku'),
      status: g('status'), amount: num(g('amount')), cod_charges: num(g('cod')), ds_margin: num(g('margin')), rto_penalty: num(g('rto')), rvp_penalty: num(g('rvp')),
      customer: g('customer'), city: g('city'), state: g('state'), pin: g('pin') });
  }
  // the breakdown block: "label,value" lines
  const sum = { base: 0, hold_current: 0, hold_prev: 0, hold_diff: 0, extra_hold: 0, final: 0 }, seen = {};
  const set = (key, v) => { if (!(key in seen)) { sum[key] = v; seen[key] = true; } };
  for (; i < rows.length; i++) {
    const label = String(rows[i][0] || '').trim().toLowerCase(), val = rows[i][1];
    if (!label || val === undefined || String(val).trim() === '') continue;
    if (label.includes('base payout')) set('base', num(val));
    else if (label.includes('current open orders hold')) set('hold_current', num(val));
    else if (label.includes('previous wallet hold')) set('hold_prev', num(val));
    else if (label.includes('hold amount difference')) set('hold_diff', num(val));
    else if (label.includes('extra hold')) set('extra_hold', num(val));
    else if (label.includes('final adjusted payout')) set('final', num(val));
  }
  if (!('final' in seen)) return { error: 'The payout breakdown ("Final Adjusted Payout") was not found in this file.' };
  return { orders, summary: sum };
}

// Delivered COD orders pay you your margin minus the COD charge; delivered prepaid orders cost you the supplier price
// (you were paid directly); returns cost the RTO (and RVP) penalty.
export function statementTotals(orders) {
  const t = { delivered: 0, rto: 0, codCredit: 0, prepaidCost: 0, rtoFees: 0 };
  for (const o of orders) {
    const st = mapStatus(o.status);
    if (st === 'delivered') { t.delivered++; if (o.cod_charges > 0) t.codCredit += o.ds_margin - o.cod_charges; else t.prepaidCost += o.amount - o.ds_margin; }
    else if (st === 'rto') { t.rto++; t.rtoFees += (o.rto_penalty || 0) + (o.rvp_penalty || 0); }
  }
  return t;
}

export function importSupplierCsv(text, fileName = '') {
  const parsed = parseSupplierCsv(text);
  if (parsed.error) return { ok: false, error: parsed.error };
  const hash = createHash('sha1').update(text).digest('hex');
  if (db.prepare('SELECT 1 FROM supplier_statements WHERE hash = ?').get(hash)) return { ok: true, duplicate: true, message: 'This exact file was already imported, so nothing changed.' };

  const dm = String(fileName).match(/(\d{2})-(\d{2})-(\d{4})/);
  const date = dm ? `${dm[3]}-${dm[2]}-${dm[1]}` : todayIST();
  const s = parsed.summary;
  const result = { ok: true, duplicate: false, orders: parsed.orders.length, byStatus: {}, marked: { rto: 0, delivered: 0, cancelled: 0 }, alreadyCorrect: 0, notFound: [], unknownStatuses: [] };

  db.exec('BEGIN');
  try {
    const st = db.prepare('INSERT INTO supplier_statements(hash,name,date,base,hold_current,hold_prev,hold_diff,extra_hold,final,orders,created) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(hash, fileName || 'payout.csv', date, s.base, s.hold_current, s.hold_prev, s.hold_diff, s.extra_hold, s.final, parsed.orders.length, new Date().toISOString());
    const sid = Number(st.lastInsertRowid); result.statementId = sid;
    const up = db.prepare(`INSERT OR REPLACE INTO supplier_orders(order_name,supplier_order_id,created_at,status_date,qty,product,sku,status,amount,cod_charges,ds_margin,rto_penalty,rvp_penalty,customer,city,state,pin,statement_id)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const find = db.prepare("SELECT id, status FROM orders WHERE name = ? AND source = 'shopify'");
    const setStatus = db.prepare('UPDATE orders SET status = ?, manual = 1 WHERE id = ?');   // manual = 1 so the next Shopify sync does not overwrite it
    for (const o of parsed.orders) {
      up.run(o.order_name, o.supplier_order_id, o.created_at, o.status_date, o.qty, o.product, o.sku, o.status, o.amount, o.cod_charges, o.ds_margin, o.rto_penalty, o.rvp_penalty, o.customer, o.city, o.state, o.pin, sid);
      result.byStatus[o.status || 'unknown'] = (result.byStatus[o.status || 'unknown'] || 0) + 1;
      const mapped = mapStatus(o.status);
      const ord = find.get(o.order_name);
      if (!ord) { result.notFound.push(o.order_name); continue; }
      if (!mapped) { if (!result.unknownStatuses.includes(o.status)) result.unknownStatuses.push(o.status); continue; }
      if (ord.status === mapped) { result.alreadyCorrect++; continue; }
      setStatus.run(mapped, ord.id); result.marked[mapped]++;
    }
    // what this payout settled
    const t = statementTotals(parsed.orders);
    db.prepare('UPDATE supplier_statements SET delivered_n=?, rto_n=?, cod_credit=?, prepaid_cost=?, rto_fees=? WHERE id=?').run(t.delivered, t.rto, t.codCredit, t.prepaidCost, t.rtoFees, sid);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }

  // what the supplier's own numbers say about your Settings
  const pen = parsed.orders.filter(o => o.rto_penalty > 0 || o.rvp_penalty > 0);
  result.insight = {
    avgRtoPenalty: pen.length ? pen.reduce((a, o) => a + o.rto_penalty + o.rvp_penalty, 0) / pen.length : null,
    supplierPrice: parsed.orders.length ? parsed.orders.reduce((a, o) => a + (o.amount - o.ds_margin) / o.qty, 0) / parsed.orders.length : null
  };
  result.summary = s;
  return result;
}

export const statements = () => db.prepare('SELECT * FROM supplier_statements ORDER BY date DESC, id DESC').all();

export function supplierOrders() {
  return db.prepare(`SELECT s.*, o.status AS dashboard_status, o.id AS dashboard_id, st.date AS statement_date
    FROM supplier_orders s LEFT JOIN orders o ON o.name = s.order_name AND o.source = 'shopify' LEFT JOIN supplier_statements st ON st.id = s.statement_id
    ORDER BY s.status_date DESC, s.order_name DESC`).all();
}

export function deleteStatement(id) {
  db.prepare('DELETE FROM supplier_orders WHERE statement_id = ?').run(id);
  db.prepare('DELETE FROM supplier_statements WHERE id = ?').run(id);
}

// ---- Live read of the Dropship India seller panel ----
// rows: [supplierOrderId, shopifyNo, status, statusISO, awb, risk, address]. Shopify order name = '#W100' + shopifyNo.
export function importPanel(rows) {
  if (!Array.isArray(rows)) throw new Error('No rows received.');
  const now = new Date().toISOString();
  const res = { received: rows.length, matched: 0, notFound: [], marked: { delivered: 0, rto: 0 }, byStatus: {}, syncedAt: now };
  const up = db.prepare('INSERT OR REPLACE INTO supplier_panel(order_name,supplier_order_id,shopify_no,status,status_at,awb,risk,address,synced_at) VALUES(?,?,?,?,?,?,?,?,?)');
  const find = db.prepare("SELECT id, status, product FROM orders WHERE name = ? AND source = 'shopify'");
  const setStatus = db.prepare('UPDATE orders SET status = ?, manual = 1 WHERE id = ?');
  res.otherSupplier = 0;
  db.exec('BEGIN');
  try {
    for (const r of rows) {
      const [sid, shop, status, at, awb, risk, addr] = r.map(x => String(x ?? ''));
      if (!shop || !status) continue;
      const name = '#W100' + shop;
      const ord = find.get(name);
      // Dropship India lists every Shopify order, including other suppliers' products (as "failed to sync"). Leave those to their own supplier.
      if (ord && isShipeasoProduct(ord.product)) { res.otherSupplier++; continue; }
      res.byStatus[status] = (res.byStatus[status] || 0) + 1;
      up.run(name, sid, shop, status, at, awb, risk, addr, now);
      if (!ord) { res.notFound.push(name); continue; }
      res.matched++;
      const mapped = mapStatus(status.replace(/_/g, ' '));
      if ((mapped === 'delivered' || mapped === 'rto') && ord.status !== mapped) { setStatus.run(mapped, ord.id); res.marked[mapped]++; }
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return res;
}
// Remove Dropship India rows for orders of another supplier's product (written before importPanel skipped them)
export function dropForeignPanelRows() {
  const rows = db.prepare("SELECT p.order_name, o.product FROM supplier_panel p JOIN orders o ON o.name = p.order_name WHERE COALESCE(p.supplier, 'Dropship India') = 'Dropship India'").all();
  const del = db.prepare('DELETE FROM supplier_panel WHERE order_name = ?');
  let n = 0; for (const r of rows) if (isShipeasoProduct(r.product)) { del.run(r.order_name); n++; }
  return n;
}
export const panelRows = () => db.prepare('SELECT * FROM supplier_panel ORDER BY status_at DESC').all();

// ---- Wallet page of the Dropship India panel ----
export const walletKind = d => /recharge/i.test(d) ? 'recharge' : /withdraw/i.test(d) ? 'withdrawal' : /payout/i.test(d) ? 'payout' : 'other';
// b: { balance, outstanding, payments, withdrawn, txns: [{at (ISO), description, status, amount}] }
// Saves the panel's own numbers as a snapshot, keeps the transaction list, and calibrates the wallet balance to the panel's Current Balance.
export function importWallet(b) {
  const num = v => (v === null || v === undefined || v === '' ? null : Number(v));
  if (!Number.isFinite(num(b.balance))) throw new Error('Current balance missing.');
  const now = new Date().toISOString(), day = todayIST();
  // Amounts are stored signed: money into the wallet is positive (recharge, a payout that pays you), money out is negative
  // (a payout that charges you, a bank withdrawal). Send credit or debit from the panel's two columns, or a signed amount.
  const del = db.prepare('DELETE FROM supplier_wallet_txns WHERE at = ? AND description = ?');
  const ins = db.prepare('INSERT INTO supplier_wallet_txns(at,kind,description,status,amount,synced_at) VALUES(?,?,?,?,?,?)');
  let added = 0;
  for (const t of (b.txns || [])) {
    const kind = walletKind(t.description);
    const credit = Number(t.credit) || 0, debit = Number(t.debit) || 0;
    let amt = credit > 0 ? credit : debit > 0 ? -debit : Number(t.amount);
    if (!Number.isFinite(amt) || !amt) continue;
    if (credit <= 0 && debit <= 0 && amt > 0 && kind === 'withdrawal') amt = -amt;   // a withdrawal always takes money out
    const at = String(t.at), had = db.prepare('SELECT amount FROM supplier_wallet_txns WHERE at = ? AND description = ?').get(at, String(t.description));
    if (had && had.amount === amt) continue;
    del.run(at, String(t.description)); ins.run(at, kind, String(t.description), String(t.status || ''), amt, now);
    if (!had) added++;
  }
  db.prepare('INSERT INTO supplier_snapshots(day,balance,outstanding,payments,withdrawn,note,created) VALUES(?,?,?,?,?,?,?)')
    .run(day, num(b.balance), num(b.outstanding), num(b.payments), num(b.withdrawn), 'Read from the Dropship India Wallet page', now);
  // same formula as the Supplier tab's wallet
  const st = getSettings();
  const added$ = db.prepare("SELECT COALESCE(SUM(amount),0) t FROM bank_txns WHERE type='out' AND category='Supplier'").get().t;
  const stm = db.prepare('SELECT COALESCE(SUM(final),0) t FROM supplier_statements').get().t;
  const manual = db.prepare('SELECT COALESCE(SUM(amount),0) t FROM supplier_charges').get().t;
  const rto = db.prepare("SELECT COUNT(*) n FROM orders WHERE status = 'rto' AND name NOT IN (SELECT order_name FROM supplier_orders)").get().n;
  const rtoCharges = st.supplier_auto_rto === 1 ? rto * st.supplier_rto_charge : 0;
  const before = added$ + stm - manual - rtoCharges;
  const adjust = num(b.balance) - before;
  setSettings({ supplier_adjust: adjust.toFixed(2) });
  const toBank = syncWithdrawalsToBank();
  return { ok: true, balance: num(b.balance), outstanding: num(b.outstanding), newTransactions: added, adjust, addedToBank: toBank };
}
export const walletTxns = () => db.prepare('SELECT * FROM supplier_wallet_txns ORDER BY at DESC').all();

// ---- Everything the Supplier tab shows, from the panel's own numbers ----
const CANCELLED = ['CANCELLED_BY_DROPSHIPPER', 'CANCELLED_BY_CUSTOMER', 'NOT_TO_BE_FULFILLED', 'FAILED_TO_SYNC'];
// Balances (wallet, outstanding) are always as of now. Transactions count by their date, orders by the day they were placed.
export function supplierSummary({ days = 0, from: fromOpt = '', to: toOpt = '', product = '' } = {}) {
  const s = getSettings();
  const sc = scopeFor(product);   // null = all products
  const valid = d => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
  const from = valid(fromOpt) ? fromOpt : days > 0 ? istDay(Date.now() - (days - 1) * 864e5) : '0000-00-00';
  const to = valid(toOpt) ? toOpt : '9999-12-31';
  const allTime = from === '0000-00-00' && to === '9999-12-31';
  const inRange = iso => { const d = istDay(iso); return d >= from && d <= to; };
  const snap = db.prepare('SELECT * FROM supplier_snapshots ORDER BY id DESC LIMIT 1').get() || null;

  // 1. Money in and out of the wallet (signed transactions from the Wallet page)
  const tx = db.prepare('SELECT * FROM supplier_wallet_txns ORDER BY at DESC').all().filter(t => inRange(t.at));
  const sum = f => tx.filter(f).reduce((a, t) => a + t.amount, 0), cnt = f => tx.filter(f).length;
  const flow = {
    recharged: sum(t => t.kind === 'recharge'), recharges: cnt(t => t.kind === 'recharge'),
    paidIn: sum(t => t.kind === 'payout' && t.amount > 0), paidInCount: cnt(t => t.kind === 'payout' && t.amount > 0),
    chargedOut: sum(t => t.kind === 'payout' && t.amount < 0), chargedOutCount: cnt(t => t.kind === 'payout' && t.amount < 0),
    withdrawn: sum(t => t.kind === 'withdrawal'), withdrawals: cnt(t => t.kind === 'withdrawal'),
    other: sum(t => t.kind === 'other')
  };
  flow.balance = flow.recharged + flow.paidIn + flow.chargedOut + flow.withdrawn + flow.other;
  const processing = snap && snap.withdrawn !== null ? Math.max(0, -flow.withdrawn - snap.withdrawn) : 0;   // withdrawals listed but not yet in "Withdrawn till date"

  // 2. Orders as Dropship India sees them
  const rows = db.prepare("SELECT p.status, o.total, o.payment, o.product, o.day FROM supplier_panel p LEFT JOIN orders o ON o.name = p.order_name WHERE COALESCE(p.supplier, 'Dropship India') = 'Dropship India'").all()
    .filter(r => (allTime || (r.day && r.day >= from && r.day <= to)) && (!sc || sc.order(r.product)));
  const c = { delivered: 0, rto: 0, outForDelivery: 0, undelivered: 0, inTransit: 0, notShipped: 0, cancelled: 0 };
  for (const r of rows) {
    if (r.status === 'DELIVERED') c.delivered++; else if (r.status === 'RTO') c.rto++;
    else if (r.status === 'OUT_FOR_DELIVERY') c.outForDelivery++; else if (r.status === 'UNDELIVERED') c.undelivered++;
    else if (r.status === 'SHIPPED') c.inTransit++; else if (CANCELLED.includes(r.status)) c.cancelled++; else c.notShipped++;
  }
  c.total = rows.length; c.settled = c.delivered + c.rto; c.open = c.outForDelivery + c.undelivered + c.inTransit + c.notShipped;
  c.deliveryRate = c.settled ? c.delivered / c.settled * 100 : null;

  // 3. What the orders earned, worked out from each order (selling price, product cost, 1% COD fee, RTO fee)
  const costOf = title => { const g = groupCostRto(title); return g.cost ?? s.default_cost; };
  const rtoOf = title => groupCostRto(title).rto ?? s.return_ship;
  let codEarned = 0, codCount = 0, prepaidCost = 0, prepaidCount = 0, rtoFees = 0;
  for (const r of rows) {
    if (r.status === 'DELIVERED' && r.total != null) {
      if (r.payment === 'cod') { codEarned += r.total - costOf(r.product) - r.total * s.cod_fee_pct / 100 - s.cod_fee; codCount++; }
      else { prepaidCost += costOf(r.product); prepaidCount++; }
    }
    if (r.status === 'RTO') rtoFees += rtoOf(r.product);
  }
  const earned = codEarned - prepaidCost - rtoFees;
  const settledSoFar = flow.paidIn + flow.chargedOut;            // net of all daily payouts
  const outstanding = snap?.outstanding ?? 0;
  const breakdown = { codEarned, codCount, prepaidCost, prepaidCount, rtoFees, rtoCount: c.rto, earned, settledSoFar, outstanding,
    difference: earned - settledSoFar - outstanding };   // positive: still held by the supplier (open-order hold) or not yet charged

  // 4. Daily payouts and withdrawals, with the statement breakdown when there is one
  // With a product chosen, each payout's delivered, RTO, earned and RTO fees count only that product's orders
  // (every order is settled in exactly one statement). The payout amount and hold are for the whole account.
  const stm = db.prepare('SELECT * FROM supplier_statements').all();
  const part = new Map();
  if (sc) {
    const so = db.prepare('SELECT so.*, o.product AS shop_product FROM supplier_orders so LEFT JOIN orders o ON o.name = so.order_name').all()
      .filter(o => sc.order(o.shop_product || o.product));
    for (const x of stm) part.set(x.id, statementTotals(so.filter(o => o.statement_id === x.id)));
  }
  const list = tx.filter(t => t.kind !== 'other').map(t => {
    const st0 = t.kind === 'payout' ? stm.find(x => Math.abs(Math.abs(x.final) - Math.abs(t.amount)) < 0.01) : null;
    const pt = st0 && sc ? part.get(st0.id) : null;
    const st = st0 && pt ? { ...st0, delivered_n: pt.delivered, rto_n: pt.rto, cod_credit: pt.codCredit, prepaid_cost: pt.prepaidCost, rto_fees: pt.rtoFees } : st0;
    return { at: t.at, kind: t.kind, description: t.description, status: t.status, amount: t.amount, base: st?.base ?? null, hold: st?.hold_current ?? null,
      holdChange: st ? st.final - st.base : null, orders: st?.orders ?? null, delivered: st?.delivered_n ?? null, rto: st?.rto_n ?? null,
      codCredit: st?.cod_credit ?? null, prepaidCost: st?.prepaid_cost ?? null, rtoFees: st?.rto_fees ?? null };
  });
  return { from, to, allTime, product: sc ? product : '', snapshot: snap, flow, processing, matches: snap ? Math.abs(flow.balance - snap.balance) < 1 : null, orders: c, breakdown, list,
    lastRead: db.prepare('SELECT MAX(synced_at) a FROM supplier_panel').get().a };
}

// Withdrawals from the Dropship India wallet arrive in your bank: add each completed one to the Bank tab as money in,
// category "Supplier payout". Each is added once (matched by its time), and only after Dropship India marks it COMPLETED.
export function syncWithdrawalsToBank() {
  for (const c of ['stmt_key TEXT', 'stmt_balance REAL', 'ref TEXT']) { try { db.exec(`ALTER TABLE bank_txns ADD COLUMN ${c}`); } catch { /* already there */ } }
  db.exec("UPDATE bank_txns SET ref = note WHERE source = 'dropship' AND ref IS NULL");
  const have = db.prepare('SELECT 1 FROM bank_txns WHERE ref = ?');
  const add = db.prepare("INSERT INTO bank_txns(day, type, amount, category, note, source, ref) VALUES(?, 'in', ?, 'Supplier payout', ?, 'dropship', ?)");
  const drop = db.prepare("DELETE FROM bank_txns WHERE ref = ? AND source = 'dropship' AND stmt_key IS NULL");
  const entered = db.prepare(`SELECT id FROM bank_txns WHERE ref IS NULL AND type = 'in' AND category = 'Supplier payout' AND ABS(amount - ?) < 0.005
    AND ABS(julianday(day) - julianday(?)) <= 3 ORDER BY ABS(julianday(day) - julianday(?))`);
  const claim = db.prepare('UPDATE bank_txns SET ref = ? WHERE id = ?');
  let added = 0;
  // The money usually reaches the bank while Dropship India still shows the withdrawal as processing, so processing ones are added too.
  // Only a withdrawal Dropship India marks failed, rejected or cancelled is left out (and taken back out if it was added).
  for (const w of db.prepare("SELECT at, amount, status FROM supplier_wallet_txns WHERE kind = 'withdrawal'").all()) {
    const ref = `Dropship India withdrawal ${w.at.slice(0, 16).replace('T', ' ')}`;
    if (/FAIL|REJECT|CANCEL|REVERS/i.test(String(w.status))) { drop.run(ref); continue; }
    if (have.get(ref)) continue;
    const day = istDay(w.at), mine = entered.get(Math.abs(w.amount), day, day);
    if (mine) { claim.run(ref, mine.id); continue; }
    add.run(day, Math.abs(w.amount), ref, ref); added++;
  }
  return added;
}

// Payout statements linked from the Wallet page (Dropship India's file server). Read them straight into the dashboard:
// nothing is saved as a file. Only links on that server are accepted.
export async function importStatementLinks(links) {
  const out = { read: 0, added: 0, already: 0, failed: [] };
  for (const raw of (links || []).slice(0, 60)) {
    let u; try { u = new URL(String(raw)); } catch { out.failed.push(String(raw)); continue; }
    if (u.protocol !== 'https:' || u.hostname !== 'dropship-cdn.citymall.live' || !u.pathname.startsWith('/dropship-payment-data/') || !u.pathname.endsWith('.csv')) { out.failed.push(u.href); continue; }
    try {
      const r = await fetch(u.href); if (!r.ok) throw new Error('HTTP ' + r.status);
      const text = await r.text(), res = importSupplierCsv(text, decodeURIComponent(u.pathname.split('/').pop()));
      out.read++;
      if (res.duplicate) {   // statement already here (e.g. uploaded earlier): fill in what it settled if that is missing
        out.already++;
        const p = parseSupplierCsv(text), t = statementTotals(p.orders || []), h = createHash('sha1').update(text).digest('hex');
        db.prepare('UPDATE supplier_statements SET delivered_n=?, rto_n=?, cod_credit=?, prepaid_cost=?, rto_fees=?, url=COALESCE(url, ?) WHERE hash=? AND delivered_n IS NULL').run(t.delivered, t.rto, t.codCredit, t.prepaidCost, t.rtoFees, u.href, h);
      } else if (res.ok) { out.added++; db.prepare('UPDATE supplier_statements SET url=? WHERE id=?').run(u.href, res.statementId); } else out.failed.push(u.href);
    } catch { out.failed.push(u.href); }
  }
  if (out.added) recalibrateWallet();
  return out;
}

// Keep the dashboard wallet equal to the panel's last Current Balance after new statements change the sum
export function recalibrateWallet() {
  const snap = db.prepare('SELECT balance FROM supplier_snapshots ORDER BY id DESC LIMIT 1').get();
  if (!snap || snap.balance === null) return;
  const added = db.prepare("SELECT COALESCE(SUM(amount),0) t FROM bank_txns WHERE type='out' AND category='Supplier'").get().t;
  const stm = db.prepare('SELECT COALESCE(SUM(final),0) t FROM supplier_statements').get().t;
  const man = db.prepare('SELECT COALESCE(SUM(amount),0) t FROM supplier_charges').get().t;
  setSettings({ supplier_adjust: (snap.balance - (added + stm - man)).toFixed(2) });
}

// ---- Shipeaso ----
// Shipeaso syncs every Shopify order, including ones another supplier ships (it shows those as cancelled), so only orders for
// products marked Shipeaso on the Products tab are taken. Its statuses are mapped to the same names the rest of the dashboard uses.
const SHIP_MAP = [[/^rto|return/i, 'RTO'], [/^delivered/i, 'DELIVERED'], [/out for delivery/i, 'OUT_FOR_DELIVERY'], [/undeliver|ndr/i, 'UNDELIVERED'],
  [/in transit|shipped|picked/i, 'SHIPPED'], [/cancel/i, 'CANCELLED_BY_DROPSHIPPER'], [/failed/i, 'FAILED_TO_SYNC']];
export const shipeasoStatus = st => (SHIP_MAP.find(([re]) => re.test(String(st || ''))) || [null, 'CONFIRMED_BY_SELLER'])[1];
const isShipeasoProduct = title => { const g = loadGroups().products.find(p => has(title, p.titles)); return /shipeaso/i.test(g?.supplier || ''); };

// b: { orders: [{shopifyNo, shipId, status, at, awb, courier, product, easoPrice, margin, payment}], summary: {balanceDue, paid, payable, estHold},
//      earnings: [{day, delivered, rtos, addBack, margin, penalty, open, payable, running, payment, final}] }
export function importShipeaso(b) {
  const now = new Date().toISOString(), res = { orders: 0, skipped: 0, marked: { delivered: 0, rto: 0 }, earnings: 0, toBank: 0 };
  const find = db.prepare("SELECT id, status, product FROM orders WHERE name = ? AND source = 'shopify'");
  const up = db.prepare("INSERT OR REPLACE INTO supplier_panel(order_name,supplier_order_id,shopify_no,status,status_at,awb,risk,address,synced_at,supplier) VALUES(?,?,?,?,?,?,?,?,?,'Shipeaso')");
  const setStatus = db.prepare('UPDATE orders SET status = ?, manual = 1, courier = COALESCE(courier, ?), tracking_no = COALESCE(tracking_no, ?) WHERE id = ?');
  db.exec('BEGIN');
  try {
    for (const o of (b.orders || [])) {
      const name = '#W100' + String(o.shopifyNo || '').replace(/\D/g, ''), ord = find.get(name);
      if (!ord || !isShipeasoProduct(ord.product)) { res.skipped++; continue; }          // not a Shipeaso product: leave it to its own supplier
            const st = shipeasoStatus(o.status);
      up.run(name, String(o.shipId || ''), String(o.shopifyNo || ''), st, String(o.at || ''), String(o.awb || ''), '', '', now);
      res.orders++;
      const mapped = st === 'DELIVERED' ? 'delivered' : st === 'RTO' ? 'rto' : null;
      if (mapped && ord.status !== mapped) { setStatus.run(mapped, o.courier || null, o.awb || null, ord.id); res.marked[mapped]++; }
    }
    const e = db.prepare('INSERT OR REPLACE INTO shipeaso_earnings(day,delivered,rtos,add_back,margin,penalty,open,payable,running,payment,final,synced_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)');
    const n = v => (v === null || v === undefined || v === '' ? 0 : Number(String(v).replace(/[^0-9.\-]/g, '')) || 0);
    for (const r of (b.earnings || [])) { if (!/^\d{4}-\d{2}-\d{2}$/.test(r.day || '')) continue; e.run(r.day, n(r.delivered), n(r.rtos), n(r.addBack), n(r.margin), n(r.penalty), n(r.open), n(r.payable), n(r.running), n(r.payment), n(r.final), now); res.earnings++; }
    if (b.summary) db.prepare('INSERT INTO shipeaso_snapshots(balance_due,paid,payable,est_hold,created) VALUES(?,?,?,?,?)').run(n(b.summary.balanceDue), n(b.summary.paid), n(b.summary.payable), n(b.summary.estHold), now);
    db.exec('COMMIT');
  } catch (err) { db.exec('ROLLBACK'); throw err; }
  // Shipeaso pays COD straight to your bank: each payment day becomes one Bank entry (money in, Supplier payout), once
  const have = db.prepare("SELECT 1 FROM bank_txns WHERE source = 'shipeaso' AND note = ?");
  const add = db.prepare("INSERT INTO bank_txns(day, type, amount, category, note, source) VALUES(?, 'in', ?, 'Supplier payout', ?, 'shipeaso')");
  for (const r of db.prepare('SELECT day, payment FROM shipeaso_earnings WHERE payment > 0').all()) {
    const note = 'Shipeaso payment ' + r.day; if (have.get(note)) continue; add.run(r.day, r.payment, note); res.toBank++;
  }
  return res;
}

export function shipeasoSummary({ days = 0, from: fromOpt = '', to: toOpt = '', product = '' } = {}) {
  const sc = scopeFor(product);
  const valid = d => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
  const from = valid(fromOpt) ? fromOpt : days > 0 ? istDay(Date.now() - (days - 1) * 864e5) : '0000-00-00';
  const to = valid(toOpt) ? toOpt : '9999-12-31';
  const snap = db.prepare('SELECT * FROM shipeaso_snapshots ORDER BY id DESC LIMIT 1').get() || null;
  const rows = db.prepare("SELECT p.order_name, p.status, p.status_at, p.awb, o.total, o.payment, o.product, o.day FROM supplier_panel p LEFT JOIN orders o ON o.name = p.order_name WHERE p.supplier = 'Shipeaso'").all()
    .filter(r => (!r.day || (r.day >= from && r.day <= to)) && (!sc || sc.order(r.product)));
  const c = { delivered: 0, rto: 0, outForDelivery: 0, undelivered: 0, inTransit: 0, notShipped: 0, cancelled: 0 };
  for (const r of rows) {
    if (r.status === 'DELIVERED') c.delivered++; else if (r.status === 'RTO') c.rto++; else if (r.status === 'OUT_FOR_DELIVERY') c.outForDelivery++;
    else if (r.status === 'UNDELIVERED') c.undelivered++; else if (r.status === 'SHIPPED') c.inTransit++; else if (CANCELLED.includes(r.status)) c.cancelled++; else c.notShipped++;
  }
  c.total = rows.length; c.settled = c.delivered + c.rto; c.open = c.total - c.settled - c.cancelled; c.deliveryRate = c.settled ? c.delivered / c.settled * 100 : null;
  const earn = db.prepare('SELECT * FROM shipeaso_earnings WHERE day >= ? AND day <= ? ORDER BY day DESC').all(from, to);
  const tot = f => earn.reduce((a, r) => a + (r[f] || 0), 0);
  return { from, to, allTime: from === '0000-00-00' && to === '9999-12-31', product: sc ? product : '', snapshot: snap, orders: c, list: rows.sort((a, b) => String(b.status_at).localeCompare(String(a.status_at))),
    earnings: earn.filter(r => r.delivered || r.rtos || r.margin || r.penalty || r.payment || r.payable),
    totals: { delivered: tot('delivered'), rtos: tot('rtos'), margin: tot('margin'), penalty: tot('penalty'), addBack: tot('add_back'), payment: tot('payment') },
    lastRead: db.prepare("SELECT MAX(created) a FROM shipeaso_snapshots").get().a };
}
