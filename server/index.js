/* Loco Acres Farm — website and holiday bird order endpoint.
 *
 * Serves the static site from the repo root (with a real 404 page and a
 * www -> apex redirect), and accepts POST /api/holiday-order from the order form on the holiday page and
 * sends two emails through Resend: the order to Joe, and a confirmation to the
 * customer (when they gave an email). Also accepts POST /api/holiday-waitlist
 * for the "let me know when orders open" box shown after the season closes.
 * POST /api/turkey-spares puts someone on the turkey spares list (first come,
 * first served) once turkeys sell out; it emails Joe and copies it to Farm Books.
 * POST /api/shop-order takes honey, jam and pumpkin roll orders, paid in full:
 * it emails the order and, when Square is set up, returns a Square checkout
 * for the exact total of the priced items.
 *
 * No dependencies — Node 18+ only (uses built-in fetch).
 *
 * Environment:
 *   RESEND_API_KEY   required   Resend API key
 *   HOST_EMAIL       optional   where orders go, comma separated (default Joe's Yahoo + Gmail)
 *   FROM_EMAIL       optional   verified sender     (default Loco Acres Farm <orders@airoxlab.com>)
 *   PORT             optional   listen port         (default 3000)
 *   ALLOWED_ORIGIN   optional   CORS origin allow-list, comma separated
 *   SQUARE_ACCESS_TOKEN  optional  Joe's Square token; without it shop orders fall back to PayPal/Venmo/Zelle
 *   SQUARE_LOCATION_ID   optional  Square location (default Joe's)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const PORT = process.env.PORT || 3000;
const SITE_ROOT = path.resolve(__dirname, '..');
const CANONICAL_HOST = process.env.CANONICAL_HOST || 'locoacresfarm.com';
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const HOST_EMAIL = (process.env.HOST_EMAIL || 'locoacresfarm@yahoo.com,jdkill1760@gmail.com')
  .split(',').map(s => s.trim()).filter(Boolean);
// Backup copy of every order, in case the host's mailbox filters one out.
const BACKUP_EMAIL = (process.env.BACKUP_EMAIL || 'info@airoxlab.com').split(',').map(s => s.trim()).filter(Boolean);
const FROM_EMAIL = process.env.FROM_EMAIL || 'Loco Acres Farm <orders@airoxlab.com>';
// Farm Books: each order is also copied into Joe's bookkeeping portal when the secret is set.
const FARMBOOKS_URL = process.env.FARMBOOKS_WEBHOOK_URL ||
  'https://loco-acre-farm-expense-tracker.apps.airoxlab.com/api/webhooks/website-order';
const FARMBOOKS_SECRET = process.env.FARMBOOKS_WEBHOOK_SECRET || '';
const ALLOWED_ORIGIN = (process.env.ALLOWED_ORIGIN ||
  'https://locoacresfarm.com,https://www.locoacresfarm.com')
  .split(',').map(s => s.trim()).filter(Boolean);

const PHONE = '419-917-1706';
const ADDRESS = '1760 Woodville Rd, Millbury, OH 43447';
const DEPOSIT = 20;
const BIRDS = { Turkey: '$5/lb', Goose: '$9/lb', Duck: '$7/lb' };
// Birds that can't be ordered any more this year (the order pages hide them too).
const SOLD_OUT = ['Turkey'];
// Shop prices live here (the order page shows the same list). price: null = "we'll text you the price".
const SHOP = {
  'honey-1lb':       { name: 'Raw honey, 1 lb (squeeze bottle)', price: 10 },
  'honey-1lb-glass': { name: 'Raw honey, 1 lb (glass)', price: 10, jar: 2, jarName: 'Glass jar' },
  'honey-2lb':       { name: 'Raw honey, 2 lb (squeeze bottle)', price: 20 },
  'honey-2lb-glass': { name: 'Raw honey, 2 lb (glass)', price: 20, jar: 2, jarName: 'Glass jar' },
  'honey-quart':     { name: 'Raw honey, quart (3 lb, glass)', price: 28, jar: 2 },
  'honey-halfgal':   { name: 'Raw honey, half gallon (6 lb, glass)', price: 58, jar: 2 },
  'jam-peach-habanero':      { name: 'Peach habanero jam (8 oz)', price: 7 },
  'jam-strawberry-habanero': { name: 'Strawberry habanero jam (8 oz)', price: 7 },
  'jam-strawberry':          { name: 'Strawberry jam (8 oz)', price: 7 },
  'jam-peach':               { name: 'Peach jam (8 oz)', price: 7 },
  'jam-strawberry-jalapeno': { name: 'Strawberry jalapeño jam (8 oz)', price: 7 },
  'pumpkin-roll':            { name: "Margie's pumpkin roll (2 lb)", price: 15 },
};
const SQUARE_TOKEN = process.env.SQUARE_ACCESS_TOKEN || '';
const SQUARE_LOCATION = process.env.SQUARE_LOCATION_ID || 'GVH1SWAAGEE0S';
const HOLIDAYS = {
  Thanksgiving: 'Pickup starts Monday, November 23',
  Christmas: 'Pickup on Monday, December 21',
};
// ---- Update these each year, together with the dates on the two holiday pages ----
// Last day to order, and last day a spare turkey could still be picked up (Ohio time).
const ORDERS_CLOSE = { Thanksgiving: '2026-11-20', Christmas: '2026-12-18' };
const SPARES_CLOSE = { Thanksgiving: '2026-11-25', Christmas: '2026-12-21' };
const todayInOhio = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());

/* ---------- helpers ---------- */

const esc = s => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function send(res, status, obj, origin) {
  const headers = { 'Content-Type': 'application/json; charset=utf-8' };
  if (origin) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Vary'] = 'Origin';
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify(obj));
}

const extras = b => b.giblets && b.neck ? 'giblets and neck' : b.giblets ? 'giblets only, NO neck' : b.neck ? 'neck only, NO giblets' : 'NO giblets, NO neck';
const money = n => '$' + n.toFixed(2).replace(/\.00$/, '');
const shopLine = i => `${i.qty} × ${SHOP[i.id].name}${SHOP[i.id].price == null ? ' (price to follow)' : ` — ${money(i.qty * (SHOP[i.id].price + (SHOP[i.id].jar || 0)))}`}`;
const birdLine = b => `${b.qty} × ${b.bird}${b.size ? `, about ${b.size} lb` : ', any size'} (${extras(b)})`;

/* ---------- email templates ---------- */

const SHELL = (title, preheader, inner) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title></head>
<body style="margin:0;padding:0;background:#F3E9D2;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F3E9D2;padding:28px 12px">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#FFFCF3;border:1px solid #DFCFA4;border-radius:14px;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif">
${inner}
<tr><td style="background:#F3E9D2;padding:18px 28px;border-top:1px solid #DFCFA4;font-size:12px;line-height:1.6;color:#6E5F45;text-align:center">
Loco Acres Farm &middot; Joe &amp; Margie Kill<br>
${esc(ADDRESS)} &middot; <a href="tel:+14199171706" style="color:#C77B21;text-decoration:none">${esc(PHONE)}</a>
</td></tr>
</table></td></tr></table></body></html>`;

const HEADER = subtitle => `<tr><td style="background:#4A3216;padding:22px 28px">
<div style="font-size:19px;font-weight:700;color:#FFFCF3">Loco Acres Farm</div>
<div style="font-size:11px;letter-spacing:0.14em;text-transform:uppercase;color:#E9C27A;margin-top:3px">${esc(subtitle)}</div>
</td></tr>`;

function row(label, value, accent) {
  if (!value) return '';
  return `<tr>
<td style="padding:9px 0;border-bottom:1px solid #F3E9D2;font-size:13px;color:#6E5F45;width:36%;vertical-align:top">${esc(label)}</td>
<td style="padding:9px 0;border-bottom:1px solid #F3E9D2;font-size:15px;color:${accent ? '#A35A10' : '#33220E'};font-weight:${accent ? '700' : '500'};vertical-align:top">${esc(value)}</td>
</tr>`;
}

function hostEmail(d) {
  const count = d.birds.reduce((n, b) => n + b.qty, 0);
  const inner = `${HEADER('New holiday order')}
<tr><td style="padding:26px 28px 6px">
<p style="margin:0 0 4px;font-size:20px;font-weight:700;color:#4A3216">${esc(d.name)} ordered ${count} bird${count === 1 ? '' : 's'} for ${esc(d.holiday)}</p>
<p style="margin:0;font-size:15px;color:#6E5F45">${esc(HOLIDAYS[d.holiday])}</p>
</td></tr>
<tr><td style="padding:14px 28px 4px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
${d.birds.map((b, i) => row(i ? '' : 'Birds', birdLine(b), true)).join('')}
${row('Deposit due', `$${count * DEPOSIT} ($${DEPOSIT} per bird, paid through Square)`)}
${row('Phone', d.phone)}
${row('Email', d.email)}
</table></td></tr>
${d.notes ? `<tr><td style="padding:14px 28px 0">
<div style="font-size:13px;color:#6E5F45;margin-bottom:6px">Notes</div>
<div style="background:#FBF3E1;border-left:3px solid #C77B21;border-radius:0 8px 8px 0;padding:13px 15px;font-size:15px;color:#33220E;line-height:1.6">${esc(d.notes).replace(/\n/g, '<br>')}</div>
</td></tr>` : ''}
<tr><td style="padding:22px 28px 26px">
<a href="tel:${esc(d.phone.replace(/[^\d+]/g, ''))}" style="background:#C77B21;color:#FFFCF3;text-decoration:none;padding:12px 24px;border-radius:999px;font-weight:600;font-size:15px;display:inline-block">Call ${esc(d.name.split(' ')[0])}</a>
<a href="sms:${esc(d.phone.replace(/[^\d+]/g, ''))}" style="color:#A35A10;text-decoration:none;font-weight:600;font-size:15px;padding:12px 10px;display:inline-block">Or text them</a>
<p style="margin:14px 0 0;font-size:13px;color:#6E5F45">Check your Square app to confirm the deposit came through.</p>
</td></tr>`;
  return SHELL('New holiday order', `${d.name}: ${d.birds.map(birdLine).join('; ')}`, inner);
}

function customerEmail(d) {
  const count = d.birds.reduce((n, b) => n + b.qty, 0);
  const inner = `${HEADER('Order received')}
<tr><td style="padding:26px 28px 6px">
<p style="margin:0 0 10px;font-size:20px;font-weight:700;color:#4A3216">Thanks, ${esc(d.name.split(' ')[0])}! We have your ${esc(d.holiday)} order.</p>
<p style="margin:0;font-size:15px;line-height:1.65;color:#33220E">Your order is held once your $${count * DEPOSIT} deposit ($${DEPOSIT} per bird) is paid through Square. Orders are filled in the order they are received, and we can't guarantee an exact size. Deposits are refundable until ${d.holiday === 'Christmas' ? 'December 14' : 'November 16'}, but not after. Questions? Call <a href="tel:+14199171706" style="color:#A35A10;font-weight:600;text-decoration:none">${esc(PHONE)}</a>.</p>
</td></tr>
<tr><td style="padding:18px 28px 4px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
${d.birds.map((b, i) => row(i ? '' : 'Your order', `${birdLine(b)} (${BIRDS[b.bird]})`, true)).join('')}
${row('Pickup', HOLIDAYS[d.holiday])}
${row('Where', ADDRESS + ' (local pickup only)')}
</table></td></tr>
<tr><td style="padding:20px 28px 26px;font-size:14px;line-height:1.6;color:#6E5F45">
The final price is set by the weight of your bird at pickup, less your deposit.
</td></tr>`;
  return SHELL(`Your ${d.holiday} order at Loco Acres Farm`, `Pickup: ${HOLIDAYS[d.holiday]}`, inner);
}

function shopTotals(items) {
  const priced = items.filter(i => SHOP[i.id].price != null);
  const total = priced.reduce((n, i) => n + i.qty * (SHOP[i.id].price + (SHOP[i.id].jar || 0)), 0);
  return { total, unpriced: items.some(i => SHOP[i.id].price == null) };
}

function shopHostEmail(d, t) {
  const inner = `${HEADER('New shop order')}
<tr><td style="padding:26px 28px 6px">
<p style="margin:0 0 4px;font-size:20px;font-weight:700;color:#4A3216">${esc(d.name)} ordered from the shop</p>
<p style="margin:0;font-size:14px;color:#6E5F45">${t.total ? `Paying ${money(t.total)} upfront${d.checkout ? ' through Square' : ''}.` : ''}${t.unpriced ? ' Some items need a price: text the customer their total.' : ''}</p>
</td></tr>
<tr><td style="padding:18px 28px 26px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
${d.items.map((i, n) => row(n ? '' : 'Order', shopLine(i), true)).join('')}
${row('Pay now', t.total ? money(t.total) : '')}
${row('Phone', d.phone)}
${row('Email', d.email)}
${row('Notes', d.notes)}
</table></td></tr>`;
  return SHELL('New shop order', `${d.name}: ${d.items.map(shopLine).join('; ')}`, inner);
}

function shopCustomerEmail(d, t) {
  const inner = `${HEADER('Order received')}
<tr><td style="padding:26px 28px 6px">
<p style="margin:0 0 10px;font-size:20px;font-weight:700;color:#4A3216">Thanks, ${esc(d.name.split(' ')[0])}! We have your order.</p>
<p style="margin:0;font-size:15px;line-height:1.65;color:#33220E">Orders are paid in full before pickup.${t.total ? ` Your total for the priced items is <b>${money(t.total)}</b>.` : ''}${t.unpriced ? " We'll text you the price for the rest." : ''} We'll let you know when it's ready to pick up. Questions? Call <a href="tel:+14199171706" style="color:#A35A10;font-weight:600;text-decoration:none">${esc(PHONE)}</a>.</p>
</td></tr>
<tr><td style="padding:18px 28px 26px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
${d.items.map((i, n) => row(n ? '' : 'Your order', shopLine(i), true)).join('')}
${row('Where', ADDRESS + ' (local pickup only)')}
</table></td></tr>`;
  return SHELL('Your order at Loco Acres Farm', 'Honey, jams and pumpkin rolls from Loco Acres Farm', inner);
}

// A Square checkout for the exact total of the priced items. Returns its URL, or null.
async function squareCheckout(d) {
  if (!SQUARE_TOKEN) return null;
  const cents = n => ({ amount: Math.round(n * 100), currency: 'USD' });
  const lines = [];
  for (const i of d.items) {
    const p = SHOP[i.id];
    if (p.price == null) continue;
    lines.push({ name: p.name, quantity: String(i.qty), base_price_money: cents(p.price) });
    if (p.jar) lines.push({ name: p.jarName || 'Glass jar deposit', quantity: String(i.qty), base_price_money: cents(p.jar) });
  }
  if (!lines.length) return null;
  return squareLink(d, lines, 'Shop order');
}

// A Square checkout for the bird deposits, carrying the customer's name so Joe can tell whose it is.
async function depositCheckout(d) {
  if (!SQUARE_TOKEN) return null;
  const count = d.birds.reduce((n, b) => n + b.qty, 0);
  return squareLink(d, [{ name: 'Holiday Bird Deposit', quantity: String(count), base_price_money: { amount: DEPOSIT * 100, currency: 'USD' } }], `${d.holiday} bird deposit`);
}

async function squareLink(d, lines, label) {
  const digits = d.phone.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  const body = {
    idempotency_key: require('crypto').randomUUID(),
    order: { location_id: SQUARE_LOCATION, line_items: lines },
    checkout_options: { allow_tipping: false, ask_for_shipping_address: false },
    payment_note: `${label}: ${d.name}, ${d.phone}`.slice(0, 500),
    pre_populated_data: {
      ...(d.email ? { buyer_email: d.email } : {}),
      ...(digits.length === 10 ? { buyer_phone_number: '+1' + digits } : {}),
    },
  };
  try {
    const r = await fetch('https://connect.squareup.com/v2/online-checkout/payment-links', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${SQUARE_TOKEN}`, 'Content-Type': 'application/json', 'Square-Version': '2025-01-23' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { console.error('Square checkout', r.status, JSON.stringify(j.errors || j)); return null; }
    return j.payment_link && j.payment_link.url || null;
  } catch (e) {
    console.error('Square unreachable:', e.message);
    return null;
  }
}

function parseShop(d) {
  const seen = {};
  for (const i of Array.isArray(d.items) ? d.items.slice(0, 20) : []) {
    const id = clean(i && i.id, 40);
    if (!SHOP[id]) continue;
    seen[id] = Math.min(20, (seen[id] || 0) + Math.max(0, parseInt(i && i.qty, 10) || 0));
  }
  return {
    items: Object.keys(seen).filter(id => seen[id] > 0).map(id => ({ id, qty: seen[id] })),
    name: clean(d.name, 120), phone: clean(d.phone, 40), email: clean(d.email, 200), notes: clean(d.notes, 2000),
  };
}

function sparesEmail(d) {
  const inner = `${HEADER('Turkey spares list')}
<tr><td style="padding:26px 28px 26px">
<p style="margin:0 0 8px;font-size:18px;font-weight:700;color:#4A3216">${esc(d.name)} joined the turkey spares list</p>
<p style="margin:0 0 12px;font-size:14px;color:#6E5F45">If a turkey frees up, text the people on the list in the order they signed up.</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
${row('Holiday', d.holiday, true)}
${row('Turkeys', String(d.qty))}
${row('Size', d.size ? `about ${d.size} lb` : 'any size')}
${row('Phone', d.phone)}
${row('Email', d.email)}
${row('Notes', d.notes)}
</table></td></tr>`;
  return SHELL('Turkey spares list', `${d.name} ${d.phone}`, inner);
}

function waitlistEmail(d) {
  const inner = `${HEADER('Holiday order list')}
<tr><td style="padding:26px 28px 26px">
<p style="margin:0 0 8px;font-size:18px;font-weight:700;color:#4A3216">${esc(d.name || 'Someone')} wants to hear when holiday orders open</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
${row('Phone', d.phone, true)}
${row('Interested in', d.notes)}
</table></td></tr>`;
  return SHELL('Holiday order list', `${d.name || ''} ${d.phone}`, inner);
}

/* ---------- Resend ---------- */

async function sendMail(payload) {
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Resend ${r.status}: ${JSON.stringify(body)}`);
  return body;
}

// Copy an order into Farm Books, in the background: the emails already went out, so the customer never
// waits for it. Tries again when Farm Books is down or restarting (it ignores repeats of the same order),
// and emails us if the order never got there.
const FARMBOOKS_WAITS = (process.env.FARMBOOKS_RETRY_MS || '0,3000,15000,60000').split(',').map(Number);
async function sendToFarmBooks(data, url = FARMBOOKS_URL) {
  if (!FARMBOOKS_SECRET) return;
  let why = '';
  for (const wait of FARMBOOKS_WAITS) {
    if (wait) await new Promise(r => setTimeout(r, wait));
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-webhook-secret': FARMBOOKS_SECRET },
        body: JSON.stringify(data),
        signal: AbortSignal.timeout(8000),
      });
      if (r.ok) return;
      why = `${r.status} ${(await r.text().catch(() => '')).slice(0, 300)}`;
      if (r.status < 500 && r.status !== 429) break; // it said no: asking again won't help
    } catch (e) {
      why = e.message;
    }
    console.error('Farm Books:', why);
  }
  console.error('Farm Books gave up:', why);
  await sendMail({
    from: FROM_EMAIL, to: BACKUP_EMAIL,
    subject: `Not in Farm Books: website order from ${data.name}`,
    html: SHELL('Not in Farm Books', data.name, `${HEADER('Not in Farm Books')}
<tr><td style="padding:26px 28px 26px">
<p style="margin:0 0 12px;font-size:15px;color:#33220E">This order was emailed as usual but could not be copied into Farm Books. Please add it there by hand.</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
${row('Name', data.name)}${row('Phone', data.phone)}${row('Reason', why)}
${row('Order', JSON.stringify(data.items || data.birds || data).slice(0, 1500))}
</table></td></tr>`),
  }).catch(e => console.error('Farm Books alert failed:', e.message));
}

/* ---------- static site ---------- */

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.xml': 'application/xml; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
};
const COMPRESS = new Set(['.html', '.css', '.js', '.json', '.xml', '.txt', '.svg', '.webmanifest']);
// Never serve these, even though they sit in the repo.
const PRIVATE = /^\/(server|screenshots|google-product-photos|node_modules)(\/|$)|\/\.|^\/(README\.md|CNAME|package(-lock)?\.json|Dockerfile)$/i;

function serveFile(req, res, file, status) {
  const ext = path.extname(file).toLowerCase();
  const headers = {
    'Content-Type': TYPES[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=604800',
    'X-Content-Type-Options': 'nosniff',
  };
  const gzip = COMPRESS.has(ext) && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  if (gzip) { headers['Content-Encoding'] = 'gzip'; headers['Vary'] = 'Accept-Encoding'; }
  res.writeHead(status, headers);
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(file);
  stream.on('error', () => res.end());
  (gzip ? stream.pipe(zlib.createGzip()) : stream).pipe(res);
}

function notFound(req, res) {
  const page = path.join(SITE_ROOT, '404.html');
  if (fs.existsSync(page)) return serveFile(req, res, page, 404);
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
}

function serveStatic(req, res) {
  let urlPath;
  try { urlPath = decodeURIComponent(req.url.split('?')[0].split('#')[0]); } catch { return notFound(req, res); }
  if (urlPath.includes('\0') || PRIVATE.test(urlPath)) return notFound(req, res);

  const file = path.resolve(SITE_ROOT, '.' + urlPath);
  if (file !== SITE_ROOT && !file.startsWith(SITE_ROOT + path.sep)) return notFound(req, res);

  fs.stat(file, (err, st) => {
    if (!err && st.isDirectory()) {
      // /raw-honey-millbury-ohio -> /raw-honey-millbury-ohio/ so relative links resolve
      if (!urlPath.endsWith('/')) {
        const q = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
        res.writeHead(301, { Location: urlPath + '/' + q });
        return res.end();
      }
      const index = path.join(file, 'index.html');
      return fs.stat(index, (e2, st2) => (!e2 && st2.isFile() ? serveFile(req, res, index, 200) : notFound(req, res)));
    }
    if (!err && st.isFile()) return serveFile(req, res, file, 200);
    notFound(req, res);
  });
}

/* ---------- server ---------- */

const clean = (v, n = 1000) => String(v == null ? '' : v).trim().slice(0, n);

function parseOrder(d) {
  const birds = (Array.isArray(d.birds) ? d.birds : []).slice(0, 10).map(b => ({
    bird: clean(b && b.bird, 20),
    qty: Math.max(1, Math.min(20, parseInt(b && b.qty, 10) || 1)),
    size: clean(b && b.size, 20).replace(/[^\d.\-– ]/g, ''),
    giblets: !b || b.giblets !== false,
    neck: !b || b.neck !== false,
  })).filter(b => BIRDS[b.bird]);
  return {
    holiday: clean(d.holiday, 20), name: clean(d.name, 120), phone: clean(d.phone, 40),
    email: clean(d.email, 200), notes: clean(d.notes, 2000), birds,
  };
}

const server = http.createServer((req, res) => {
  // One address for Google: www.locoacresfarm.com -> locoacresfarm.com
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(':')[0].toLowerCase();
  if (host === 'www.' + CANONICAL_HOST) {
    res.writeHead(301, { Location: `https://${CANONICAL_HOST}${req.url}` });
    return res.end();
  }

  // Everything that isn't the API is the website.
  if (!req.url.startsWith('/api/') && (req.method === 'GET' || req.method === 'HEAD')) {
    return serveStatic(req, res);
  }

  const origin = req.headers.origin;
  const allowed = origin && ALLOWED_ORIGIN.includes(origin) ? origin : null;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': allowed || ALLOWED_ORIGIN[0],
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin',
    });
    return res.end();
  }

  if (req.method === 'GET' && (req.url === '/health' || req.url === '/api/health')) {
    return send(res, 200, { ok: true, configured: Boolean(RESEND_API_KEY) }, allowed);
  }

  const isOrder = req.url.startsWith('/api/holiday-order');
  const isWaitlist = req.url.startsWith('/api/holiday-waitlist');
  const isShop = req.url.startsWith('/api/shop-order');
  const isSpares = req.url.startsWith('/api/turkey-spares');
  if (req.method !== 'POST' || !(isOrder || isWaitlist || isShop || isSpares)) {
    return send(res, 404, { error: 'Not found' }, allowed);
  }

  let raw = '';
  let tooBig = false;
  req.on('data', c => {
    raw += c;
    if (raw.length > 20000) { tooBig = true; req.destroy(); }
  });

  req.on('end', async () => {
    if (tooBig) return send(res, 413, { error: 'Too large' }, allowed);

    let d;
    try { d = JSON.parse(raw || '{}'); } catch { return send(res, 400, { error: 'Bad JSON' }, allowed); }

    // Honeypot: real customers never fill this hidden field.
    if (d.website) return send(res, 200, { ok: true }, allowed);

    const data = parseOrder(d);
    if (!RESEND_API_KEY) {
      console.error('RESEND_API_KEY is not set');
      return send(res, 500, { error: 'Orders are not configured on the server.' }, allowed);
    }

    if (isShop) {
      const shop = parseShop(d);
      if (!shop.items.length) return send(res, 400, { error: 'Please pick at least one item.' }, allowed);
      if (!shop.name || shop.phone.replace(/\D/g, '').length < 10) return send(res, 400, { error: 'Please add your name and phone number.' }, allowed);
      if (shop.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(shop.email)) return send(res, 400, { error: 'That email address does not look right.' }, allowed);
      const t = shopTotals(shop.items);
      shop.checkout = await squareCheckout(shop);
      try {
        await sendMail({
          from: FROM_EMAIL, to: HOST_EMAIL, bcc: BACKUP_EMAIL,
          ...(shop.email ? { reply_to: shop.email } : {}),
          subject: `Shop order — ${shop.name} — ${shop.items.map(shopLine).join('; ')}`.slice(0, 250),
          html: shopHostEmail(shop, t),
        });
      } catch (e) {
        console.error('shop order send failed:', e.message);
        return send(res, 502, { error: 'Could not send right now.' }, allowed);
      }
      // Copy it into Farm Books so it shows up with Joe's orders (the card payment then lands on it).
      void sendToFarmBooks({
        items: shop.items.map(i => ({
          name: SHOP[i.id].name,
          qty: i.qty,
          price_cents: SHOP[i.id].price == null ? null : Math.round((SHOP[i.id].price + (SHOP[i.id].jar || 0)) * 100),
        })),
        name: shop.name, phone: shop.phone, email: shop.email, notes: shop.notes,
      });
      if (shop.email) {
        try {
          await sendMail({ from: FROM_EMAIL, to: [shop.email], reply_to: HOST_EMAIL, subject: 'Your order at Loco Acres Farm', html: shopCustomerEmail(shop, t) });
        } catch (e) {
          console.error('shop confirmation failed:', e.message);
        }
      }
      return send(res, 200, { ok: true, total: t.total, unpriced: t.unpriced, checkout: shop.checkout }, allowed);
    }

    if (isSpares) {
      const sp = {
        holiday: clean(d.holiday, 20), qty: Math.max(1, Math.min(5, parseInt(d.qty, 10) || 1)),
        size: clean(d.size, 20).replace(/[^\d.\-– ]/g, ''), name: data.name, phone: data.phone, email: data.email, notes: data.notes,
      };
      if (!HOLIDAYS[sp.holiday]) return send(res, 400, { error: 'Please pick Thanksgiving or Christmas.' }, allowed);
      if (todayInOhio() > SPARES_CLOSE[sp.holiday]) return send(res, 410, { error: `The ${sp.holiday} spares list is closed. Leave your number on our holiday page and we'll text you when next year's orders open.` }, allowed);
      if (!sp.name || sp.phone.replace(/\D/g, '').length < 10) return send(res, 400, { error: 'Please add your name and phone number.' }, allowed);
      if (sp.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(sp.email)) return send(res, 400, { error: 'That email address does not look right.' }, allowed);
      try {
        await sendMail({
          from: FROM_EMAIL, to: HOST_EMAIL, bcc: BACKUP_EMAIL, ...(sp.email ? { reply_to: sp.email } : {}),
          subject: `Turkey spares list — ${sp.name} — ${sp.qty} for ${sp.holiday}`, html: sparesEmail(sp),
        });
      } catch (e) {
        console.error('spares send failed:', e.message);
        return send(res, 502, { error: 'Could not send right now.' }, allowed);
      }
      void sendToFarmBooks({ ...sp, bird: 'turkey' }, FARMBOOKS_URL.replace(/website-order$/, 'spares-list'));
      return send(res, 200, { ok: true }, allowed);
    }

    try {
      if (isWaitlist) {
        if (!data.phone) return send(res, 400, { error: 'Please add a phone number.' }, allowed);
        await sendMail({ from: FROM_EMAIL, to: HOST_EMAIL, bcc: BACKUP_EMAIL, subject: `Holiday order list — ${data.name || data.phone}`, html: waitlistEmail(data) });
        return send(res, 200, { ok: true }, allowed);
      }

      const missing = [];
      if (!HOLIDAYS[data.holiday]) missing.push('holiday');
      if (!data.birds.length) missing.push('bird');
      if (!data.name) missing.push('name');
      if (!data.phone) missing.push('phone');
      if (missing.length) return send(res, 400, { error: 'Missing: ' + missing.join(', ') }, allowed);
      if (todayInOhio() > ORDERS_CLOSE[data.holiday]) return send(res, 410, { error: `${data.holiday} orders are closed for this year. Questions? Call 419-917-1706.` }, allowed);
      const gone = data.birds.find(b => SOLD_OUT.includes(b.bird));
      if (gone) return send(res, 410, { error: `Sorry, we're sold out of ${gone.bird.toLowerCase()}s for this year. Join the spares list on our website, or call 419-917-1706.` }, allowed);
      if (data.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(data.email)) {
        return send(res, 400, { error: 'That email address does not look right.' }, allowed);
      }

      const count = data.birds.reduce((n, b) => n + b.qty, 0);
      const checkout = await depositCheckout(data);
      await sendMail({
        from: FROM_EMAIL,
        to: HOST_EMAIL,
        bcc: BACKUP_EMAIL,
        ...(data.email ? { reply_to: data.email } : {}),
        subject: `${data.holiday} order — ${data.name} — ${data.birds.map(birdLine).join('; ')}`,
        html: hostEmail(data),
      });

      void sendToFarmBooks(data);

      // Customer confirmation is a courtesy: never fail the order over it.
      if (data.email) {
        try {
          await sendMail({
            from: FROM_EMAIL,
            to: [data.email],
            reply_to: HOST_EMAIL,
            subject: `Your ${data.holiday} order at Loco Acres Farm`,
            html: customerEmail(data),
          });
        } catch (e) {
          console.error('customer confirmation failed:', e.message);
        }
      }

      return send(res, 200, { ok: true, deposit: count * DEPOSIT, birds: count, checkout }, allowed);
    } catch (e) {
      console.error('order send failed:', e.message);
      return send(res, 502, { error: 'Could not send right now.' }, allowed);
    }
  });
});

server.listen(PORT, () => {
  console.log(`Loco Acres holiday order API on :${PORT}`);
  if (!RESEND_API_KEY) console.warn('WARNING: RESEND_API_KEY not set — sends will fail.');
  if (!FARMBOOKS_SECRET) console.warn('WARNING: FARMBOOKS_WEBHOOK_SECRET not set — orders will not reach Farm Books.');
});
