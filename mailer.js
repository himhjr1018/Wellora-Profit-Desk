// Tracking emails: when Shopify has a tracking number for an order, email the customer from your Outlook mailbox
// through Microsoft Graph. Sign-in uses OAuth with PKCE, so no password and no client secret is stored.
import { readFileSync, writeFileSync, existsSync, rmSync, chmodSync } from 'node:fs';
import { randomBytes, createHash } from 'node:crypto';
import path from 'node:path';
import { db, ROOT, EFF_STATUS } from './db.js';
import { shopifyOrder } from './sync.js';

db.exec(`CREATE TABLE IF NOT EXISTS tracking_emails (
  order_id TEXT, tracking_no TEXT, order_name TEXT, email TEXT,
  status TEXT,          -- sending | sent | failed | unknown
  attempts INTEGER DEFAULT 0, error TEXT, at TEXT,
  PRIMARY KEY (order_id, tracking_no)
)`);

const TOKEN_FILE = process.env.MS_TOKEN_FILE || path.join(ROOT, 'data', 'ms-token.json');   // data/ is git-ignored
const SCOPE = 'offline_access User.Read Mail.Send';
const STORE_URL = (process.env.STORE_URL || 'https://trywelloravital.com').replace(/\/$/, '');
const MAX_PER_RUN = 30;   // Outlook allows about 30 messages a minute
const MAX_ATTEMPTS = 3;

const kvGet = k => db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value || '';
const kvSet = (k, v) => db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v));

const clientId = () => kvGet('mail_client_id');
const tenant = () => kvGet('mail_tenant') || 'trywelloravital.com';
const redirectUri = () => `http://localhost:${process.env.PORT || 3000}/auth/microsoft/callback`;
const authBase = () => `https://login.microsoftonline.com/${encodeURIComponent(tenant())}/oauth2/v2.0`;

const readToken = () => { try { return existsSync(TOKEN_FILE) ? JSON.parse(readFileSync(TOKEN_FILE, 'utf8')) : null; } catch { return null; } };
const writeToken = t => { writeFileSync(TOKEN_FILE, JSON.stringify(t), { mode: 0o600 }); chmodSync(TOKEN_FILE, 0o600); };

export function saveMailApp(id, ten) {
  const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!guid.test(String(id || '').trim())) throw new Error('That does not look like an Application (client) ID. It is 36 characters with dashes.');
  const t = String(ten || '').trim();
  if (t && !/^[a-z0-9.-]+$/i.test(t)) throw new Error('The tenant should be your email domain or the Directory (tenant) ID.');
  kvSet('mail_client_id', String(id).trim()); kvSet('mail_tenant', t);
}

// ---------- Sign-in ----------
let pending = null;   // one sign-in at a time
export function mailAuthUrl() {
  if (!clientId()) return null;
  pending = { state: randomBytes(16).toString('hex'), verifier: randomBytes(48).toString('base64url') };
  return `${authBase()}/authorize?` + new URLSearchParams({
    client_id: clientId(), response_type: 'code', redirect_uri: redirectUri(), scope: SCOPE, state: pending.state,
    code_challenge: createHash('sha256').update(pending.verifier).digest('base64url'), code_challenge_method: 'S256', prompt: 'select_account'
  });
}

async function tokenRequest(extra) {
  const res = await fetch(`${authBase()}/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId(), scope: SCOPE, ...extra })
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) throw new Error((body.error_description || body.error || `Microsoft sign-in failed (${res.status})`).split('\r\n')[0]);
  return body;
}

export async function mailFinishAuth(code, state) {
  const p = pending; pending = null;
  if (!p || !code || state !== p.state) throw new Error('Sign-in could not be verified. Click Connect again.');
  const t = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri(), code_verifier: p.verifier });
  const me = await fetch('https://graph.microsoft.com/v1.0/me', { headers: { Authorization: 'Bearer ' + t.access_token } }).then(r => r.json()).catch(() => ({}));
  writeToken({ access: t.access_token, refresh: t.refresh_token, exp: Date.now() + t.expires_in * 1000, address: me.mail || me.userPrincipalName || '' });
}

export function mailDisconnect() {
  rmSync(TOKEN_FILE, { force: true });
  kvSet('mail_auto', '0');
}

async function accessToken() {
  const t = readToken();
  if (!t) throw new Error('Outlook is not connected.');
  if (Date.now() < t.exp - 60_000) return t.access;
  const n = await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh });
  writeToken({ ...t, access: n.access_token, refresh: n.refresh_token || t.refresh, exp: Date.now() + n.expires_in * 1000 });
  return n.access_token;
}

// ---------- The email ----------
const SUPPORT = 'support@trywelloravital.com';
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const nice = c => String(c || '').toLowerCase().replace(/\b\w/g, m => m.toUpperCase());

// Product photos come from the storefront's product feed
let catalog = null;
async function productImages() {
  if (catalog && Date.now() - catalog.at < 3600e3) return catalog.map;
  const r = await fetch(`${STORE_URL}/collections/all.atom`, { signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error('storefront ' + r.status);
  const map = new Map((await r.text()).split('<entry>').slice(1).map(e => [
    Number(e.match(/<id>[^<]*\/products\/(\d+)<\/id>/)?.[1]), e.match(/<img[^>]*src="([^"]+)"/)?.[1] || '']));
  catalog = { at: Date.now(), map };
  return map;
}

// What is in this parcel. If Shopify or the storefront cannot be reached the email still goes, with the product name only.
async function parcel(o) {
  const fallback = { items: [{ title: o.product || 'Your order', qty: o.qty || 1, variant: '', image: '', price: null, total: null }] };
  try {
    const order = await shopifyOrder(String(o.id).replace('shopify:', ''));
    const f = (order.fulfillments || []).find(x => x.status === 'success' && (x.tracking_numbers || [x.tracking_number]).includes(o.tracking_no));
    const images = await productImages().catch(() => new Map());
    const items = (f?.line_items?.length ? f.line_items : order.line_items || []).map(l => {
      const price = Number(l.price), off = (l.discount_allocations || []).reduce((t, d) => t + Number(d.amount), 0);
      return { title: l.title, qty: l.quantity, variant: l.variant_title && l.variant_title !== 'Default Title' ? l.variant_title : '',
        image: images.get(l.product_id) || '', price, total: price * l.quantity - off };
    });
    return items.length ? { items } : fallback;
  } catch { return fallback; }
}

// Icons travel inside the email, because email apps do not show drawings made in code
const ICONS = ['mail-logo', 'mail-truck', 'mail-steps'];
const iconData = name => readFileSync(path.join(ROOT, 'assets', name + '.png')).toString('base64');

export function buildEmail(o, { items }) {
  const first = String(o.customer || '').split(/\s+/).find(w => /\p{L}/u.test(w)) || '';
  const link = `${STORE_URL}/pages/track-order?awb=${encodeURIComponent(o.tracking_no)}`;
  const font = "font-family:Helvetica,Arial,sans-serif";
  const rs = n => n === null ? '' : '&#8377;' + Math.round(n).toLocaleString('en-IN');
  const head = (text, width, align = 'center') => `<td${width ? ` width="${width}"` : ''} align="${align}" style="padding:14px 0;font-size:12px;font-weight:700;letter-spacing:.5px;border-top:1px solid #d8d5cc;border-bottom:1px solid #d8d5cc">${text}</td>`;
  const cell = (html, extra = '') => `<td align="center" valign="top" style="padding:16px 0;font-size:13px;${extra}">${html}</td>`;
  const meta = text => `<div style="margin-top:8px;color:#666">${text}</div>`;
  const rows = items.map(i => `<tr><td valign="top" style="padding:16px 0"><table role="presentation" cellpadding="0" cellspacing="0"><tr>
<td valign="top" width="76">${i.image ? `<img src="${esc(i.image + (i.image.includes('?') ? '&' : '?') + 'width=160')}" width="64" alt="" style="display:block;background:#f4f4f4">` : ''}</td>
<td valign="top" style="font-size:13px;line-height:1.4"><div>${esc(i.title)}</div>${i.variant ? meta(esc(i.variant)) : ''}${meta('Status: Shipped')}${o.courier ? meta('Courier: ' + esc(nice(o.courier))) : ''}${meta(`Tracking number:<br><a href="${esc(link)}" style="color:#121212;text-decoration:underline;word-break:break-all">${esc(o.tracking_no)}</a>`)}</td>
</tr></table></td>${cell(rs(i.price))}${cell(esc(i.qty))}${cell(rs(i.total))}</tr>`).join('');
  const label = (text, on) => `<td width="33%" align="center" style="padding-top:8px;font-size:13px;${on ? 'font-weight:700;color:#121212' : 'color:#8a877e'}">${text}</td>`;
  const html = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;${font};color:#121212"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;text-align:left">
<tr><td align="center" bgcolor="#252525" style="background:#252525;padding:22px 24px"><a href="${STORE_URL}"><img src="cid:mail-logo" width="220" alt="Wellora" style="display:block;border:0;margin:0 auto;color:#f6f5f0"></a></td></tr>
<tr><td align="center" style="background:#f5f3ec;padding:36px 24px 40px">
<img src="cid:mail-truck" width="72" height="54" alt="" style="display:block;margin:0 auto 14px">
<h1 style="font-size:26px;line-height:1.25;font-weight:800;margin:0 0 12px;text-transform:uppercase">Your order has shipped</h1>
<p style="font-size:15px;font-weight:700;margin:0 0 24px;text-transform:uppercase">Order ${esc(o.name)}</p>
<p style="font-size:15px;margin:0 0 18px">${first ? `Hi ${esc(first)},` : 'Hi,'}</p>
<p style="font-size:14px;line-height:1.8;margin:0 0 26px">Good news, your order is on its way! Check its status with the button or the tracking number below.</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:420px;margin:0 auto 28px"><tr><td colspan="3"><img src="cid:mail-steps" width="420" alt="Ordered, Shipped, Delivered" style="display:block;width:100%;height:auto"></td></tr>
<tr>${label('Ordered', true)}${label('Shipped', true)}${label('Delivered', false)}</tr></table>
<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 auto"><tr><td align="center" style="background:#121212;border:1px solid #121212"><a href="${esc(link)}" style="display:inline-block;padding:18px 64px;font-size:14px;font-weight:700;color:#ffffff;text-decoration:none;text-transform:uppercase">View order status</a></td></tr></table>
</td></tr>
<tr><td style="padding:0 16px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
${head('ITEMS', '', 'left')}${head('PRICE', 56)}${head('QTY', 36)}${head('TOTAL', 60)}</tr>${rows}</table></td></tr>
<tr><td align="center" style="background:#f5f3ec;padding:32px 24px">
<h3 style="font-size:17px;font-weight:800;margin:0 0 12px;text-transform:uppercase">Questions about your order?</h3>
<p style="font-size:14px;line-height:1.7;margin:0">Reply to this email or write to us at<br><a href="mailto:${SUPPORT}" style="color:#121212">${SUPPORT}</a></p></td></tr>
</table></td></tr></table>`;
  return { subject: `Your order ${o.name} has shipped`, html };
}

const sampleOrder = () => db.prepare("SELECT id, name, customer, payment, total, courier, tracking_no, product, qty FROM orders WHERE source='shopify' AND COALESCE(tracking_no,'')!='' ORDER BY fulfilled_at DESC LIMIT 1").get()
  || { id: 0, name: '#TEST', customer: 'Test', payment: 'cod', total: 1199, courier: 'EKART', tracking_no: 'TEST123', product: 'Sample product', qty: 1 };

export async function previewEmail() {
  const o = sampleOrder();
  const mail = buildEmail(o, await parcel(o));
  for (const n of ICONS) mail.html = mail.html.replace('cid:' + n, 'data:image/png;base64,' + iconData(n));
  return mail;
}

async function deliver(to, { subject, html }) {
  const token = await accessToken();
  const res = await fetch('https://graph.microsoft.com/v1.0/me/sendMail', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: { subject, body: { contentType: 'HTML', content: html }, toRecipients: [{ emailAddress: { address: to } }],
      attachments: ICONS.map(n => ({ '@odata.type': '#microsoft.graph.fileAttachment', name: n + '.png', contentType: 'image/png', contentBytes: iconData(n), isInline: true, contentId: n })) }, saveToSentItems: true })
  });
  if (!res.ok) {
    const b = await res.json().catch(() => ({}));
    const e = new Error(b.error?.message || `Outlook refused the message (${res.status})`);
    e.refused = true;   // Microsoft answered "no", so it is safe to try again later
    throw e;
  }
}

// ---------- Who is due ----------
// Shipped, not yet delivered, returned or cancelled, has a tracking number and an e-mail, and not emailed for this number yet.
function due(since = '') {
  return db.prepare(`
    SELECT o.id, o.name, o.customer, o.email, o.payment, o.total, o.courier, o.tracking_no, o.fulfilled_at, o.product, o.qty
    FROM orders o
    LEFT JOIN supplier_panel p ON p.order_name = o.name
    LEFT JOIN tracking_emails e ON e.order_id = o.id AND e.tracking_no = o.tracking_no
    WHERE o.source = 'shopify' AND ${EFF_STATUS} = 'shipped'
      AND COALESCE(o.tracking_no, '') != '' AND o.email LIKE '%_@_%._%'
      AND (p.status IS NULL OR p.status NOT IN ('DELIVERED', 'RTO', 'RTO_DELIVERED'))
      AND (e.order_id IS NULL OR (e.status = 'failed' AND e.attempts < ${MAX_ATTEMPTS}))
    ORDER BY o.fulfilled_at`).all()
    .filter(o => !since || Date.parse(o.fulfilled_at) >= Date.parse(since));
}

let sending = false;
async function sendList(list) {
  if (sending) return { sent: 0, failed: 0 };
  sending = true;
  let sent = 0, failed = 0, lastError = '';
  try {
    await accessToken();   // fail before marking anyone if the sign-in has lapsed
    const claim = db.prepare(`INSERT INTO tracking_emails(order_id,tracking_no,order_name,email,status,attempts,at) VALUES(?,?,?,?,'sending',1,?)
      ON CONFLICT(order_id,tracking_no) DO UPDATE SET status='sending', attempts=attempts+1, email=excluded.email, at=excluded.at`);
    const done = db.prepare('UPDATE tracking_emails SET status=?, error=?, at=? WHERE order_id=? AND tracking_no=?');
    for (const o of list.slice(0, MAX_PER_RUN)) {
      claim.run(o.id, o.tracking_no, o.name, o.email, new Date().toISOString());   // recorded first, so a crash cannot send twice
      try { await deliver(o.email, buildEmail(o, await parcel(o))); done.run('sent', '', new Date().toISOString(), o.id, o.tracking_no); sent++; }
      catch (e) {
        // No answer from Microsoft means it may have gone out, so it is not retried
        done.run(e.refused ? 'failed' : 'unknown', e.message, new Date().toISOString(), o.id, o.tracking_no); failed++; lastError = e.message;
        if (e.refused) break;   // usually a mailbox limit or permission problem that would hit the rest too
      }
    }
  } finally { sending = false; }
  return { sent, failed, error: lastError };
}

export const mailAutoOn = () => kvGet('mail_auto') === '1' && !!readToken();
// Automatic sending only covers orders shipped after you switched it on
export const sendDue = () => mailAutoOn() ? sendList(due(kvGet('mail_since'))) : Promise.resolve({ sent: 0, failed: 0 });
export function setMailAuto(on) {
  if (on && !readToken()) throw new Error('Connect Outlook first.');
  if (on) kvSet('mail_since', new Date().toISOString());
  kvSet('mail_auto', on ? '1' : '0');
}

// Orders that were already waiting. Sent only when you ask, and only if the count still matches what you saw.
export async function sendWaiting(count) {
  const list = due();
  if (Number(count) !== list.length) throw new Error(`The number of waiting orders is now ${list.length}. Check and try again.`);
  return sendList(list);
}

export async function sendTest(to) {
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(to || ''))) throw new Error('Enter the email address to send the test to.');
  const o = sampleOrder();
  const m = buildEmail({ ...o, customer: 'Test' }, await parcel(o));
  await deliver(String(to), { ...m, subject: 'TEST: ' + m.subject });
}

export function mailStatus() {
  const t = readToken();
  const counts = db.prepare("SELECT COALESCE(SUM(status='sent'),0) sent, COALESCE(SUM(status IN ('failed','unknown')),0) failed FROM tracking_emails").get();
  return {
    clientId: clientId(), tenant: tenant(), redirectUri: redirectUri(), connected: !!t, address: t?.address || '',
    auto: mailAutoOn(), waiting: due().length, ...counts,
    lastError: db.prepare("SELECT order_name, error FROM tracking_emails WHERE status IN ('failed','unknown') ORDER BY at DESC LIMIT 1").get() || null
  };
}

// One row per order for the Tracking emails tab: what is waiting, then what has been tried
export function mailList() {
  const pick = o => ({ name: o.name, customer: o.customer || '', email: o.email, tracking_no: o.tracking_no });
  const waiting = due().map(o => ({ ...pick(o), status: 'waiting', at: o.fulfilled_at, error: '' }));
  const tried = db.prepare(`SELECT e.order_name name, o.customer, e.email, e.tracking_no, e.status, e.at, e.error
    FROM tracking_emails e LEFT JOIN orders o ON o.id = e.order_id ORDER BY e.at DESC LIMIT 200`).all();
  // A failed order that will be retried is listed once, under its failure
  const failed = new Set(tried.map(r => r.name + r.tracking_no));
  return [...tried, ...waiting.filter(r => !failed.has(r.name + r.tracking_no)).reverse()];
}
