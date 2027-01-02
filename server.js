// Andy's Shoe Supply — store backend
// Endpoints: health, likes, reviews (purchase-gated, Maria's rule), Stripe checkout + webhook, USPS rates + labels, inventory,
// customer emails via Resend (welcome, purchase confirmation + review invite, admin promos).
// Secrets come ONLY from environment variables (see .env.example). Never hardcode keys.

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const zlib = require('zlib');
const bcrypt = require('bcryptjs');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite'); // built-in, no native build needed

const app = express();
const PORT = process.env.PORT || 8080;
const STORE_ORIGIN = process.env.STORE_ORIGIN || '*'; // set to the store's public URL in prod
const SHIP_FROM_ZIP = process.env.SHIP_FROM_ZIP || '79045'; // Hereford, TX

app.use(cors({ origin: STORE_ORIGIN === '*' ? true : STORE_ORIGIN }));
// Stripe webhook needs the raw body: mount it BEFORE express.json()
app.post('/api/webhooks/stripe', express.raw({ type: 'application/json' }), onStripeWebhook);
// The cron sales-ledger ingest posts the FULL ledger (~490 rows) in one
// body; at ~320KB it outgrew the global 256kb parser and every push failed
// with HTTP 413 (panel froze on stale totals, found 2026-12-17). Give that
// one endpoint a bigger parser; everything else keeps the tight limit.
app.use('/api/cron/sales-ingest', express.json({ limit: '4mb' }));
// Same reason: attaching a print-ready label file (base64 PDF/PNG) to an
// order outgrows the global 256kb parser.
app.use('/api/cron/orders/attach-label-file', express.json({ limit: '4mb' }));
app.use(express.json({ limit: '256kb' }));

// ---------- Admin protection (private orders panel) ----------
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
function requireAdmin(req, res, next) {
  if (!ADMIN_TOKEN) return res.status(503).json({ error: 'admin not configured' });
  const t = req.get('x-admin-token') || req.query.token || '';
  const a = Buffer.from(t), b = Buffer.from(ADMIN_TOKEN);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b))
    return res.status(401).json({ error: 'unauthorized' });
  next();
}

// ---------- Catalog (price truth lives here, validated server-side) ----------
const CATALOG_PATH = process.env.CATALOG_PATH || path.join(__dirname, 'products_full.json');
let CATALOG = [];
try {
  const raw = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
  CATALOG = Array.isArray(raw) ? raw : raw.products || [];
  console.log(`Catalog loaded: ${CATALOG.length} products from ${CATALOG_PATH}`);
} catch (e) {
  console.warn('Catalog not found, starting empty:', e.message);
}
const byId = new Map(CATALOG.map(p => [String(p.id || p.itemId), p]));
// Title history (backfill, 2026-12-17): id -> title for products that have
// LEFT the live catalog (sold/removed). Carts store only the product id, so
// without this the admin panel showed the raw eBay id for any cart whose
// shoe was later sold (Maria's report: carts reading "920006136903 x 1").
// Generated once from the products_full backups (title_history.json);
// the per-item snapshot and the live catalog both win over this map.
const titleHistory = new Map();
try {
  const th = JSON.parse(fs.readFileSync(path.join(__dirname, 'title_history.json'), 'utf8'));
  for (const [id, t] of Object.entries(th)) if (t) titleHistory.set(String(id), String(t));
  console.log(`Title history loaded: ${titleHistory.size} entries`);
} catch { /* optional file — titles fall back to the raw id */ }
const priceOf = (p) => Number(p.price ?? p.currentPrice ?? 0);
const DISCOUNT = 0.15; // 15% off eBay price on direct store
// Catalog price truth: p.price is the eBay price as a TEXT string ("$21.19");
// p.price_direct is the numeric 15%-off direct-store price this shop charges
// (the Payment Link builder uses it too). The legacy priceOf() turns "$21.19"
// into NaN, so anything money-facing must go through storePriceOf().
// Maria's fixed store prices (exception to 85% of eBay, e.g. Yeezy YS-01 $40
// on 2026-12-14): price_overrides.json wins over catalog price_direct, so a
// catalog sync reverting to 85% cannot change what checkout charges.
let PRICE_OVERRIDES = {};
try { PRICE_OVERRIDES = JSON.parse(fs.readFileSync(path.join(__dirname, 'price_overrides.json'), 'utf8')); } catch {}
const storePriceOf = (p) => {
  const ov = PRICE_OVERRIDES[String(p?.id || p?.itemId)];
  const od = Number(ov?.price_direct);
  if (Number.isFinite(od) && od > 0) return od;
  const d = Number(p?.price_direct);
  if (Number.isFinite(d) && d > 0) return d;
  const e = Number(String(p?.price ?? '').replace(/[^0-9.]/g, ''));
  return Number.isFinite(e) && e > 0 ? e * (1 - DISCOUNT) : 0;
};
// The numeric eBay price (p.price is a text string like "$69.00").
const ebayPriceOf = (p) => {
  const e = Number(String(p?.price ?? '').replace(/[^0-9.]/g, ''));
  return Number.isFinite(e) ? e : 0;
};

// ---------- Database ----------
const DB_PATH = process.env.DB_PATH || './store.db';
// Render's free plan wipes the local disk on every restart/redeploy.
// Restore the latest snapshot from Cloudflare R2 first (no-op if R2 isn't configured).
try {
  require('child_process').execFileSync(process.execPath, [path.join(__dirname, 'r2restore.js')], { stdio: 'inherit', timeout: 45000 });
} catch (e) { console.warn('DB restore step failed, continuing with local DB'); }
const db = new DatabaseSync(DB_PATH);
db.exec(`
  CREATE TABLE IF NOT EXISTS likes (product_id TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS like_votes (product_id TEXT, voter TEXT, PRIMARY KEY (product_id, voter));
  CREATE TABLE IF NOT EXISTS reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT, product_id TEXT NOT NULL,
    name TEXT NOT NULL, rating INTEGER NOT NULL, text TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), approved INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS inventory (product_id TEXT PRIMARY KEY, qty INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT, stripe_session TEXT UNIQUE,
    email TEXT, items TEXT NOT NULL, amount_total INTEGER NOT NULL,
    ship_to TEXT, tracking_number TEXT, label_url TEXT,
    notified INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL, name TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL
  );
`);
// Migration: users.unsubscribed (promo opt-out flag). Safe to run on every boot.
try {
  const userCols = db.prepare('PRAGMA table_info(users)').all().map(c => c.name);
  if (!userCols.includes('unsubscribed')) {
    db.exec('ALTER TABLE users ADD COLUMN unsubscribed INTEGER NOT NULL DEFAULT 0');
    console.log('migration: users.unsubscribed column added');
  }
} catch (e) { console.warn('migration users.unsubscribed skipped:', e.message); }
// Migration: orders.label_data / orders.label_mime (2026-12-18) — the
// print-ready 4x6 PDF of an order's shipping label, stored in the DB so the
// admin panel can print the REAL label even when it was bought outside the
// backend (e.g. in the Shippo dashboard, like Order #1) and the provider
// URL was never recorded. Safe to run on every boot.
try {
  const orderCols = db.prepare('PRAGMA table_info(orders)').all().map(c => c.name);
  if (!orderCols.includes('label_data')) {
    db.exec('ALTER TABLE orders ADD COLUMN label_data TEXT');
    console.log('migration: orders.label_data column added');
  }
  if (!orderCols.includes('label_mime')) {
    db.exec('ALTER TABLE orders ADD COLUMN label_mime TEXT');
    console.log('migration: orders.label_mime column added');
  }
} catch (e) { console.warn('migration orders.label_data skipped:', e.message); }
// Migration: users.favorite_brand + users.favorite_size (2026-10-10) —
// optional preferences from the Create Account form, used to personalize
// the "new arrivals" digest emails. Safe to run on every boot.
try {
  const userCols = db.prepare('PRAGMA table_info(users)').all().map(c => c.name);
  if (!userCols.includes('favorite_brand')) {
    db.exec('ALTER TABLE users ADD COLUMN favorite_brand TEXT NOT NULL DEFAULT \'\'');
    console.log('migration: users.favorite_brand column added');
  }
  if (!userCols.includes('favorite_size')) {
    db.exec('ALTER TABLE users ADD COLUMN favorite_size TEXT NOT NULL DEFAULT \'\'');
    console.log('migration: users.favorite_size column added');
  }
} catch (e) { console.warn('migration users.preferences skipped:', e.message); }
// Migration: email verification (2026-10-10, Maria) — new accounts must
// confirm their email before the account becomes active. Existing users
// are grandfathered as verified. Safe to run on every boot.
try {
  const uCols3 = db.prepare('PRAGMA table_info(users)').all().map(c => c.name);
  if (!uCols3.includes('email_verified')) {
    db.exec('ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0');
    db.exec('UPDATE users SET email_verified = 1');
    console.log('migration: users.email_verified column added (existing users grandfathered)');
  }
  if (!uCols3.includes('verify_token')) {
    db.exec('ALTER TABLE users ADD COLUMN verify_token TEXT');
    console.log('migration: users.verify_token column added');
  }
  if (!uCols3.includes('verify_expires')) {
    db.exec('ALTER TABLE users ADD COLUMN verify_expires TEXT');
    console.log('migration: users.verify_expires column added');
  }
} catch (e) { console.warn('migration users.email_verified skipped:', e.message); }
// Migration: users.terms_accepted_at + users.terms_version (2026-10-08) —
// when the customer accepted the Terms & Conditions at signup, and which
// version. Safe to run on every boot.
// when the customer accepted the Terms & Conditions at signup, and which
// version. Safe to run on every boot.
try {
  const uCols2 = db.prepare('PRAGMA table_info(users)').all().map(c => c.name);
  if (!uCols2.includes('terms_accepted_at')) {
    db.exec('ALTER TABLE users ADD COLUMN terms_accepted_at TEXT');
    console.log('migration: users.terms_accepted_at column added');
  }
  if (!uCols2.includes('terms_version')) {
    db.exec('ALTER TABLE users ADD COLUMN terms_version TEXT');
    console.log('migration: users.terms_version column added');
  }
} catch (e) { console.warn('migration users terms columns skipped:', e.message); }
// Reviews only after a purchase (Maria's rule, 2026-10-08): one unguessable
// review_tokens row per paid order. used_store gates the one-time store-wide
// review; per-product reuse is bounded by one review row per (token, product).
db.exec(`
  CREATE TABLE IF NOT EXISTS review_tokens (
    token TEXT PRIMARY KEY,
    order_id INTEGER,
    email TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    used_store INTEGER NOT NULL DEFAULT 0
  );
`);
// Migration: orders.fulfillment + orders.ship_charged_cents (dynamic checkout
// with calculated shipping, 2026-10-08). Safe to run on every boot.
try {
  const orderCols = db.prepare('PRAGMA table_info(orders)').all().map(c => c.name);
  if (!orderCols.includes('fulfillment')) {
    db.exec("ALTER TABLE orders ADD COLUMN fulfillment TEXT NOT NULL DEFAULT 'shipping'");
    console.log('migration: orders.fulfillment column added');
  }
  if (!orderCols.includes('ship_charged_cents')) {
    db.exec('ALTER TABLE orders ADD COLUMN ship_charged_cents INTEGER NOT NULL DEFAULT 0');
    console.log('migration: orders.ship_charged_cents column added');
  }
} catch (e) { console.warn('migration orders columns skipped:', e.message); }
// Migration: orders.shipped_notified + orders.delivered_notified (2026-10-15) —
// one-shot guards for the customer "on its way" and "delivered" emails, so a
// label re-buy or a repeated delivery check never emails the customer twice.
// Safe to run on every boot.
try {
  const oCols2 = db.prepare('PRAGMA table_info(orders)').all().map(c => c.name);
  if (!oCols2.includes('shipped_notified')) {
    db.exec('ALTER TABLE orders ADD COLUMN shipped_notified INTEGER NOT NULL DEFAULT 0');
    console.log('migration: orders.shipped_notified column added');
  }
  if (!oCols2.includes('delivered_notified')) {
    db.exec('ALTER TABLE orders ADD COLUMN delivered_notified INTEGER NOT NULL DEFAULT 0');
    console.log('migration: orders.delivered_notified column added');
  }
  if (!oCols2.includes('transit_notified')) {
    db.exec('ALTER TABLE orders ADD COLUMN transit_notified INTEGER NOT NULL DEFAULT 0');
    console.log('migration: orders.transit_notified column added');
  }
} catch (e) { console.warn('migration orders notify columns skipped:', e.message); }
// Migration: orders.gift_wrap + orders.gift_message (2026-11-08) — the gift
// wrap option Maria added to the storefront checkout ($4.99 per pair).
// Safe to run on every boot.
try {
  const oCols3 = db.prepare('PRAGMA table_info(orders)').all().map(c => c.name);
  if (!oCols3.includes('gift_wrap')) {
    db.exec('ALTER TABLE orders ADD COLUMN gift_wrap INTEGER NOT NULL DEFAULT 0');
    console.log('migration: orders.gift_wrap column added');
  }
  if (!oCols3.includes('gift_message')) {
    db.exec('ALTER TABLE orders ADD COLUMN gift_message TEXT');
    console.log('migration: orders.gift_message column added');
  }
} catch (e) { console.warn('migration orders gift columns skipped:', e.message); }
// Migration: like_votes.house (2026-10-15) — flags votes cast by the house
// (nocount-marked devices / house accounts) so they never move the public
// like counter. Pre-existing votes keep house=0: their voter ids are
// anonymous device ids never linked to an email, so house votes cast before
// this deploy cannot be identified retroactively.
try {
  const lvCols = db.prepare('PRAGMA table_info(like_votes)').all().map(c => c.name);
  if (!lvCols.includes('house')) {
    db.exec('ALTER TABLE like_votes ADD COLUMN house INTEGER NOT NULL DEFAULT 0');
    console.log('migration: like_votes.house column added');
  }
} catch (e) { console.warn('migration like_votes.house skipped:', e.message); }
// Server-side carts (2026-10-15): mirrored from the storefront so the owner
// can see live carts in /admin. One row per device (or account), only while
// the cart is non-empty.
db.exec(`CREATE TABLE IF NOT EXISTS carts (
  cart_key TEXT PRIMARY KEY,
  email TEXT,
  items TEXT NOT NULL DEFAULT '[]',
  item_count INTEGER NOT NULL DEFAULT 0,
  subtotal_cents INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);`);
// Migration: carts.reminder_sent_at (2026-12-01) — timestamp of the ONE
// abandoned-cart reminder email ever sent for this cart (Maria's rule:
// a single courtesy reminder per cart, never repeated). NULL = not sent.
try {
  const cartCols = db.prepare('PRAGMA table_info(carts)').all().map(c => c.name);
  if (!cartCols.includes('reminder_sent_at')) {
    db.exec('ALTER TABLE carts ADD COLUMN reminder_sent_at TEXT');
    console.log('migration: carts.reminder_sent_at column added');
  }
} catch (e) { console.warn('migration carts.reminder_sent_at skipped:', e.message); }
try {
  const reviewCols = db.prepare('PRAGMA table_info(reviews)').all().map(c => c.name);
  if (!reviewCols.includes('verified')) {
    db.exec('ALTER TABLE reviews ADD COLUMN verified INTEGER NOT NULL DEFAULT 0');
    console.log('migration: reviews.verified column added');
  }
  if (!reviewCols.includes('review_token')) {
    db.exec('ALTER TABLE reviews ADD COLUMN review_token TEXT');
    console.log('migration: reviews.review_token column added');
  }
} catch (e) { console.warn('migration reviews columns skipped:', e.message); }
// Reconcile inventory with the catalog on every startup (changed 2026-11-29:
// the old INSERT OR IGNORE seed froze each product's quantity at whatever the
// catalog said the FIRST time it was seen, so later catalog corrections never
// reached checkout — e.g. a Converse corrected 1 -> 4 from live eBay still
// sold as "Sold out" above qty 1. The catalog is the sync-maintained stock
// truth, so tracked quantities follow it; the webhook still decrements
// inventory between deploys as store orders come in.)
{
  const ins = db.prepare(`INSERT INTO inventory (product_id, qty) VALUES (?, ?)
    ON CONFLICT(product_id) DO UPDATE SET qty = excluded.qty`);
  for (const p of CATALOG) {
    const id = String(p.id || p.itemId);
    const q = Number(p.quantity ?? p.qty ?? 1);
    ins.run(id, Number.isFinite(q) ? q : 1);
  }
}
// ---------- Store settings (Maria edits her store from /admin) ----------
// JSON blobs persisted in SQLite so they survive restarts (the DB file is
// snapshotted to R2 like everything else). Keys: 'featured' (her Top
// sellers / New arrivals / Top picks choices) and 'overrides' (per-product
// price_direct / hidden set from the admin panel).
db.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)');
db.exec(`CREATE TABLE IF NOT EXISTS sales_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pedido TEXT UNIQUE NOT NULL,
  fecha TEXT, plataforma TEXT NOT NULL DEFAULT 'eBay',
  articulo TEXT, talla TEXT,
  precio REAL, envio_cobrado REAL DEFAULT 0, descuento REAL DEFAULT 0, impuesto REAL DEFAULT 0,
  comision REAL DEFAULT 0, ad_fee REAL DEFAULT 0, etiqueta REAL DEFAULT 0, ajuste REAL DEFAULT 0,
  neto_antes_costo REAL, costo_par REAL,
  nota TEXT, updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);`);
// Maria 2026-12-06: bruto recogido por venta (lo que pago el comprador:
// precio - descuento + envio cobrado + impuesto) para el total de /cuentas.
try { db.exec("ALTER TABLE sales_ledger ADD COLUMN bruto REAL"); } catch (e) {}
db.exec('CREATE TABLE IF NOT EXISTS visits (day TEXT NOT NULL, visitor TEXT NOT NULL, PRIMARY KEY (day, visitor))');
db.exec(`CREATE TABLE IF NOT EXISTS visit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL DEFAULT (datetime('now')),
  day TEXT NOT NULL,
  visitor TEXT NOT NULL,
  user_email TEXT,
  user_name TEXT,
  kind TEXT NOT NULL DEFAULT 'visit',
  path TEXT,
  product_id TEXT,
  product_title TEXT,
  referrer TEXT,
  device TEXT,
  browser TEXT,
  city TEXT,
  region TEXT,
  country TEXT
)`);
try { db.exec("ALTER TABLE visit_events ADD COLUMN hosting INTEGER"); } catch (e) {}
try { db.exec("ALTER TABLE visit_events ADD COLUMN isp TEXT"); } catch (e) {} // Maria 2026-12-01: separate real people from data-center machines in the activity feed
// One-time cleanup (2026-11-24, Maria: "no te pongas ahí tú"): drop the
// automated store-review visits from the activity feed's first day. Scoped to
// that day + desktop Chrome with no geolocation, which is the review browser.
try { db.prepare("DELETE FROM visit_events WHERE day = '2026-11-24' AND device = 'Computadora (Windows)' AND browser = 'Chrome' AND (city IS NULL OR city = '')").run(); } catch (e) {}
// One-time cleanup (2026-11-25): drop tonight's BFRIDAY checkout-test visit —
// the fresh test browser logged its first entry (Linux Chrome, geolocated to
// Amarillo) before the nocount mark took hold. Maria: "ya te dije que no las
// cuentes". Remove its daily-count row first, then the feed rows.
try { db.prepare("DELETE FROM visits WHERE day = '2026-11-25' AND visitor IN (SELECT visitor FROM visit_events WHERE day = '2026-11-25' AND device = 'Computadora (Linux)' AND browser = 'Chrome' AND city = 'Amarillo')").run(); } catch (e) {}
try { db.prepare("DELETE FROM visit_events WHERE day = '2026-11-25' AND device = 'Computadora (Linux)' AND browser = 'Chrome' AND city = 'Amarillo'").run(); } catch (e) {} // Maria 2026-11-24: per-visit detail for the admin "Actividad reciente" feed (who entered, device, city, what they viewed; subscriber name/email when signed in). Raw IPs are never stored.
db.exec('CREATE TABLE IF NOT EXISTS product_views (product_id TEXT NOT NULL, day TEXT NOT NULL, views INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (product_id, day))'); // Maria 2026-10-11: per-product views for admin 'Más vistos'
db.exec(`CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rating INTEGER,
  improve TEXT,
  product TEXT,
  name TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`); // Maria 2026-10-16: customer feedback from the printed thank-you card QR (andysshoesupply.com/feedback)
db.exec(`CREATE TABLE IF NOT EXISTS size_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  brand TEXT,
  model TEXT,
  product_id TEXT,
  size TEXT NOT NULL,
  phone TEXT,
  email TEXT,
  lang TEXT,
  source TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`); // Maria 2026-11-06: size waitlist «¿No está tu talla? Te aviso» — visitors ask to be notified when a size arrives
db.exec(`CREATE TABLE IF NOT EXISTS offers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id TEXT NOT NULL,
  product_title TEXT,
  size TEXT,
  listed_price REAL,
  amount REAL NOT NULL,
  name TEXT,
  email TEXT NOT NULL,
  phone TEXT,
  message TEXT,
  lang TEXT,
  status TEXT NOT NULL DEFAULT 'new',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`); // Maria 2026-11-28: customer offers
try { db.exec(`ALTER TABLE offers ADD COLUMN pay_token TEXT`); } catch {}
try { db.exec(`ALTER TABLE offers ADD COLUMN final_amount REAL`); } catch {} // agreed/countered price the pay link charges
try { db.exec(`ALTER TABLE offers ADD COLUMN pay_code TEXT`); } catch {} // short code: the customer can pay on the product page with email + code // offer accept/pay flow (2026-11-28)
try { db.exec(`ALTER TABLE offers ADD COLUMN round INTEGER DEFAULT 1`); } catch {} // eBay-style negotiation round (2026-11-28)
try { db.exec(`ALTER TABLE offers ADD COLUMN expires_at TEXT`); } catch {} // seller answers in 24h; a counter gives the buyer 96h (eBay timing) «Manda tu oferta» — a visitor names their price on a product; owners are emailed instantly
function getSetting(key, fallback) {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    if (!row || row.value == null) return fallback;
    return JSON.parse(row.value);
  } catch (e) { return fallback; }
}
function setSetting(key, obj) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(obj ?? null));
}
const FEATURED_DEFAULTS = { top_sellers: [], new_arrivals: [], top_picks: [] };
const cleanIdList = (v) => Array.isArray(v)
  ? [...new Set(v.filter(x => typeof x === 'string' || typeof x === 'number').map(x => String(x)).filter(Boolean))]
  : [];
function getFeatured() {
  const f = getSetting('featured', null);
  const out = { top_sellers: [], new_arrivals: [], top_picks: [] };
  if (f && typeof f === 'object') {
    out.top_sellers = cleanIdList(f.top_sellers);
    out.new_arrivals = cleanIdList(f.new_arrivals);
    out.top_picks = cleanIdList(f.top_picks);
  }
  return out;
}
function getOverrides() {
  const o = getSetting('overrides', null);
  return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
}

const invQty = (id) => db.prepare('SELECT qty FROM inventory WHERE product_id = ?').get(String(id))?.qty ?? 0;

// ---------- Durable SQLite snapshots (Cloudflare R2) ----------
// Likes, reviews, orders, users and sessions live in the local SQLite file, which
// Render's free plan erases on restart. When R2_* env vars are set, a consistent
// snapshot (VACUUM INTO) is uploaded every 60s and on shutdown, and restored on boot.
const R2 = {
  endpoint: process.env.R2_ENDPOINT || '',
  bucket: process.env.R2_BUCKET || '',
  key: process.env.R2_KEY || 'store.db',
  accessKeyId: process.env.R2_ACCESS_KEY_ID || '',
  secretAccessKey: process.env.R2_SECRET_ACCESS_KEY || '',
};
const r2Enabled = () => !!(R2.endpoint && R2.bucket && R2.accessKeyId && R2.secretAccessKey);
let _s3 = null;
function r2client() {
  if (!r2Enabled()) return null;
  if (!_s3) {
    const { S3Client } = require('@aws-sdk/client-s3');
    _s3 = new S3Client({ region: 'auto', endpoint: R2.endpoint,
      credentials: { accessKeyId: R2.accessKeyId, secretAccessKey: R2.secretAccessKey } });
  }
  return _s3;
}
let r2BackupRunning = false;
async function r2Backup() {
  if (!r2Enabled() || r2BackupRunning) return;
  r2BackupRunning = true;
  try {
    const tmp = DB_PATH + '.snap.' + process.pid;
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    const { PutObjectCommand } = require('@aws-sdk/client-s3');
    await r2client().send(new PutObjectCommand({ Bucket: R2.bucket, Key: R2.key, Body: fs.createReadStream(tmp) }));
    fs.unlinkSync(tmp);
    console.log('r2: snapshot backup ok');
  } catch (e) {
    console.warn('r2: backup failed -', e.message || e);
  } finally {
    r2BackupRunning = false;
  }
}
if (r2Enabled()) {
  console.log('r2: durable snapshots enabled');
  // Backup cadence lowered 2027-01-01 (Maria's order): every 10 min instead of
  // every 60 s, to cut Render outbound bandwidth charges ~90% on this stream.
  // Shutdown backup below still runs on SIGTERM/SIGINT.
  setInterval(() => { r2Backup().catch(() => {}); }, 600000).unref();
  const r2Shutdown = async () => { try { await r2Backup(); } finally { process.exit(0); } };
  process.on('SIGTERM', r2Shutdown);
  process.on('SIGINT', r2Shutdown);
}

// ---------- Helpers ----------
// Voter identity: prefer the stable per-device id the store frontend sends
// (X-Voter header / voter param, stored in the visitor's localStorage), because
// phone IPs change constantly and IP-only voters made hearts "unlike" themselves.
const voterOf = (req, productId) => {
  const v = String((req.body && req.body.voter) || req.query.voter || req.get('x-voter') || '').trim();
  if (/^[A-Za-z0-9-]{8,64}$/.test(v)) return 'v:' + v;
  return 'ip:' + crypto.createHash('sha256').update((req.ip || '') + '|' + productId + '|' + (process.env.VOTE_SALT || 'andys')).digest('hex');
};

// ---------- House identities (2026-10-15) ----------
// The owner's own emails and devices are NOT customers: their likes, carts
// and accounts must never inflate any customer count or list in the panel.
// Devices are recognized by the same andy_nocount mark the visit counter
// uses (the storefront sends header x-nocount: 1 when the mark is set);
// accounts by the emails below (all four belong to the house).
const HOUSE_EMAILS = new Set([
  'maria6234montez@gmail.com',
  'roinelpadin@gmail.com',
  'roinelpf99@gmail.com',
  'roinelypf99@gmail.com',
]);
// Normalize before comparing: lowercase, trimmed, and with any "+tag"
// stripped from the local part — Gmail delivers roinelpadin+anything@
// to the same roinelpadin@ inbox, so every +variant is the same house
// account (2026-10-16: a promo blast landed 4 times in Roinel's mailbox
// because his test accounts were not recognized as house).
const normalizeEmail = (email) => {
  const e = String(email || '').trim().toLowerCase();
  const at = e.lastIndexOf('@');
  if (at < 1) return e;
  const local = e.slice(0, at).split('+')[0];
  return local + e.slice(at);
};
const isHouseEmail = (email) => HOUSE_EMAILS.has(normalizeEmail(email));
const isHouseRequest = (req) => {
  if (String(req.get('x-nocount') || '') === '1') return true;
  const u = accountUser(req);
  return !!(u && isHouseEmail(u.email));
};

// ---------- Email (Resend) ----------
// Customer emails via the Resend HTTP API (native fetch, no new dependencies).
// If RESEND_API_KEY is not set, sendEmail is a safe no-op: it only logs
// "[email] skipped (no RESEND_API_KEY)" and the request flow continues.
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const EMAIL_FROM = process.env.EMAIL_FROM || "Andy's Shoe Supply <hola@andysshoesupply.com>";
// Version of the Terms & Conditions customers accept at signup (2026-10-08).
const TERMS_VERSION = '2026-10-08';
// Signs the one-click unsubscribe links (HMAC-SHA256). Falls back to ADMIN_TOKEN.
const EMAIL_SIGNING_SECRET = process.env.EMAIL_SECRET || ADMIN_TOKEN || '';
const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const textToHtml = (s) => escHtml(s).replace(/\n/g, '<br>');

// ---------- Brand email design (Maria, approved 2026-12-01) ----------
// One visual language for EVERY email the store sends, copied from the
// mockups Maria approved (diseno-correo-carrito): giant red serif
// ANDY'S wordmark + SHOE SUPPLY pill + "— EST. 2026 —" header, a red
// band with dashed white borders for headlines, product cards with
// photos, big black buttons, the categories row and the Hereford
// footer. Email-safe: tables + inline styles only.
const EMAIL_BRAND_HEADER =
  '<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:30px 20px 4px;text-align:center">'
  + '<div style="font-family:Georgia,\'Times New Roman\',serif;font-size:92px;font-weight:900;letter-spacing:2px;color:#e01a22;line-height:.95">ANDY\'S</div>'
  + '<div style="margin-top:10px"><span style="display:inline-block;border:3px solid #111111;border-radius:999px;padding:4px 26px 6px;font-size:24px;font-weight:900;letter-spacing:6px;color:#111111">SHOE SUPPLY</span></div>'
  + '<div style="margin-top:12px;font-size:14px;font-weight:700;letter-spacing:4px;color:#e01a22">— EST. 2026 —</div>'
  + '</td></tr></table>';

const EMAIL_CATS_ROW = '<div style="text-align:center;padding:20px 10px 2px;font-size:15px;font-weight:900;color:#111111">👟 Shoes <span style="margin:0 8px;color:#999999;font-weight:400">·</span> 👕 Clothing <span style="margin:0 8px;color:#999999;font-weight:400">·</span> 🧸 Toys <span style="margin:0 8px;color:#999999;font-weight:400">·</span> 📱 Electronics <span style="margin:0 8px;color:#999999;font-weight:400">·</span> 🚗 Vehicles</div>';

const EMAIL_FOOTER =
  EMAIL_CATS_ROW
  + '<div style="text-align:center;padding:6px 30px 28px;font-size:13.5px;line-height:1.7;color:#666666">Andy\'s Shoe Supply · (806) 344-8673 · Hereford, TX</div>';

// Red headline band from the mockups: solid #d3112e with dashed white
// borders inset top and bottom, spaced kicker, giant white headline.
function emailBand(kicker, headlineHtml) {
  return '<div style="font-size:0;line-height:0;height:22px">&nbsp;</div>'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="background:#d3112e;padding:7px 0">'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="border-top:5px dashed #ffffff;border-bottom:5px dashed #ffffff;padding:26px 24px 30px;text-align:center">'
    + (kicker ? `<div style="font-size:15px;font-weight:900;letter-spacing:5px;color:#ffc9cd">${kicker}</div>` : '')
    + `<div style="font-size:48px;font-weight:900;line-height:1.05;color:#ffffff;text-transform:uppercase;margin-top:8px">${headlineHtml}</div>`
    + '</td></tr></table></td></tr></table>';
}

// Padded text block for prose sections (the mockups inset body copy).
const emailBody = (inner) => `<div style="padding:24px 34px 2px;font-size:16px;line-height:1.6;color:#222222">${inner}</div>`;

// Big black block button from the mockups.
const emailCta = (href, label) => `<div style="padding:24px 34px 4px"><a href="${href}" style="display:block;background:#111111;color:#ffffff;font-size:22px;font-weight:900;letter-spacing:1px;text-decoration:none;text-align:center;padding:18px 10px;border-radius:14px;text-transform:uppercase">${label}</a></div>`;

function emailShell(innerHtml) {
  return '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>'
    + '<body style="margin:0;padding:0;background:#e9e9e9;font-family:Arial,Helvetica,sans-serif">'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#e9e9e9"><tr><td align="center" style="padding:0">'
    + '<table role="presentation" width="640" cellpadding="0" cellspacing="0" style="max-width:640px;width:100%;background:#ffffff">'
    + '<tr><td style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:#1a1a1a">'
    + EMAIL_BRAND_HEADER
    + innerHtml
    + EMAIL_FOOTER
    + '</td></tr></table>'
    + '</td></tr></table></body></html>';
}

// Never throws: callers fire-and-forget. Returns { ok, id } / { skipped: true } / { ok: false, error }.
async function sendEmail({ to, subject, html, text, headers }) {
  const recipient = String(to || '').trim();
  if (!RESEND_API_KEY) {
    console.log(`[email] skipped (no RESEND_API_KEY): "${subject}" -> ${recipient || '(no recipient)'}`);
    return { skipped: true };
  }
  if (!recipient || !subject) return { ok: false, error: 'missing to/subject' };
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: EMAIL_FROM, to: recipient, subject, html, text, headers }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      console.error(`[email] Resend ${r.status} for "${subject}" -> ${recipient}:`, JSON.stringify(j).slice(0, 200));
      return { ok: false, error: `resend http ${r.status}` };
    }
    console.log(`[email] sent "${subject}" -> ${recipient} (id ${j.id || '?'})`);
    return { ok: true, id: j.id };
  } catch (e) {
    console.error(`[email] send failed "${subject}" -> ${recipient}:`, e.message);
    return { ok: false, error: e.message };
  }
}

// ---------- Owner review copy (Maria, 2026-10-17) ----------
// Maria wants to SEE every promotional email exactly as customers get it,
// so she can review it and ask for improvements. ONE copy goes at send time,
// clearly labeled in the subject, to the inbox Maria actually monitors:
// Roinel's Gmail (destination changed 2026-10-17 at Maria's instruction —
// her personal Gmail is nearly full and she checks Roinel's). This is NOT
// part of the blast: house addresses stay excluded from every recipient
// list (2026-10-16 rule); this is a separate single send to the owner only.
const OWNER_REVIEW_EMAIL = 'roinelpadin@gmail.com';
async function sendOwnerPromoCopy({ subject, html, text }) {
  try {
    const r = await sendEmail({
      to: OWNER_REVIEW_EMAIL,
      subject: `👀 TU COPIA — ${subject}`,
      html,
      text: `— Copia de revisión: así les llegó este correo a los clientes —\n\n${text || ''}`,
    });
    if (r && r.ok) console.log(`[email] owner review copy sent: "${subject}"`);
    return r;
  } catch (e) {
    console.error('[email] owner review copy failed:', e.message);
    return { ok: false, error: e.message };
  }
}

async function sendWelcomeEmail(email, name) {
  const first = String(name || '').trim().split(/\s+/)[0];
  const text = `Hi${first ? ' ' + first : ''}!

Welcome to Andy's Shoe Supply — thanks for creating your account!

Every pair in our direct store is 15% OFF the eBay price, every day — Nike, Jordan, Hoka, adidas and more, with new pairs landing all the time.

Start shopping: https://andysshoesupply.com

Thanks for shopping small!
Andy's Shoe Supply · Hereford, TX

By creating an account you agree to our Terms & Conditions: https://andysshoesupply.com/terms`;
  const html = ''
    + '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>'
    + '<body style="margin:0;padding:0;background:#e9e9e9;font-family:Arial,Helvetica,sans-serif">'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#e9e9e9"><tr><td align="center" style="padding:24px 12px">'
    + '<table role="presentation" width="640" cellpadding="0" cellspacing="0" style="max-width:640px;width:100%;background:#ffffff;border-radius:14px;overflow:hidden">'
    + '<tr><td style="background:#ffffff">'
    + EMAIL_BRAND_HEADER
    + '</td></tr>'
    + '<tr><td style="padding:26px 30px 6px;color:#1a1a1a">'
    + `<p style="font-size:22px;font-weight:700;margin:0 0 12px">Hi${first ? ' ' + escHtml(first) : ''}, welcome aboard!</p>`
    + '<p style="font-size:16px;line-height:1.6;margin:0 0 18px">Thanks for creating your account at <strong>Andy\'s Shoe Supply</strong>. You now get our direct-store prices on every pair we carry — Nike, Jordan, Hoka, adidas and more, with new pairs landing all the time.</p>'
    + '</td></tr>'
    + '<tr><td style="padding:4px 30px"><div style="background:#ffffff;border:2px dashed #e01a22;border-radius:12px;padding:20px;text-align:center">'
    + '<div style="font-size:34px;font-weight:800;color:#111111">15% OFF</div>'
    + '<div style="font-size:15px;color:#444444;margin-top:6px">Every pair in our direct store, every day — no code needed.</div>'
    + '</div></td></tr>'
    + '<tr><td style="padding:8px 30px">'
    + '<a href="https://andysshoesupply.com" style="display:block;background:#111111;color:#ffffff;font-size:22px;font-weight:900;letter-spacing:1px;text-decoration:none;text-align:center;padding:18px 10px;border-radius:14px;text-transform:uppercase">Start shopping</a>'
    + '</td></tr>'
    + '<tr><td style="padding:6px 30px 0;color:#666666;font-size:13px;line-height:1.6;text-align:center">'
    + '<p style="margin:0;font-size:12px;color:#888888">By creating an account you agree to our <a href="https://andysshoesupply.com/terms" style="color:#888888;text-decoration:underline">Terms &amp; Conditions</a>: andysshoesupply.com/terms</p>'
    + '</td></tr>'
    + '<tr><td>'
    + EMAIL_FOOTER
    + '</td></tr>'
    + '</table>'
    + '</td></tr></table>'
    + '</body></html>';
  return sendEmail({ to: email, subject: "Welcome to Andy's Shoe Supply", html, text });
}

// Verification email for new accounts (Maria, 2026-10-10): the user must
// click the link to confirm their email before the account becomes active.
async function sendVerificationEmail(email, name, token) {
  const link = `https://andys-store-backend.onrender.com/api/account/verify?token=${encodeURIComponent(token)}`;
  const first = String(name || '').trim().split(/\s+/)[0];
  const text = `Hi${first ? ' ' + first : ''}!

One last step: confirm your email to finish creating your Andy's Shoe Supply account.

Confirm my email: ${link}

This link expires in 48 hours. If you didn't create this account, just ignore this email.

Andy's Shoe Supply · Hereford, TX`;
  const html = ''
    + '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>'
    + '<body style="margin:0;padding:0;background:#e9e9e9;font-family:Arial,Helvetica,sans-serif">'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#e9e9e9"><tr><td align="center" style="padding:24px 12px">'
    + '<table role="presentation" width="640" cellpadding="0" cellspacing="0" style="max-width:640px;width:100%;background:#ffffff;border-radius:14px;overflow:hidden">'
    + '<tr><td style="background:#ffffff">'
    + EMAIL_BRAND_HEADER
    + '</td></tr>'
    + '<tr><td style="padding:26px 30px 8px;color:#1a1a1a;text-align:center">'
    + `<p style="font-size:24px;font-weight:800;margin:0 0 12px">One last step, ${first ? escHtml(first) : 'friend'}! ✉️</p>`
    + '<p style="font-size:16px;line-height:1.65;margin:0 0 22px">Tap the button below to <strong>confirm your email</strong> and finish creating your account. Then you can shop every pair at <strong>15% OFF the eBay price</strong>.</p>'
    + `<a href="${link}" style="display:block;background:#111111;color:#ffffff;font-size:20px;font-weight:900;letter-spacing:1px;text-decoration:none;padding:18px 10px;border-radius:14px;text-align:center;text-transform:uppercase">Confirm my email</a>`
    + '<p style="font-size:13px;color:#888888;margin:18px 0 0">This link expires in 48 hours.<br>If you didn\'t create this account, just ignore this email.</p>'
    + '</td></tr>'
    + '<tr><td>'
    + EMAIL_FOOTER
    + '</td></tr>'
    + '</table>'
    + '</td></tr></table>'
    + '</body></html>';
  return sendEmail({ to: email, subject: "Confirm your email — Andy's Shoe Supply", html, text });
}

// Human title for an order line item. Payment Link variants carry the id
// "398339652878__size_6" (see make_variant_links.py) — show "Title — Size 6".
function orderItemTitle(it) {
  const raw = String(it.id || '');
  const m = raw.match(/^(.+?)__size_(.+)$/);
  const baseId = m ? m[1] : raw;
  const p = byId.get(baseId);
  // Resolution order: the title snapshot stored on the item itself (carts
  // save one at sync time), then the live catalog, then the title history
  // of products that left the catalog, and only then the raw id.
  const snap = it.title != null && String(it.title).trim() !== '' ? String(it.title) : null;
  const title = snap || (p && (p.title || p.name)) || titleHistory.get(baseId) || raw;
  // Size comes either embedded in the id ("...__size_6", Payment Link flow) or
  // as its own field on the order item (dynamic checkout flow).
  const size = m ? m[2] : (it.size != null && String(it.size) !== '' ? String(it.size) : null);
  return size ? `${title} — Size ${size}` : String(title);
}

// ---------- Review-after-purchase tokens ----------
// One unguessable token per new paid order, created in the webhook and carried
// in the confirmation email (?rt=<token>). The review endpoints refuse to post
// without one — Maria's rule: reviews only after buying.
function createReviewToken(orderId, email) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO review_tokens (token, order_id, email) VALUES (?, ?, ?)')
    .run(token, orderId ?? null, String(email || ''));
  return token;
}
function getReviewToken(token) {
  const t = String(token || '').trim();
  if (!/^[0-9a-f]{64}$/.test(t)) return null;
  return db.prepare('SELECT * FROM review_tokens WHERE token = ?').get(t) || null;
}
// Did this order include the product? Order items may carry Payment Link
// variant ids ("398339652878__size_6") — match on the base product id.
function orderIncludesProduct(orderId, productId) {
  const row = db.prepare('SELECT items FROM orders WHERE id = ?').get(orderId);
  if (!row) return false;
  let items; try { items = JSON.parse(row.items || '[]'); } catch { return false; }
  const base = (raw) => String(raw).split('__size_')[0];
  return items.some(it => base(it.id) === String(productId));
}

async function sendPurchaseConfirmation(session, items, reviewToken, orderId) {
  const to = session.customer_email || session.customer_details?.email || '';
  if (!to) {
    console.log('[email] purchase confirmation skipped: no customer email on session', session.id);
    return { skipped: true };
  }
  const lines = items.map(it => {
    const qty = Math.max(1, Number(it.qty) | 0);
    return { label: orderItemTitle(it), qty };
  });
  const totalCents = Number(session.amount_total) || 0;
  const totalLine = totalCents > 0 ? `Total charged: $${(totalCents / 100).toFixed(2)}` : '';
  const orderLine = ''; // Maria 2026-12-18: never show order numbers to customers
  // Review links carry this order's token — only buyers can review (Maria's
  // rule), and the token proves this purchase at the API.
  const storeUrl = reviewToken
    ? `https://andysshoesupply.com/?rt=${reviewToken}#reviews`
    : 'https://andysshoesupply.com/#reviews';
  const itemLinks = [];
  if (reviewToken) {
    const seen = new Set();
    for (const it of items) {
      const baseId = String(it.id || '').split('__size_')[0];
      if (!baseId || seen.has(baseId)) continue;
      seen.add(baseId);
      itemLinks.push({ label: orderItemTitle(it), url: `https://andysshoesupply.com/?rt=${reviewToken}` });
    }
  }
  const text = `Thanks for your order!
${orderLine ? '\n' + orderLine + '\n' : ''}
Your payment went through and we're getting everything ready. Here's your order:

${lines.map(l => `• ${l.label}${l.qty > 1 ? ` × ${l.qty}` : ''}`).join('\n')}
${totalLine ? '\n' + totalLine + '\n' : ''}
We'll send your tracking number as soon as your shipping label is ready. You can also see your orders anytime under My Account on our site.

How was your experience? Review our store:
${storeUrl}
${itemLinks.length ? `\nReview your items too — your review gets a Verified Purchase badge:\n${itemLinks.map(l => `• ${l.label}: ${l.url}`).join('\n')}\n` : ''}
— Andy's Shoe Supply`;
  const html = emailShell(emailBody(
    '<p style="margin-top:0">Thanks for your order!</p>'
    + (orderLine ? `<p><strong>${escHtml(orderLine)}</strong></p>` : '')
    + '<p>Your payment went through and we\'re getting everything ready. Here\'s your order:</p>'
    + '<ul>' + lines.map(l => `<li>${escHtml(l.label)}${l.qty > 1 ? ` × ${l.qty}` : ''}</li>`).join('') + '</ul>'
    + (totalLine ? `<p><strong>${escHtml(totalLine)}</strong></p>` : '')
    + '<p>We\'ll send your tracking number as soon as your shipping label is ready. You can also see your orders anytime under My Account on our site.</p>'
    + `<p><strong>How was your experience?</strong> <a href="${storeUrl}">Review our store</a></p>`
    + (itemLinks.length
      ? '<p>Review your items too — your review gets a <strong>Verified Purchase</strong> badge:</p><ul>'
        + itemLinks.map(l => `<li><a href="${l.url}">${escHtml(l.label)}</a></li>`).join('') + '</ul>'
      : '')
  ));
  return sendEmail({ to, subject: "Your Andy's Shoe Supply order is confirmed", html, text });
}

// Order alert for the store owners (Maria asked for an email on every sale,
// 2026-10-09; later same day: also to the business account email). Fire-and-
// forget: never blocks or fails the Stripe webhook.
const ORDER_NOTIFY_EMAILS = (process.env.ORDER_NOTIFY_EMAILS || 'maria6234montez@gmail.com,roinelpadin@gmail.com')
  .split(',').map(s => s.trim()).filter(Boolean);
function sendOrderNotification(session, items, orderId) {
  const total = ((Number(session.amount_total) || 0) / 100).toFixed(2);
  const buyer = session.customer_email || session.customer_details?.email || '';
  const shipName = session.customer_details?.name || '';
  const lines = (items || []).map(it => `• ${orderItemTitle(it)}${Number(it.qty) > 1 ? ` × ${it.qty}` : ''}`);
  // Gift wrap (2026-11-08): Maria must SEE it in the sale alert so she wraps
  // the pairs before shipping — big line, plus the customer's message.
  const giftText = session.metadata?.gift_wrap === '1'
    ? `\n\n🎁 ENVOLVER PARA REGALO${session.metadata.gift_message ? `\nMensaje del cliente: ${session.metadata.gift_message}` : ''}`
    : '';
  const giftHtml = session.metadata?.gift_wrap === '1'
    ? `<p><strong>🎁 ENVOLVER PARA REGALO</strong>${session.metadata.gift_message ? `<br>Mensaje del cliente: ${escHtml(session.metadata.gift_message)}` : ''}</p>`
    : '';
  const text = `¡Nueva venta en tu tienda!\n\nOrden #${orderId || ''}\nCliente: ${shipName} <${buyer}>\n\n${lines.join('\n')}${giftText}\n\nTotal cobrado: $${total}\n\nVela en tu panel: https://andysshoesupply.com/admin\n— Andy's Shoe Supply`;
  const html = emailShell(emailBody(
    '<p style="margin-top:0"><strong>¡Nueva venta en tu tienda!</strong></p>'
    + `<p>Orden #${orderId || ''} — Cliente: ${escHtml(shipName)} &lt;${escHtml(buyer)}&gt;</p>`
    + '<ul>' + lines.map(l => `<li>${escHtml(l.replace(/^• /, ''))}</li>`).join('') + '</ul>'
    + giftHtml
    + `<p><strong>Total cobrado: $${total}</strong></p>`
    + '<p><a href="https://andysshoesupply.com/admin">Verla en tu panel</a></p>'
  ));
  return Promise.all(ORDER_NOTIFY_EMAILS.map(to =>
    sendEmail({ to, subject: `Nueva venta en tu tienda — $${total}`, html, text })));
}

// ---------- Shipped + delivered customer emails (2026-10-15) ----------
// "On its way" fires once per order, right after its shipping label is bought
// (notifyOrderShipped, called by both label buyers). "Delivered + review
// invite" fires once when the carrier tracking reports DELIVERED
// (refreshOrderDelivery). There are no Shippo webhooks registered today, so
// delivery is detected by a light tracking check: when the customer consults
// the order (thank-you screen / My Account) and from the cron sweep
// POST /api/cron/delivery-check. Both emails use the standard shell + logo.
function trackingUrlFor(carrier, tn) {
  const c = String(carrier || '').toLowerCase(), n = encodeURIComponent(String(tn || ''));
  if (!n) return '';
  if (c.includes('ups')) return 'https://www.ups.com/track?tracknum=' + n;
  if (c.includes('fedex')) return 'https://www.fedex.com/fedextrack/?trknbr=' + n;
  return 'https://tools.usps.com/go/TrackConfirmAction?tLabels=' + n; // USPS: our labels
}
function orderItemsOf(order) {
  try { const v = JSON.parse(order.items || '[]'); return Array.isArray(v) ? v : []; }
  catch { return []; }
}
function orderLinesOf(order) {
  return orderItemsOf(order).map(it => ({
    label: orderItemTitle(it),
    qty: Math.max(1, Number(it.qty) || 1),
  }));
}

// Customer progress bar (Maria 2026-12-18, from her screenshot):
// Paid -> Tracking available -> Delivered. Email-safe table layout.
// step: 2 = tracking available / in transit, 3 = delivered.
function fmtStepDate(d) {
  if (!d) return '';
  const s = String(d);
  const dt = new Date(s.includes('T') ? s : s.replace(' ', 'T') + 'Z');
  if (isNaN(dt)) return '';
  return dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}
function progressBarHtml(step, order) {
  const done = (n) => n <= step;
  const circle = (n) => done(n)
    ? '<td align="center" width="36"><div style="width:30px;height:30px;border-radius:50%;background:#2f7cf6;color:#ffffff;font-size:15px;line-height:30px;text-align:center">&#10003;</div></td>'
    : '<td align="center" width="36"><div style="width:28px;height:28px;border-radius:50%;border:2px solid #c9ced6;background:#ffffff"></div></td>';
  const seg = (filled) => '<td style="height:4px;font-size:0;line-height:0;background:' + (filled ? '#2f7cf6' : '#dfe3e8') + '">&nbsp;</td>';
  const lab = (n, txt, date) => '<td align="center" valign="top" style="font-size:13px;padding-top:6px;' + (done(n) ? 'color:#111111;font-weight:600' : 'color:#9aa0a8') + '">' + txt + (date ? '<br><span style="font-size:12px;color:#9aa0a8;font-weight:400">' + date + '</span>' : '') + '</td>';
  const paidDate = fmtStepDate(order && order.created_at);
  const today = fmtStepDate(new Date().toISOString());
  return '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:18px 0 6px"><tr>'
    + '<td width="18"></td>' + circle(1) + seg(true) + circle(2) + seg(step >= 3) + circle(3) + '<td width="18"></td></tr><tr>'
    + '<td></td>' + lab(1, 'Paid', paidDate) + '<td></td>' + lab(2, 'Tracking available', step === 2 ? today : '') + '<td></td>' + lab(3, 'Delivered', step === 3 ? today : '') + '<td></td>'
    + '</tr></table>';
}
function progressBarText(step) {
  const m = (n) => (n <= step ? '\u2713' : '\u25cb');
  return 'Progress: Paid ' + m(1) + '  -  Tracking available ' + m(2) + '  -  Delivered ' + m(3);
}

async function sendShippedEmail(order, carrier) {
  const to = String(order.email || '').trim();
  if (!to) return { skipped: true };
  const lines = orderLinesOf(order);
  const tn = String(order.tracking_number || '');
  const trackUrl = trackingUrlFor(carrier, tn);
  const text = `Good news — your order is on its way!

${progressBarText(2)}

${lines.map(l => `• ${l.label}${l.qty > 1 ? ` × ${l.qty}` : ''}`).join('\n')}

Tracking number: ${tn}
${trackUrl ? `Track your package: ${trackUrl}\n` : ''}
Your shoes were packed and handled with care — we treat every pair like it's going to our own home.

Thanks for shopping with us!
— Andy's Shoe Supply`;
  const html = emailShell(emailBody(
    '<p style="margin-top:0"><strong>Good news — your order is on its way!</strong></p>'
    + progressBarHtml(2, order)
    + '<ul>' + lines.map(l => `<li>${escHtml(l.label)}${l.qty > 1 ? ` × ${l.qty}` : ''}</li>`).join('') + '</ul>'
    + `<p>Tracking number: <strong>${escHtml(tn)}</strong></p>`
    + (trackUrl ? `<p><a href="${trackUrl}">Track your package</a></p>` : '')
    + (order.label_url ? (String(order.label_url).toLowerCase().includes('.pdf')
        ? '<p style="margin-top:24px"><strong>Your shipping label:</strong> <a href="' + escHtml(order.label_url) + '">view / print</a></p>'
        : '<p style="margin-top:24px"><strong>Your shipping label:</strong></p><img src="' + escHtml(order.label_url) + '" alt="Shipping label" style="width:100%;max-width:520px;border:1px solid #dddddd">') : '')
    + '<p>Your shoes were packed and <strong>handled with care</strong> — we treat every pair like it\'s going to our own home.</p>'
    + '<p>Thanks for shopping with us!</p>'
  ));
  return sendEmail({ to, subject: `Your Andy's Shoe Supply order is on its way`, html, text });
}

async function sendTransitEmail(order, carrier) {
  const to = String(order.email || '').trim();
  if (!to) return { skipped: true };
  const lines = orderLinesOf(order);
  const tn = String(order.tracking_number || '');
  const trackUrl = trackingUrlFor(carrier, tn);
  const text = `Your package is on the move!

${progressBarText(2)}

${lines.map(l => `• ${l.label}${l.qty > 1 ? ` × ${l.qty}` : ''}`).join('\n')}

Tracking number: ${tn}
${trackUrl ? `Track your package: ${trackUrl}\n` : ''}
We'll email you again when it's delivered.
— Andy's Shoe Supply`;
  const html = emailShell(emailBody(
    '<p style="margin-top:0"><strong>Your package is on the move!</strong></p>'
    + progressBarHtml(2, order)
    + '<ul>' + lines.map(l => `<li>${escHtml(l.label)}${l.qty > 1 ? ` × ${l.qty}` : ''}</li>`).join('') + '</ul>'
    + `<p>Tracking number: <strong>${escHtml(tn)}</strong></p>`
    + (trackUrl ? `<p><a href="${trackUrl}">Track your package</a></p>` : '')
    + '<p>We\'ll email you again when it\'s delivered.</p>'
  ));
  return sendEmail({ to, subject: `Your Andy's Shoe Supply order is on the move`, html, text });
}

// Fire-and-forget from the label buyers. Guarded by orders.shipped_notified
// so the customer is emailed exactly once per order.
async function notifyOrderShipped(orderId, carrier) {
  try {
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(orderId));
    if (!order || !order.email || !order.tracking_number || order.shipped_notified) return;
    const r = await sendShippedEmail(order, carrier);
    if (r && r.ok) db.prepare('UPDATE orders SET shipped_notified = 1 WHERE id = ?').run(order.id);
  } catch (e) { console.error('shipped email failed:', e.message); }
}

async function sendDeliveredEmail(order) {
  const to = String(order.email || '').trim();
  if (!to) return { skipped: true };
  const lines = orderLinesOf(order);
  // Review links carry THIS order's purchase token (same gate as the
  // confirmation email): only the buyer can review, with a Verified badge.
  const tokenRow = db.prepare('SELECT token FROM review_tokens WHERE order_id = ? ORDER BY created_at ASC LIMIT 1').get(order.id);
  const reviewToken = tokenRow ? tokenRow.token : null;
  const storeUrl = reviewToken
    ? `https://andysshoesupply.com/?rt=${reviewToken}#reviews`
    : 'https://andysshoesupply.com/#reviews';
  const itemLinks = [];
  if (reviewToken) {
    const seen = new Set();
    for (const it of orderItemsOf(order)) {
      const baseId = String(it.id || '').split('__size_')[0];
      if (!baseId || seen.has(baseId)) continue;
      seen.add(baseId);
      itemLinks.push({ label: orderItemTitle(it), url: `https://andysshoesupply.com/?rt=${reviewToken}` });
    }
  }
  const text = `Your order was delivered!

${progressBarText(3)}

${lines.map(l => `• ${l.label}${l.qty > 1 ? ` × ${l.qty}` : ''}`).join('\n')}

Thank you for shopping with Andy's Shoe Supply — we hope you love your pair!

Enjoying them? A quick review helps our small family store a lot:
Review our store: ${storeUrl}
${itemLinks.length ? `\nReview your items too:\n${itemLinks.map(l => `• ${l.label}: ${l.url}`).join('\n')}\n` : ''}
— Andy's Shoe Supply`;
  const html = emailShell(emailBody(
    '<p style="margin-top:0"><strong>Your order was delivered!</strong></p>'
    + progressBarHtml(3, order)
    + '<ul>' + lines.map(l => `<li>${escHtml(l.label)}${l.qty > 1 ? ` × ${l.qty}` : ''}</li>`).join('') + '</ul>'
    + '<p>Thank you for shopping with Andy\'s Shoe Supply — we hope you love your pair!</p>'
    + `<p><strong>Enjoying them?</strong> A quick review helps our small family store a lot: <a href="${storeUrl}">Review our store</a></p>`
    + (itemLinks.length
      ? '<p>Review your items too:</p><ul>'
        + itemLinks.map(l => `<li><a href="${l.url}">${escHtml(l.label)}</a></li>`).join('') + '</ul>'
      : '')
  ));
  return sendEmail({ to, subject: `Delivered: your Andy's Shoe Supply order`, html, text });
}

// Carrier tracking status lookups (best-effort; null = unknown / no tracker).
async function shippoTrackingStatus(tn) {
  const r = await fetch(`${SHIPPO_API}/tracks/usps/${encodeURIComponent(tn)}`, {
    headers: shippoHeaders(), signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) return null;
  const j = await r.json().catch(() => ({}));
  return j && j.tracking_status ? String(j.tracking_status.status || '') : null;
}
async function easypostTrackingStatus(tn) {
  const r = await fetch(`${EASYPOST_API}/trackers?tracking_code=${encodeURIComponent(tn)}`, {
    headers: epHeaders(), signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) return null;
  const j = await r.json().catch(() => ({}));
  const t = (j.trackers || [])[0];
  return t ? String(t.status || '') : null;
}

// If the carrier already delivered this order: flip status to 'delivered'
// and send the thank-you + review email (once, guarded by delivered_notified).
// Never throws — safe to call from request handlers and the cron sweep.
async function refreshOrderDelivery(order) {
  try {
    if (!order || !order.tracking_number || order.delivered_notified || order.status === 'delivered') return false;
    let st = null;
    if (process.env.EASYPOST_API_KEY) st = await easypostTrackingStatus(order.tracking_number);
    else if (process.env.SHIPPO_TOKEN) st = await shippoTrackingStatus(order.tracking_number);
    if (!st) return false;
    const up = st.toUpperCase();
    if ((up === 'TRANSIT' || up === 'OUT_FOR_DELIVERY') && !order.transit_notified) {
      db.prepare('UPDATE orders SET transit_notified = 1 WHERE id = ?').run(order.id);
      order.transit_notified = 1;
      sendTransitEmail(order, '').catch(e => console.error('transit email failed:', e.message));
      console.log(`Order ${order.id} in transit, update email sent`);
      return false;
    }
    if (up !== 'DELIVERED') return false;
    db.prepare("UPDATE orders SET status = 'delivered', delivered_notified = 1 WHERE id = ?").run(order.id);
    order.status = 'delivered'; order.delivered_notified = 1;
    sendDeliveredEmail(order).catch(e => console.error('delivered email failed:', e.message));
    console.log(`Order ${order.id} marked delivered (tracking ${order.tracking_number})`);
    return true;
  } catch (e) {
    console.warn('delivery check failed for order', order && order.id, ':', e.message);
    return false;
  }
}

// SMS sale alerts (Maria approved 2026-10-09 20:08 CDT: texts to her numbers
// on every sale). Uses Twilio when its env vars are set; safe no-op until
// then. Fire-and-forget: never blocks or fails the Stripe webhook.
const TWILIO_SID = process.env.TWILIO_ACCOUNT_SID || '';
const TWILIO_TOKEN = process.env.TWILIO_AUTH_TOKEN || '';
const TWILIO_FROM = process.env.TWILIO_FROM_NUMBER || '';
const ORDER_SMS_TO = (process.env.ORDER_SMS_TO || '+17025806374,+18063448673')
  .split(',').map(s => s.trim()).filter(Boolean);
async function sendOrderSms(session, items, orderId) {
  if (!TWILIO_SID || !TWILIO_TOKEN || !TWILIO_FROM) {
    console.log('[sms] skipped (Twilio not configured)');
    return { skipped: true };
  }
  const total = ((Number(session.amount_total) || 0) / 100).toFixed(2);
  const first = items && items[0] ? orderItemTitle(items[0]) : 'tu tienda';
  const more = items && items.length > 1 ? ` y ${items.length - 1} más` : '';
  const body = `¡Nueva venta en Andy's Shoe Supply! ${first}${more}. Total: $${total}. Orden #${orderId || ''} — mírala en andysshoesupply.com/admin`;
  const auth = Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString('base64');
  for (const to of ORDER_SMS_TO) {
    try {
      const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Messages.json`, {
        method: 'POST',
        headers: { 'Authorization': `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ To: to, From: TWILIO_FROM, Body: body }).toString(),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) console.error(`[sms] Twilio ${r.status} -> ${to}:`, (j.message || JSON.stringify(j)).slice(0, 180));
      else console.log(`[sms] sent -> ${to} (${j.sid || ''})`);
    } catch (e) {
      console.error(`[sms] failed -> ${to}:`, e.message);
    }
  }
  return { ok: true };
}

// One-click unsubscribe links: base64url(JSON {u: userId, e: email}) + "." + HMAC-SHA256(payload).
function unsubToken(userId, email) {
  const payload = Buffer.from(JSON.stringify({ u: userId, e: String(email || '').toLowerCase() }), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', EMAIL_SIGNING_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}
function parseUnsubToken(t) {
  const parts = String(t || '').split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const expected = crypto.createHmac('sha256', EMAIL_SIGNING_SECRET).update(parts[0]).digest();
  let got;
  try { got = Buffer.from(parts[1], 'base64url'); } catch { return null; }
  if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) return null;
  try {
    const o = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    return (o && o.u && o.e) ? o : null;
  } catch { return null; }
}
function unsubscribeUrl(req, userId, email) {
  const base = String(process.env.API_PUBLIC_URL || process.env.RENDER_EXTERNAL_URL
    || (req ? `${req.protocol}://${req.get('host')}` : '')).replace(/\/+$/, '');
  return `${base}/api/unsubscribe?t=${unsubToken(userId, email)}`;
}

app.get('/api/unsubscribe', (req, res) => {
  const page = (msg) => '<!doctype html><html><head><meta charset="utf-8">'
    + '<title>Unsubscribe — Andy\'s Shoe Supply</title></head>'
    + '<body style="font-family:Arial,Helvetica,sans-serif;padding:32px;color:#1a1a1a">'
    + '<h1 style="font-size:20px">Andy\'s Shoe Supply</h1><p>' + msg + '</p>'
    + '<p><a href="https://andysshoesupply.com">Back to the store</a></p></body></html>';
  const data = parseUnsubToken(req.query.t);
  if (!data) return res.status(400).type('html').send(page('That unsubscribe link is invalid or expired.'));
  const user = db.prepare('SELECT id, email FROM users WHERE id = ?').get(data.u);
  if (!user || user.email.toLowerCase() !== data.e)
    return res.status(400).type('html').send(page('That unsubscribe link is invalid or expired.'));
  db.prepare('UPDATE users SET unsubscribed = 1 WHERE id = ?').run(user.id);
  res.type('html').send(page('You have been unsubscribed. You will no longer receive promotional emails from us. (Order emails still arrive when you buy something.)'));
});

// Admin promo blast: POST { subject, text } → one email per registered,
// non-unsubscribed user, each with its own signed unsubscribe link.
app.post('/api/admin/send-promo', requireAdmin, async (req, res) => {
  try {
    const subject = String(req.body.subject || '').trim().slice(0, 150);
    const text = String(req.body.text || '').trim().slice(0, 8000);
    if (!subject || !text) return res.status(400).json({ error: 'subject and text are required' });
    // Maria (2026-11-22): promo emails ALWAYS carry shoes — the best pairs,
    // with photos. Callers pass productIds; each renders as a product card
    // (same card design as the new-arrivals digest).
    const productIds = Array.isArray(req.body.productIds) ? req.body.productIds.map(String).slice(0, 12) : [];
    const promoProducts = productIds
      .map(id => CATALOG.find(p => p && String(p.id) === id))
      .filter(p => p && !digestExcluded(p));
    const cardsHtml = productGrid(promoProducts);
    const cardsText = promoProducts.map(p => `\u2022 ${p.title || p.name || 'Pair'} \u2014 $${Number(p.price_direct || p.price || 0).toFixed(2)} \u2014 https://andysshoesupply.com/#item-${encodeURIComponent(p.id)}`).join('\n');
    if (!RESEND_API_KEY) return res.status(503).json({ error: 'email not configured (set RESEND_API_KEY)' });
    const users = db.prepare('SELECT id, email, name FROM users WHERE unsubscribed = 0 ORDER BY id').all()
      .filter(u => !isHouseEmail(u.email));
    let sent = 0, failed = 0;
    for (const u of users) {
      const unsub = unsubscribeUrl(req, u.id, u.email);
      const r = await sendEmail({
        to: u.email,
        subject,
        html: emailShell(
          emailBody(`<div>${textToHtml(text)}</div>`)
          + cardsHtml
          + emailBody(`<p style="font-size:12px;color:#888;margin:0">You're receiving this because you have an account at Andy's Shoe Supply. <a href="${unsub}">Unsubscribe</a></p>`)
        ),
        text: `${text}${cardsText ? `\n\n${cardsText}` : ''}\n\n—\nDon't want these emails? Unsubscribe here: ${unsub}`,
        headers: { 'List-Unsubscribe': `<${unsub}>` },
      });
      if (r.ok) sent++; else failed++;
      // Gentle pacing to stay under Resend's per-second rate limits.
      if (users.length > 1) await new Promise(done => setTimeout(done, 350));
    }
    console.log(`[email] promo "${subject}": ${sent} sent, ${failed} failed, ${users.length} recipients`);
    if (sent > 0) {
      await sendOwnerPromoCopy({
        subject,
        html: emailShell(
          emailBody(`<div>${textToHtml(text)}</div>`)
          + cardsHtml
          + emailBody(`<p style="font-size:12px;color:#888;margin:0">Review copy for the owner — not sent to customers.</p>`)
        ),
        text,
      });
    }
    res.json({ ok: true, recipients: users.length, sent, failed, ownerCopy: sent > 0, products: promoProducts.length });
  } catch (e) {
    console.error('send-promo error:', e.message);
    res.status(500).json({ error: 'promo send failed', detail: e.message });
  }
});

// ---------- October giveaway promo to subscribers (Maria, 2026-10-14) ----------
// One-off blast about the October Community Giveaway. POST
// /api/cron/send-giveaway-promo (header x-cron-secret) — the subject and
// body are FIXED here (approved copy, not taken from the request), and the
// send is guarded by a setting so it can only go out once.
const GIVEAWAY_PROMO_SUBJECT = "🎁 You're invited: win up to $400 cash or $500 in shoes — free to enter";
const GIVEAWAY_PROMO_TEXT = `Hi! This is Andy's Shoe Supply — thanks for being part of our store. 💛

We're running our October Community Giveaway, and as one of our customers/subscribers, we want YOU in it:

💰 Win $50 to $400 in CASH
👟 or brand-new shoes worth $80 to $500 (your size, shipped free anywhere in the US)

Entering is 100% FREE and takes less than a minute:
1. Follow us on Facebook: Andy's Shoe Supply
2. Follow our eBay store: andysshoesupply
3. Comment DONE on the giveaway post on Facebook

Want extra chances? Follow us on TikTok (+1 entry) and invite friends with your personal referral code (+1 per friend, up to 4). Get your code by texting the word CODE to (806) 344-8673.

⏰ Entries close Sunday, October 25 — the winner is drawn LIVE on Facebook that day at 8:00 PM Central.

Full rules: https://andysshoesupply.com/reglas-sorteo/

Good luck — and thank you for supporting our small Hereford, Texas store!
— Andy's Shoe Supply`;

app.post('/api/cron/send-giveaway-promo', async (req, res) => {
  try {
    const secret = process.env.CRON_SECRET;
    if (!secret) return res.status(503).json({ ok: false, error: 'CRON_SECRET not configured' });
    const a = Buffer.from(req.get('x-cron-secret') || ''), b = Buffer.from(secret);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b))
      return res.status(401).json({ ok: false, error: 'unauthorized' });
    if (!RESEND_API_KEY) return res.status(503).json({ ok: false, error: 'email not configured (set RESEND_API_KEY)' });

    const already = getSetting('giveaway_promo_sent_at', null);
    if (already)
      return res.json({ ok: true, alreadySent: true, sentAt: already, recipients: 0, sent: 0, failed: 0 });

    const users = db.prepare('SELECT id, email, name FROM users WHERE unsubscribed = 0 ORDER BY id').all()
      .filter(u => !isHouseEmail(u.email));
    let sent = 0, failed = 0;
    for (const u of users) {
      const unsub = unsubscribeUrl(req, u.id, u.email);
      const r = await sendEmail({
        to: u.email,
        subject: GIVEAWAY_PROMO_SUBJECT,
        html: emailShell(
          emailBody(`<div>${textToHtml(GIVEAWAY_PROMO_TEXT)}</div>`)
          + emailBody(`<p style="font-size:12px;color:#888;margin:0">You're receiving this because you have an account at Andy's Shoe Supply. <a href="${unsub}">Unsubscribe</a></p>`)
        ),
        text: `${GIVEAWAY_PROMO_TEXT}\n\n—\nDon't want these emails? Unsubscribe here: ${unsub}`,
        headers: { 'List-Unsubscribe': `<${unsub}>` },
      });
      if (r.ok) sent++; else failed++;
      // Gentle pacing to stay under Resend's per-second rate limits.
      if (users.length > 1) await new Promise(done => setTimeout(done, 350));
    }
    console.log(`[email] giveaway promo "${GIVEAWAY_PROMO_SUBJECT}": ${sent} sent, ${failed} failed, ${users.length} recipients`);
    if (sent > 0) {
      setSetting('giveaway_promo_sent_at', new Date().toISOString());
      await sendOwnerPromoCopy({
        subject: GIVEAWAY_PROMO_SUBJECT,
        html: emailShell(
          emailBody(`<div>${textToHtml(GIVEAWAY_PROMO_TEXT)}</div>`)
          + emailBody(`<p style="font-size:12px;color:#888;margin:0">Review copy for the owner — not sent to customers.</p>`)
        ),
        text: GIVEAWAY_PROMO_TEXT,
      });
    }
    res.json({ ok: true, recipients: users.length, sent, failed, ownerCopy: sent > 0 });
  } catch (e) {
    console.error('giveaway promo error:', e.message);
    res.status(500).json({ ok: false, error: 'giveaway promo failed', detail: e.message });
  }
});

// ---------- New Year 2027 greeting to subscribers (Maria, 2026-12-31) ----------
// One-off blast ordered by Maria on 2026-12-31: send it when the year
// turns, first hour, "bien bonito". POST /api/cron/send-new-year-2027
// (header x-cron-secret). Copy is FIXED here (draft shown to Maria
// 2026-12-31). Body { preview: true } sends ONLY to Maria's inbox so she
// can see the real email first — it never touches subscribers and never
// consumes the one-time guard. Without preview: full blast, guarded by
// the setting new_year_2027_sent_at so it can only go out once.
const NEW_YEAR_SUBJECT = "🎆 Happy New Year from Andy's Shoe Supply!";
const NEW_YEAR_PRODUCT_IDS = ['398364700538', '398441751374', '398432574052', '398444836154'];
const NEW_YEAR_TEXT = `Happy New Year! 🎉

From our family here in Hereford, Texas — thank you for being part of Andy's Shoe Supply in 2026. Every order, every follow, and every visit to our little store meant the world to us.

We're starting 2027 strong: fresh pairs going up every week at andysshoesupply.com — always 15% less than our eBay prices, every day.

🎥 Our first LIVE Whatnot shows of the year run January 1–7 at 8:00 PM Central — $1 starts, giveaways, and deals you won't see anywhere else. Come hang out with us!

Here's to a 2027 full of good health, good steps, and great shoes.

With gratitude,
— Maria & the Andy's Shoe Supply family
Hereford, Texas`;

function newYearProducts() {
  return NEW_YEAR_PRODUCT_IDS
    .map(id => CATALOG.find(p => p && String(p.id) === id))
    .filter(p => p && !digestExcluded(p));
}

function newYearHtml(unsub) {
  const cards = productGrid(newYearProducts());
  return emailShell(
    emailBand('HAPPY NEW YEAR', 'Hello, 2027! 🎆')
    + '<div><img src="https://andysshoesupply.com/assets/new-year-2027-hero.webp" alt="Happy New Year from Andy\'s Shoe Supply" style="display:block;width:100%;max-width:640px;height:auto"></div>'
    + emailBody(
      '<p style="margin:0 0 14px">From our family here in Hereford, Texas — <strong>thank you</strong> for being part of Andy\'s Shoe Supply in 2026. Every order, every follow, and every visit to our little store meant the world to us.</p>'
      + '<p style="margin:0 0 14px">We\'re starting 2027 strong: fresh pairs going up every week — <strong>always 15% less than our eBay prices</strong>, every day. Here are a few favorites to start the year:</p>'
    )
    + cards
    + emailBody(
      '<p style="margin:0 0 14px">🎥 Our first <strong>LIVE Whatnot shows</strong> of the year run <strong>January 1–7 at 8:00 PM Central</strong> — $1 starts, giveaways, and deals you won\'t see anywhere else. Come hang out with us!</p>'
      + '<p style="margin:0 0 14px">Here\'s to a 2027 full of good health, good steps, and great shoes.</p>'
      + '<p style="margin:0">With gratitude,<br>— Maria &amp; the Andy\'s Shoe Supply family<br>Hereford, Texas</p>'
    )
    + emailCta('https://andysshoesupply.com/', 'Shop the store')
    + emailBody(`<p style="font-size:12px;color:#888;margin:0">You're receiving this because you have an account at Andy's Shoe Supply. <a href="${unsub}">Unsubscribe</a></p>`)
  );
}

app.post('/api/cron/send-new-year-2027', async (req, res) => {
  try {
    const secret = process.env.CRON_SECRET;
    if (!secret) return res.status(503).json({ ok: false, error: 'CRON_SECRET not configured' });
    const a = Buffer.from(req.get('x-cron-secret') || ''), b = Buffer.from(secret);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b))
      return res.status(401).json({ ok: false, error: 'unauthorized' });
    if (!RESEND_API_KEY) return res.status(503).json({ ok: false, error: 'email not configured (set RESEND_API_KEY)' });

    if (req.body && req.body.preview === true) {
      // Preview goes ONLY to the owners (Maria + Roinel) so they can see
      // the real email before the blast. Never touches subscribers and
      // never consumes the one-time guard.
      let previewSent = 0, previewError;
      for (const to of ['maria6234montez@gmail.com', 'roinelpadin@gmail.com']) {
        const r = await sendEmail({
          to,
          subject: `[PREVIEW] ${NEW_YEAR_SUBJECT}`,
          html: newYearHtml('https://andysshoesupply.com/'),
          text: NEW_YEAR_TEXT,
        });
        if (r.ok) previewSent++; else previewError = r.error || 'send failed';
      }
      return res.json({ ok: true, preview: true, sent: previewSent, error: previewSent ? undefined : previewError });
    }

    const already = getSetting('new_year_2027_sent_at', null);
    if (already)
      return res.json({ ok: true, alreadySent: true, sentAt: already, recipients: 0, sent: 0, failed: 0 });

    const cardsText = newYearProducts()
      .map(p => `\u2022 ${p.title || p.name || 'Pair'} \u2014 $${Number(p.price_direct || p.price || 0).toFixed(2)} \u2014 https://andysshoesupply.com/#item-${encodeURIComponent(p.id)}`)
      .join('\n');
    const users = db.prepare('SELECT id, email, name FROM users WHERE unsubscribed = 0 ORDER BY id').all()
      .filter(u => !isHouseEmail(u.email));
    let sent = 0, failed = 0;
    for (const u of users) {
      const unsub = unsubscribeUrl(req, u.id, u.email);
      const r = await sendEmail({
        to: u.email,
        subject: NEW_YEAR_SUBJECT,
        html: newYearHtml(unsub),
        text: `${NEW_YEAR_TEXT}${cardsText ? `\n\nFeatured pairs:\n${cardsText}` : ''}\n\n—\nDon't want these emails? Unsubscribe here: ${unsub}`,
        headers: { 'List-Unsubscribe': `<${unsub}>` },
      });
      if (r.ok) sent++; else failed++;
      if (users.length > 1) await new Promise(done => setTimeout(done, 350));
    }
    console.log(`[email] new year 2027 "${NEW_YEAR_SUBJECT}": ${sent} sent, ${failed} failed, ${users.length} recipients`);
    if (sent > 0) {
      setSetting('new_year_2027_sent_at', new Date().toISOString());
      await sendOwnerPromoCopy({
        subject: NEW_YEAR_SUBJECT,
        html: newYearHtml('https://andysshoesupply.com/'),
        text: NEW_YEAR_TEXT,
      });
    }
    res.json({ ok: true, recipients: users.length, sent, failed, ownerCopy: sent > 0 });
  } catch (e) {
    console.error('new year 2027 error:', e.message);
    res.status(500).json({ ok: false, error: 'new year send failed', detail: e.message });
  }
});

// ---------- New-arrivals digest emails (Maria, 2026-10-10) ----------
// A cron job calls POST /api/cron/new-arrivals (header x-cron-secret).
// The email goes out ONLY when 20+ un-mailed new arrivals pile up, and
// never more than once per 3 days (Maria: no daily emails — people
// unsubscribe when you fill their inbox). Each user gets a personalized
// 10-pick (Maria, 2026-11-08): their favorite brand/size first, everyone else the 10 freshest.
const NEWARRIVALS_THRESHOLD = 20;
const NEWARRIVALS_MIN_DAYS = 3;

function getMailedNewArrivals() {
  try { const v = getSetting('newarrivals_mailed', null); return Array.isArray(v) ? v : []; }
  catch (e) { return []; }
}

// Maria (2026-11-08, corrected): pairs whose listing photos were taken by
// HER (phone photos, not clean catalog shots) must NOT be featured in the
// new-arrivals email (they still sell normally in the store/eBay).
// Known cases by model (her own photos): Fila Vulc 13, Fila Cress Color Block.
const DIGEST_EXCLUDE_PATTERNS = ['vulc 13', 'cress color block'];
const DIGEST_EXCLUDE_IDS = [];
function digestExcluded(p) {
  if (!p) return false;
  if (DIGEST_EXCLUDE_IDS.includes(String(p.id))) return true;
  const t = String(p.title || '').toLowerCase();
  return DIGEST_EXCLUDE_PATTERNS.some(x => t.includes(x));
}

// Maria (2026-11-30): en el correo de New Arrivals NO se repite el mismo
// modelo+color solo porque haya varias tallas — se mandan modelos distintos.
function modelFamilyKey(p) {
  let t = String(p.title || p.name || '').toLowerCase();
  t = t.replace(/\bsize:?\s*\S+/g, ' ');            // "Size 10C", "Size: Men US 9"
  t = t.replace(/\bus\s*\d+(\.\d+)?\s*[cmyw]?\b/g, ' '); // "US 10", "US 6.5Y"
  t = t.replace(/\b\d+(\.\d+)?\s*[cy]\b/g, ' ');  // "10C", "6Y" sueltos
  t = t.replace(/\b(1[0-6]|[3-9])\.5\b/g, ' ');     // tallas con .5 (3.5 a 16.5)
  t = t.replace(/\b(men|mens|women|womens|kids|kid|toddler|infant|baby|youth|preschool|grade school|gs|big|little|unisex)\b/g, ' ');
  t = t.replace(/[^a-z0-9' ]/g, ' ').replace(/\s+/g, ' ').trim();
  return t;
}
function dedupeByModel(list) {
  const seen = new Set(), out = [];
  for (const p of list) { const k = modelFamilyKey(p); if (!seen.has(k)) { seen.add(k); out.push(p); } }
  return out;
}
function newArrivalCandidates() {
  const mailed = new Set(getMailedNewArrivals().map(String));
  const all = CATALOG
    .filter(p => p && p.added && !mailed.has(String(p.id)) && !digestExcluded(p))
    .sort((a, b) => String(b.added).localeCompare(String(a.added)));
  return dedupeByModel(all);
}

function pick3NewArrivals(user, candidates) {
  const fb = String(user.favorite_brand || '').trim().toLowerCase();
  const fs = String(user.favorite_size || '').trim().replace(/\s+/g, '').toLowerCase();
  const picks = [], seen = new Set();
  const take = (p) => { const id = String(p.id); if (!seen.has(id)) { picks.push(p); seen.add(id); } };
  const brandHit = (p) => {
    const b = String(p.brand || '').trim().toLowerCase();
    return fb && b && (b.includes(fb) || fb.includes(b));
  };
  const sizeHit = (p) => {
    const s = String(p.size || '').trim().replace(/\s+/g, '').toLowerCase();
    return fs && s && (s.includes(fs) || fs.includes(s));
  };
  if (fb || fs) {
    for (const p of candidates) { // exact brand+size matches first
      if (brandHit(p) && (fs ? sizeHit(p) : true)) { take(p); if (picks.length >= 10) break; }
    }
    if (fb) { // then any of their brand
      for (const p of candidates) { if (brandHit(p)) { take(p); if (picks.length >= 10) break; } }
    }
  }
  for (const p of candidates) { take(p); if (picks.length >= 10) break; } // fill with freshest
  return picks.slice(0, 10);
}

function newArrivalImg(p) {
  // Store-only products use relative asset paths (assets/catalog/...) which
  // do NOT load inside an email — turn them into full domain URLs.
  const raw = String(p.image || '').trim();
  return /^https?:\/\//i.test(raw) ? raw : ('https://andysshoesupply.com/' + raw.replace(/^\/+/, ''));
}

// Product card for the multi-pair emails, copied from the approved
// mockups: photo on top, then centered name, size and big price. Two of
// these sit side by side per row (see productGrid).
// PHOTO RULE (Maria, 2026-12-01 — «nada sale feo en esos correos»): grid
// card photos ALWAYS render COMPLETE at natural aspect (width:100%,
// height:auto, white background). NEVER a fixed height or object-fit:
// cover — that cropped the Jordan Relentless Bred photo in the first
// Hot Deals send. Uniformity comes from the white card, never cropping.
function newArrivalCard(p) {
  const link = 'https://andysshoesupply.com/#item-' + encodeURIComponent(p.id);
  const img = escHtml(newArrivalImg(p));
  const title = escHtml(p.title || p.name || 'New arrival');
  const price = '$' + Number(p.price_direct || p.price || 0).toFixed(2);
  const sizeLine = p.size ? `<div style="font-size:14px;color:#555555;margin-top:4px">Size ${escHtml(p.size)}</div>` : '';
  return '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border:2px solid #eeeeee;border-radius:16px;overflow:hidden">'
    + `<tr><td style="padding:0;background:#ffffff"><a href="${link}" style="text-decoration:none"><img src="${img}" alt="${title}" width="272" style="width:100%;height:auto;display:block;border:0"></a></td></tr>`
    + '<tr><td align="center" style="padding:12px 14px 16px;text-align:center">'
    + `<a href="${link}" style="text-decoration:none;color:#111111"><div style="font-size:16px;font-weight:900;color:#111111;line-height:1.25">${title}</div></a>`
    + sizeLine
    + `<div style="font-size:25px;font-weight:900;color:#111111;margin-top:7px">${price}</div>`
    + '</td></tr></table>';
}

// Hot Deals card (approved mockup): same grid card, plus the red
// SAVE 15% badge next to the store price and the struck-through eBay
// price underneath.
function hotDealCard(p) {
  const link = 'https://andysshoesupply.com/#item-' + encodeURIComponent(p.id);
  const img = escHtml(newArrivalImg(p));
  const title = escHtml(p.title || p.name || 'Hot deal');
  const price = '$' + storePriceOf(p).toFixed(2);
  const ebay = '$' + ebayPriceOf(p).toFixed(2);
  const sizeLine = p.size ? `<div style="font-size:14px;color:#555555;margin-top:4px">Size ${escHtml(p.size)}</div>` : '';
  return '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border:2px solid #eeeeee;border-radius:16px;overflow:hidden">'
    + `<tr><td style="padding:0;background:#ffffff"><a href="${link}" style="text-decoration:none"><img src="${img}" alt="${title}" width="272" style="width:100%;height:auto;display:block;border:0"></a></td></tr>`
    + '<tr><td align="center" style="padding:12px 14px 16px;text-align:center">'
    + `<a href="${link}" style="text-decoration:none;color:#111111"><div style="font-size:16px;font-weight:900;color:#111111;line-height:1.25">${title}</div></a>`
    + sizeLine
    + `<div style="font-size:25px;font-weight:900;color:#111111;margin-top:7px">${price} <span style="display:inline-block;background:#e01a22;color:#ffffff;font-size:13px;font-weight:900;border-radius:999px;padding:4px 12px;vertical-align:middle">SAVE 15%</span></div>`
    + `<div style="font-size:15px;color:#999999;font-weight:700;text-decoration:line-through;margin-top:3px">eBay ${ebay}</div>`
    + '</td></tr></table>';
}

// Lays products out in the mockups' 2-per-row grid.
function productGrid(products, cardFn = newArrivalCard) {
  const list = (products || []).filter(Boolean);
  let rows = '';
  for (let i = 0; i < list.length; i += 2) {
    rows += '<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>'
      + '<td width="50%" valign="top" style="padding:0 8px 16px 0">' + cardFn(list[i]) + '</td>'
      + '<td width="50%" valign="top" style="padding:0 0 16px 8px">' + (list[i + 1] ? cardFn(list[i + 1]) : '') + '</td>'
      + '</tr></table>';
  }
  return `<div style="padding:16px 26px 0">${rows}</div>`;
}

// ---------- Featured-picks fallback (Maria, 2026-11-08) ----------
// When there is no new-arrivals batch (fewer than 20 un-mailed pairs),
// keep subscribers warm: every 4 days, an email with 10 RANDOM pairs from
// the top brands (Hoka, Nike, Jordan, New Balance). Never within 4 days
// of ANY promo email (digest or featured), so inboxes never get flooded.
const FEATURED_MIN_DAYS = 4;
const FEATURED_BRANDS = ['hoka', 'nike', 'jordan', 'new balance'];
function featuredPicks() {
  const pool = CATALOG.filter(p => p && (p.qty || 0) > 0 && FEATURED_BRANDS.includes(String(p.brand || '').trim().toLowerCase()));
  const arr = pool.slice();
  for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); const t = arr[i]; arr[i] = arr[j]; arr[j] = t; }
  return dedupeByModel(arr).slice(0, 10);
}
function daysSinceSetting(key) {
  const v = getSetting(key, null);
  return v ? (Date.now() - new Date(v).getTime()) / 86400000 : Infinity;
}

// Shared anti-spam gate (Maria): NO promotional email of ANY kind may
// go out less than FEATURED_MIN_DAYS after the previous one. The
// new-arrivals digest, the featured picks and Hot Deals all read (and
// stamp) the same markers, so promos never bunch up in an inbox.
const PROMO_LAST_SENT_KEYS = ['newarrivals_last_sent', 'featured_last_sent', 'hotdeals_last_sent'];
function daysSinceLastPromo() {
  return Math.min(...PROMO_LAST_SENT_KEYS.map(daysSinceSetting));
}

app.post('/api/cron/new-arrivals', async (req, res) => {
  try {
    const secret = process.env.CRON_SECRET;
    if (!secret) return res.status(503).json({ ok: false, error: 'CRON_SECRET not configured' });
    const a = Buffer.from(req.get('x-cron-secret') || ''), b = Buffer.from(secret);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b))
      return res.status(401).json({ ok: false, error: 'unauthorized' });

    const dry = req.query.dry === '1';
    const testTo = String(req.query.to || '').trim().toLowerCase();
    const candidates = newArrivalCandidates();
    const pending = candidates.length;

    // Preview to a single address (Maria's), without marking anything as
    // mailed. Works even before the threshold is reached.
    if (dry && testTo) {
      if (!RESEND_API_KEY) return res.status(503).json({ ok: false, error: 'email not configured (set RESEND_API_KEY)' });
      const cards = productGrid(candidates.slice(0, 10));
      await sendEmail({
        to: testTo,
        subject: `[Preview] ${pending} new pairs at Andy's Shoe Supply`,
        html: emailShell(emailBody(`<p style="font-size:14px;font-weight:700;letter-spacing:2px;color:#d22;margin:0">👀 PREVIEW — NOT MAILED TO ANYONE</p>`)
          + emailBand('JUST LANDED', 'New Arrivals')
          + `<p style="text-align:center;font-size:18.5px;line-height:1.6;color:#222222;padding:24px 40px 2px;margin:0">${pending} brand-new pairs just hit our direct store — and remember, everything at Andy's Shoe Supply is always <strong>15% OFF the eBay price</strong>. No codes, no games, every day.</p>`
          + `<p style="text-align:center;font-size:15px;line-height:1.6;color:#555555;padding:8px 40px 0;margin:0">This is exactly how the email your subscribers would get looks. Here are 10 of the ${pending} fresh pairs:</p>`
          + cards
          + emailBody(`<p style="font-size:15px;line-height:1.6;color:#333333;margin:0">And that's just a taste — there are <strong>${pending} fresh pairs</strong> waiting. They go fast, so don't sleep on your size.</p>`)
          + emailCta('https://andysshoesupply.com/#new-arrivals-rail', 'Shop new arrivals →')
          + `<p style="text-align:center;color:#444444;font-size:15px;padding:14px 30px 2px;margin:0">100% authentic · Fast US shipping · <strong>FREE pickup in Hereford, TX</strong></p>`),
        text: `PREVIEW (not mailed). NEW ARRIVALS JUST LANDED: ${pending} brand-new pairs at Andy's Shoe Supply, always 15% OFF the eBay price. See: https://andysshoesupply.com/#new-arrivals-rail`,
      });
      return res.json({ ok: true, sent: 0, reason: 'preview', pending, previewTo: testTo });
    }

    if (pending < NEWARRIVALS_THRESHOLD) {
      // No batch ready — featured-picks fallback, at most one promo
      // email of any kind every 4 days (Maria, 2026-11-08).
      const lastAny = daysSinceLastPromo();
      if (lastAny < FEATURED_MIN_DAYS)
        return res.json({ ok: true, sent: 0, reason: 'not_ready', pending, threshold: NEWARRIVALS_THRESHOLD });
      const picks = featuredPicks();
      if (picks.length < 10)
        return res.json({ ok: true, sent: 0, reason: 'not_ready', pending, threshold: NEWARRIVALS_THRESHOLD });
      if (dry)
        return res.json({ ok: true, sent: 0, reason: 'dry_run_featured', pending, picks: picks.map(p => ({ id: p.id, title: p.title, price_direct: p.price_direct, brand: p.brand, size: p.size })) });
      if (!RESEND_API_KEY) return res.status(503).json({ ok: false, error: 'email not configured (set RESEND_API_KEY)' });
      const fusers = db.prepare('SELECT id, email, name FROM users WHERE unsubscribed = 0 AND email_verified = 1 ORDER BY id')
        .all()
        .filter(u => !isHouseEmail(u.email));
      const fsubject = `10 pairs picked for you: Hoka, Nike, Jordan & New Balance — Andy's Shoe Supply`;
      const cards = productGrid(picks);
      let fsent = 0, ffailed = 0, fsampleHtml = null, fsampleText = null, fsampleUnsub = '';
      for (const u of fusers) {
        const first = String(u.name || '').trim().split(/\s+/)[0];
        const unsub = unsubscribeUrl(req, u.id, u.email);
        const mailHtml = emailShell(
            emailBand('MOST WANTED', 'Top Sellers')
            + `<p style="text-align:center;font-size:18.5px;line-height:1.6;color:#222222;padding:24px 40px 2px;margin:0">Hi${first ? ' ' + escHtml(first) : ''}! 👋 We pulled <strong>10 pairs</strong> from the brands everyone asks for — <strong>Hoka, Nike, Jordan and New Balance</strong> — all in stock right now, and always <strong>15% OFF the eBay price</strong>. No codes, no games, every day.</p>`
            + cards
            + emailBody(`<p style="font-size:15px;line-height:1.6;color:#333333;margin:0">Sizes go fast — if your size is here, grab it before someone else does.</p>`)
            + emailCta('https://andysshoesupply.com/', 'Shop top sellers →')
            + `<p style="text-align:center;color:#444444;font-size:15px;padding:14px 30px 2px;margin:0">100% authentic · Fast US shipping · <strong>FREE pickup in Hereford, TX</strong></p>`
            + emailBody(`<p style="font-size:12px;color:#888;margin:0">You're receiving this because you have an account at Andy's Shoe Supply. <a href="${unsub}">Unsubscribe</a></p>`)
          );
        const mailText = `Hi${first ? ' ' + first : ''}! We picked 10 pairs for you from Hoka, Nike, Jordan and New Balance at Andy's Shoe Supply (always 15% OFF the eBay price). See them: https://andysshoesupply.com/\n\n—\nDon't want these emails? Unsubscribe here: ${unsub}`;
        const r = await sendEmail({ to: u.email, subject: fsubject, html: mailHtml, text: mailText, headers: { 'List-Unsubscribe': `<${unsub}>` } });
        if (r.ok) { fsent++; if (!fsampleHtml) { fsampleHtml = mailHtml; fsampleText = mailText; fsampleUnsub = unsub; } } else ffailed++;
        if (fusers.length > 1) await new Promise(done => setTimeout(done, 350));
      }
      console.log(`[email] featured picks: ${fsent} sent, ${ffailed} failed, ${fusers.length} recipients`);
      if (fsent > 0) setSetting('featured_last_sent', new Date().toISOString());
      if (fsent > 0 && fsampleHtml) {
        const safeHtml = fsampleUnsub ? fsampleHtml.split(fsampleUnsub).join('#') : fsampleHtml;
        const safeText = fsampleUnsub ? fsampleText.split(fsampleUnsub).join('(unsubscribe link disabled in your review copy)') : fsampleText;
        await sendOwnerPromoCopy({ subject: fsubject, html: safeHtml, text: safeText });
      }
      return res.json({ ok: true, sent: fsent, failed: ffailed, kind: 'featured', pairs: picks.length, recipients: fusers.length, pending });
    }

    const lastSent = getSetting('newarrivals_last_sent', null);
    if (lastSent && (Date.now() - new Date(lastSent).getTime()) < NEWARRIVALS_MIN_DAYS * 24 * 3600 * 1000)
      return res.json({ ok: true, sent: 0, reason: 'cooldown', pending });

    // Shared gate: a featured-picks or Hot Deals email inside the last
    // FEATURED_MIN_DAYS also holds the digest (promos never bunch up).
    if (Math.min(daysSinceSetting('featured_last_sent'), daysSinceSetting('hotdeals_last_sent')) < FEATURED_MIN_DAYS)
      return res.json({ ok: true, sent: 0, reason: 'cooldown', pending });

    if (dry)
      return res.json({ ok: true, sent: 0, reason: 'dry_run_ready', pending, threshold: NEWARRIVALS_THRESHOLD,
        featured: candidates.slice(0, 10).map(p => ({ id: p.id, title: p.title, price_direct: p.price_direct, brand: p.brand, size: p.size })),
        recipientCount: db.prepare('SELECT email FROM users WHERE unsubscribed = 0').all().filter(r => !isHouseEmail(r.email)).length });

    if (!RESEND_API_KEY) return res.status(503).json({ ok: false, error: 'email not configured (set RESEND_API_KEY)' });

    const users = db.prepare('SELECT id, email, name, favorite_brand, favorite_size FROM users WHERE unsubscribed = 0 AND email_verified = 1 ORDER BY id')
      .all()
      .filter(u => !isHouseEmail(u.email));
    const subject = `Fresh arrivals: ${pending} new pairs at Andy's Shoe Supply`;
    const featured = candidates.slice(0, 10);
    let sent = 0, failed = 0;
    let sampleHtml = null, sampleText = null, sampleUnsub = ''; // first successful send, for the owner's review copy
    for (const u of users) {
      const picks = pick3NewArrivals(u, candidates);
      const first = String(u.name || '').trim().split(/\s+/)[0];
      const unsub = unsubscribeUrl(req, u.id, u.email);
      const personal = (u.favorite_brand || u.favorite_size)
        ? `Picked for you — ${escHtml([u.favorite_brand, u.favorite_size && ('size ' + u.favorite_size)].filter(Boolean).join(' · '))}.`
        : `Here are 10 of the ${pending} freshest pairs:`;
      const mailHtml = emailShell(
          emailBand('JUST LANDED', 'New Arrivals')
          + `<p style="text-align:center;font-size:18.5px;line-height:1.6;color:#222222;padding:24px 40px 2px;margin:0">Hi${first ? ' ' + escHtml(first) : ''}! 👋 <strong>${pending} brand-new pairs</strong> just hit our direct store — and remember, everything at Andy's Shoe Supply is always <strong>15% OFF the eBay price</strong>. No codes, no games, every day.</p>`
          + `<p style="text-align:center;font-size:15px;line-height:1.6;color:#555555;padding:8px 40px 0;margin:0">${personal}</p>`
          + productGrid(picks)
          + emailBody(`<p style="font-size:15px;line-height:1.6;color:#333333;margin:0">And that's just a taste — there are <strong>${pending} fresh pairs</strong> waiting for you. They go fast, so don't sleep on your size.</p>`)
          + emailCta('https://andysshoesupply.com/#new-arrivals-rail', 'Shop new arrivals →')
          + `<p style="text-align:center;color:#444444;font-size:15px;padding:14px 30px 2px;margin:0">100% authentic · Fast US shipping · <strong>FREE pickup in Hereford, TX</strong></p>`
          + emailBody(`<p style="font-size:12px;color:#888;margin:0">You're receiving this because you have an account at Andy's Shoe Supply. <a href="${unsub}">Unsubscribe</a></p>`)
        );
      const mailText = `Hi${first ? ' ' + first : ''}! ${pending} new pairs just landed at Andy's Shoe Supply (always 15% OFF the eBay price). See them: https://andysshoesupply.com/#new-arrivals-rail\n\n—\nDon't want these emails? Unsubscribe here: ${unsub}`;
      const r = await sendEmail({
        to: u.email,
        subject,
        html: mailHtml,
        text: mailText,
        headers: { 'List-Unsubscribe': `<${unsub}>` },
      });
      if (r.ok) { sent++; if (!sampleHtml) { sampleHtml = mailHtml; sampleText = mailText; sampleUnsub = unsub; } } else failed++;
      if (users.length > 1) await new Promise(done => setTimeout(done, 350));
    }
    console.log(`[email] new-arrivals digest: ${sent} sent, ${failed} failed, ${users.length} recipients, ${pending} pairs`);
    if (sent > 0) {
      setSetting('newarrivals_mailed', getMailedNewArrivals().concat(candidates.map(p => String(p.id))));
      setSetting('newarrivals_last_sent', new Date().toISOString());
    }
    if (sent > 0 && sampleHtml) {
      // Owner copy only: neutralize the sampled customer's personal
      // unsubscribe link so a tap can never unsubscribe a real customer.
      const safeHtml = sampleUnsub ? sampleHtml.split(sampleUnsub).join('#') : sampleHtml;
      const safeText = sampleUnsub ? sampleText.split(sampleUnsub).join('(unsubscribe link disabled in your review copy)') : sampleText;
      await sendOwnerPromoCopy({ subject, html: safeHtml, text: safeText });
    }
    res.json({ ok: true, sent, failed, recipients: users.length, pending, mailed: sent > 0, ownerCopy: sent > 0 && !!sampleHtml });
  } catch (e) {
    console.error('new-arrivals digest error:', e.message);
    res.status(500).json({ ok: false, error: 'digest failed', detail: e.message });
  }
});

// ---------- Preferences nudge (Maria, 2026-10-10) ----------
// One-off: invite subscribers who haven't set favorite brand/size to add
// them in My Account, so the new-arrivals digest can personalize their
// 10 picks. POST /api/cron/preferences-nudge (header x-cron-secret).
// ?to=address sends a single preview without touching anyone else.
app.post('/api/cron/preferences-nudge', async (req, res) => {
  try {
    const secret = process.env.CRON_SECRET;
    if (!secret) return res.status(503).json({ ok: false, error: 'CRON_SECRET not configured' });
    const a = Buffer.from(req.get('x-cron-secret') || ''), b = Buffer.from(secret);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b))
      return res.status(401).json({ ok: false, error: 'unauthorized' });
    if (!RESEND_API_KEY) return res.status(503).json({ ok: false, error: 'email not configured (set RESEND_API_KEY)' });

    const previewTo = String(req.query.to || '').trim().toLowerCase();
    const accountLink = 'https://andysshoesupply.com/#preferences';
    const bodyHtml = (first, unsub) =>
      emailBand('MAKE IT YOURS', 'Get picks made for you')
      + emailBody(`<p style="font-size:17px;font-weight:700;color:#333333;margin:0 0 10px">Hi${first ? ' ' + escHtml(first) : ''}! 👋</p>`
      + `<p style="font-size:16px;line-height:1.65;color:#333333;margin:0 0 12px">Quick favor that takes 20 seconds: add your <strong>favorite brand</strong> and your <strong>shoe size</strong> to your account. That way, when new pairs land, the email we send you shows the ones <strong>you'll actually love</strong> — your brand, your size, first.</p>`
      + `<p style="font-size:15px;line-height:1.6;color:#555555;margin:0">Go to <strong>My Account → My preferences</strong>, pick your brand and size, hit save. Done. ✅</p>`)
      + emailCta(accountLink, 'Update my preferences')
      + `<p style="text-align:center;color:#444444;font-size:15px;padding:14px 30px 2px;margin:0">100% authentic · Always 15% OFF the eBay price · <strong>FREE pickup in Hereford, TX</strong></p>`
      + (unsub ? emailBody(`<p style="font-size:12px;color:#888;margin:0">You're receiving this because you have an account at Andy's Shoe Supply. <a href="${unsub}">Unsubscribe</a></p>`) : '');

    if (previewTo) {
      await sendEmail({
        to: previewTo,
        subject: `[Preview] Get picks made for you — Andy's Shoe Supply`,
        html: emailShell(emailBody(`<p style="font-size:14px;font-weight:700;letter-spacing:2px;color:#d22;margin:0">👀 PREVIEW — NOT MAILED TO ANYONE</p>`) + bodyHtml('', '')),
        text: `PREVIEW (not mailed). Add your favorite brand and size in My Account so our new-arrivals emails show your pairs first: ${accountLink}`,
      });
      return res.json({ ok: true, sent: 0, reason: 'preview', previewTo });
    }

    const users = db.prepare("SELECT id, email, name FROM users WHERE unsubscribed = 0 AND email_verified = 1 AND (favorite_brand IS NULL OR favorite_brand = '' OR favorite_size IS NULL OR favorite_size = '') ORDER BY id")
      .all()
      .filter(u => !isHouseEmail(u.email));
    let sent = 0, failed = 0;
    let sampleHtml = null, sampleText = null, sampleUnsub = ''; // first successful send, for the owner's review copy
    for (const u of users) {
      const first = String(u.name || '').trim().split(/\s+/)[0];
      const unsub = unsubscribeUrl(req, u.id, u.email);
      const mailHtml = emailShell(bodyHtml(first, unsub));
      const mailText = `Hi${first ? ' ' + first : ''}! Add your favorite brand and shoe size in My Account (My preferences) so our new-arrivals emails show the pairs you'll actually love — your brand, your size, first: ${accountLink}\n\n—\nDon't want these emails? Unsubscribe here: ${unsub}`;
      const r = await sendEmail({
        to: u.email,
        subject: `Get shoe picks made for you 👟 — Andy's Shoe Supply`,
        html: mailHtml,
        text: mailText,
        headers: { 'List-Unsubscribe': `<${unsub}>` },
      });
      if (r.ok) { sent++; if (!sampleHtml) { sampleHtml = mailHtml; sampleText = mailText; sampleUnsub = unsub; } } else failed++;
      if (users.length > 1) await new Promise(done => setTimeout(done, 350));
    }
    console.log(`[email] preferences nudge: ${sent} sent, ${failed} failed, ${users.length} recipients`);
    if (sent > 0 && sampleHtml) {
      // Owner copy only: neutralize the sampled customer's personal
      // unsubscribe link so a tap can never unsubscribe a real customer.
      const safeHtml = sampleUnsub ? sampleHtml.split(sampleUnsub).join('#') : sampleHtml;
      const safeText = sampleUnsub ? sampleText.split(sampleUnsub).join('(unsubscribe link disabled in your review copy)') : sampleText;
      await sendOwnerPromoCopy({ subject: `Get shoe picks made for you 👟 — Andy's Shoe Supply`, html: safeHtml, text: safeText });
    }
    res.json({ ok: true, sent, failed, recipients: users.length, ownerCopy: sent > 0 && !!sampleHtml });
  } catch (e) {
    console.error('preferences nudge error:', e.message);
    res.status(500).json({ ok: false, error: 'nudge failed', detail: e.message });
  }
});

// ---------- Hot Deals promo (Maria, 2026-12-01) ----------
// A fourth promo flavor in the approved brand design: 4 TOP pairs
// (Hoka, Nike, Jordan, New Balance, adidas Samba/Gazelle — the brands
// everyone asks for), in stock, distinct models, ordered by the
// BIGGEST dollar saving (eBay price − store price). NOT the cheapest
// pairs — Maria corrected the first brief: Hot Deals = top shoes.
// Fired manually / by an external cron via POST /api/cron/hot-deals
// (header x-cron-secret); nothing here schedules it. It shares the
// global anti-spam gate with the digest and the featured picks
// (daysSinceLastPromo / FEATURED_MIN_DAYS), and stamps
// hotdeals_last_sent when it goes out, so no two promos ever land
// less than 4 days apart.
const HOT_DEAL_BRANDS = ['hoka', 'nike', 'jordan', 'new balance'];
function isHotDealProduct(p) {
  const brand = String(p.brand || '').trim().toLowerCase();
  if (HOT_DEAL_BRANDS.includes(brand)) return true;
  if (brand === 'adidas') {
    const t = String(p.title || p.name || '').toLowerCase();
    return t.includes('samba') || t.includes('gazelle');
  }
  return false;
}
function hotDealPicks() {
  const saving = (p) => ebayPriceOf(p) - storePriceOf(p);
  const pool = CATALOG.filter(p => p && (p.qty || 0) > 0 && !digestExcluded(p) && isHotDealProduct(p) && saving(p) > 0);
  const sorted = pool.slice().sort((a, b) => saving(b) - saving(a));
  return dedupeByModel(sorted).slice(0, 4);
}

app.post('/api/cron/hot-deals', async (req, res) => {
  try {
    const secret = process.env.CRON_SECRET;
    if (!secret) return res.status(503).json({ ok: false, error: 'CRON_SECRET not configured' });
    const a = Buffer.from(req.get('x-cron-secret') || ''), b = Buffer.from(secret);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b))
      return res.status(401).json({ ok: false, error: 'unauthorized' });
    if (!RESEND_API_KEY) return res.status(503).json({ ok: false, error: 'email not configured (set RESEND_API_KEY)' });

    const dry = req.query.dry === '1';
    const testTo = String(req.query.to || '').trim().toLowerCase();
    const picks = hotDealPicks();
    if (picks.length < 4)
      return res.json({ ok: true, sent: 0, reason: 'not_ready', picks: picks.length });
    const lowest = Math.min(...picks.map(p => storePriceOf(p)));
    const subject = `🔥 Hot Deals: pairs from $${lowest.toFixed(2)} — 15% less than eBay`;
    const bodyHtml = (first, unsub) =>
      emailBand('THIS WEEK ONLY', 'Hot Deals 🔥')
      + `<p style="text-align:center;font-size:18.5px;line-height:1.6;color:#222222;padding:24px 40px 2px;margin:0">Hi${first ? ' ' + escHtml(first) : ''}! 👋 Real deals, priced to move — <strong>15% less than on eBay</strong> and gone when they're gone:</p>`
      + productGrid(picks, hotDealCard)
      + emailCta('https://andysshoesupply.com/', 'Shop hot deals →')
      + `<p style="text-align:center;color:#444444;font-size:15px;padding:14px 30px 2px;margin:0">100% authentic · <strong>FREE pickup in Hereford, TX</strong> · Fast shipping anywhere in the US</p>`
      + (unsub ? emailBody(`<p style="font-size:12px;color:#888;margin:0">You're receiving this because you have an account at Andy's Shoe Supply. <a href="${unsub}">Unsubscribe</a></p>`) : '');
    const bodyText = (first, unsub) =>
      `Hi${first ? ' ' + first : ''}! This week's Hot Deals at Andy's Shoe Supply — top pairs, 15% less than on eBay:\n\n`
      + picks.map(p => `🔥 ${p.title || p.name} — $${storePriceOf(p).toFixed(2)} (eBay $${ebayPriceOf(p).toFixed(2)}) — https://andysshoesupply.com/#item-${encodeURIComponent(p.id)}`).join('\n')
      + `\n\nShop: https://andysshoesupply.com/\n\n—\nDon't want these emails? Unsubscribe here: ${unsub}`;

    // Preview to a single address, without touching the gate.
    if (dry && testTo) {
      await sendEmail({
        to: testTo,
        subject: `[Preview] ${subject}`,
        html: emailShell(emailBody(`<p style="font-size:14px;font-weight:700;letter-spacing:2px;color:#d22;margin:0">👀 PREVIEW — NOT MAILED TO ANYONE</p>`) + bodyHtml('', '')),
        text: `PREVIEW (not mailed). ${subject}. See: https://andysshoesupply.com/`,
      });
      return res.json({ ok: true, sent: 0, reason: 'preview', previewTo: testTo, picks: picks.map(p => String(p.id)) });
    }
    if (dry)
      return res.json({ ok: true, sent: 0, reason: 'dry_run', picks: picks.map(p => ({ id: p.id, title: p.title, price: ebayPriceOf(p), price_direct: storePriceOf(p), saving: ebayPriceOf(p) - storePriceOf(p) })) });

    // Shared anti-spam gate: no promo of any kind in the last 4 days.
    // {"force": true} skips ONLY this gate — Maria's direct order for
    // the first Hot Deals send (2026-12-01: «Sí, envíalo a todos»).
    // Every other condition (verified subscribers, house exclusions,
    // top in-stock pairs, distinct models) always applies.
    const force = (req.body && req.body.force === true) || req.query.force === '1';
    if (!force && daysSinceLastPromo() < FEATURED_MIN_DAYS)
      return res.json({ ok: true, sent: 0, reason: 'cooldown', lastPromoDays: daysSinceLastPromo() });
    if (force) console.log('[email] hot deals: gate skipped by force (Maria\'s direct order)');

    const users = db.prepare('SELECT id, email, name FROM users WHERE unsubscribed = 0 AND email_verified = 1 ORDER BY id')
      .all()
      .filter(u => !isHouseEmail(u.email));
    let sent = 0, failed = 0;
    let sampleHtml = null, sampleText = null, sampleUnsub = ''; // first successful send, for the owner's review copy
    for (const u of users) {
      const first = String(u.name || '').trim().split(/\s+/)[0];
      const unsub = unsubscribeUrl(req, u.id, u.email);
      const mailHtml = emailShell(bodyHtml(first, unsub));
      const mailText = bodyText(first, unsub);
      const r = await sendEmail({ to: u.email, subject, html: mailHtml, text: mailText, headers: { 'List-Unsubscribe': `<${unsub}>` } });
      if (r.ok) { sent++; if (!sampleHtml) { sampleHtml = mailHtml; sampleText = mailText; sampleUnsub = unsub; } } else failed++;
      if (users.length > 1) await new Promise(done => setTimeout(done, 350));
    }
    console.log(`[email] hot deals: ${sent} sent, ${failed} failed, ${users.length} recipients`);
    if (sent > 0) setSetting('hotdeals_last_sent', new Date().toISOString());
    if (sent > 0 && sampleHtml) {
      const safeHtml = sampleUnsub ? sampleHtml.split(sampleUnsub).join('#') : sampleHtml;
      const safeText = sampleUnsub ? sampleText.split(sampleUnsub).join('(unsubscribe link disabled in your review copy)') : sampleText;
      await sendOwnerPromoCopy({ subject, html: safeHtml, text: safeText });
    }
    res.json({ ok: true, sent, failed, recipients: users.length, picks: picks.map(p => String(p.id)), ownerCopy: sent > 0 && !!sampleHtml });
  } catch (e) {
    console.error('hot deals error:', e.message);
    res.status(500).json({ ok: false, error: 'hot deals failed', detail: e.message });
  }
});

// ---------- Favorites: products the current visitor liked ----------
app.get('/api/likes/mine', (req, res) => {
  const v = String(req.query.voter || req.get('x-voter') || '').trim();
  if (!/^[A-Za-z0-9-]{8,64}$/.test(v)) return res.json({ voter: null, favorites: [] });
  const voter = 'v:' + v;
  const rows = db.prepare('SELECT product_id FROM like_votes WHERE voter = ? ORDER BY rowid DESC').all(voter);
  res.json({ voter, favorites: rows.map(r => r.product_id) });
});

// ---------- Likes (public, shared across all visitors) ----------
app.get('/api/likes/:productId', (req, res) => {
  const id = String(req.params.productId);
  const row = db.prepare('SELECT count FROM likes WHERE product_id = ?').get(id);
  res.json({ productId: id, likes: row ? row.count : 0, liked: !!db.prepare('SELECT 1 FROM like_votes WHERE product_id=? AND voter=?').get(id, voterOf(req, id)) });
});

app.post('/api/likes/:productId/toggle', (req, res) => {
  const id = String(req.params.productId);
  const voter = voterOf(req, id);
  // House votes (owner's marked devices / house accounts) are still recorded
  // — her own favorites keep working — but they NEVER move the public
  // counter shown in the store or the panel (Maria, 2026-10-15).
  const house = isHouseRequest(req) ? 1 : 0;
  let liked;
  const voted = db.prepare('SELECT house FROM like_votes WHERE product_id=? AND voter=?').get(id, voter);
  if (voted) {
    db.prepare('DELETE FROM like_votes WHERE product_id=? AND voter=?').run(id, voter);
    if (!voted.house) {
      db.prepare('INSERT INTO likes (product_id, count) VALUES (?, 0) ON CONFLICT(product_id) DO UPDATE SET count = MAX(0, count - 1)').run(id);
    }
    liked = false;
  } else {
    db.prepare('INSERT INTO like_votes (product_id, voter, house) VALUES (?, ?, ?)').run(id, voter, house);
    if (!house) {
      db.prepare('INSERT INTO likes (product_id, count) VALUES (?, 1) ON CONFLICT(product_id) DO UPDATE SET count = count + 1').run(id);
    }
    liked = true;
  }
  const row = db.prepare('SELECT count FROM likes WHERE product_id = ?').get(id);
  res.json({ productId: id, likes: row ? row.count : 0, liked });
});

// ---------- Reviews (public) ----------
app.get('/api/reviews/:productId', (req, res) => {
  const id = String(req.params.productId);
  const rows = db.prepare(`SELECT name, rating, text, created_at, verified FROM reviews WHERE product_id=? AND approved=1 ORDER BY id DESC LIMIT 100`).all(id)
    .map(r => ({ name: r.name, rating: r.rating, text: r.text, created_at: r.created_at, verified: !!r.verified, productId: id }));
  const avg = db.prepare(`SELECT AVG(rating) AS a, COUNT(*) AS n FROM reviews WHERE product_id=? AND approved=1`).get(id);
  res.json({ productId: id, average: avg.a ? Math.round(avg.a * 10) / 10 : null, count: avg.n, reviews: rows });
});

app.post('/api/reviews/:productId', (req, res) => {
  const id = String(req.params.productId);
  const name = String(req.body.name || '').trim().slice(0, 40);
  const text = String(req.body.text || '').trim().slice(0, 500);
  const rating = Number(req.body.rating);
  if (!byId.has(id)) return res.status(404).json({ error: 'Unknown product' });
  if (!name || !text || !(rating >= 1 && rating <= 5)) return res.status(400).json({ error: 'Name, rating 1-5 and review text are required' });
  // Purchase gate (Maria's rule): only a buyer can review, proven by the
  // review_token emailed with their order; one review per product per purchase.
  const tokenRow = getReviewToken(req.body.review_token);
  if (!tokenRow || !tokenRow.order_id || !orderIncludesProduct(tokenRow.order_id, id)
      || db.prepare('SELECT 1 FROM reviews WHERE product_id=? AND review_token=?').get(id, tokenRow.token))
    return res.status(403).json({ error: 'Reviews are only available after a purchase' });
  db.prepare(`INSERT INTO reviews (product_id, name, rating, text, verified, review_token) VALUES (?, ?, ?, ?, 1, ?)`)
    .run(id, name, rating, text, tokenRow.token);
  res.json({ ok: true, verified: true });
});

// ---------- Store reviews (public, about the shop in general) ----------
app.get('/api/store-reviews', (req, res) => {
  const rows = db.prepare(`SELECT name, rating, text, created_at, verified, product_id FROM reviews WHERE product_id='STORE' AND approved=1 ORDER BY id DESC LIMIT 100`).all()
    .map(r => ({ name: r.name, rating: r.rating, text: r.text, created_at: r.created_at, verified: !!r.verified, productId: r.product_id }));
  const avg = db.prepare(`SELECT AVG(rating) AS a, COUNT(*) AS n FROM reviews WHERE product_id='STORE' AND approved=1`).get();
  res.json({ average: avg.a ? Math.round(avg.a * 10) / 10 : null, count: avg.n, reviews: rows });
});

app.post('/api/store-reviews', (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 40);
  const text = String(req.body.text || '').trim().slice(0, 500);
  const rating = Number(req.body.rating);
  if (!name || !text || !(rating >= 1 && rating <= 5)) return res.status(400).json({ error: 'Name, rating 1-5 and review text are required' });
  // Purchase gate (Maria's rule): one store review per purchase, proven by
  // the review_token emailed with the order; consumed on first use.
  const tokenRow = getReviewToken(req.body.review_token);
  if (!tokenRow || !tokenRow.order_id || tokenRow.used_store)
    return res.status(403).json({ error: 'Reviews are only available after a purchase' });
  db.prepare(`INSERT INTO reviews (product_id, name, rating, text, verified, review_token) VALUES ('STORE', ?, ?, ?, 1, ?)`)
    .run(name, rating, text, tokenRow.token);
  db.prepare('UPDATE review_tokens SET used_store = 1 WHERE token = ?').run(tokenRow.token);
  res.json({ ok: true, verified: true });
});

// ---------- Shipping price charged to the customer ----------
// Maria's rule, updated 2026-12-09: FLAT $9.00 shipping is BACK for store
// checkout («Vuelve a poner flat shipping en la página de $9»). From
// 2026-12-01 to 2026-12-09 the checkout charged CALCULATED shipping via
// computeShipping() (real carrier rate, capped at $12.95, minus $2 per
// unit priced over $30); computeShipping() now returns the flat $9.00
// again and the calculated path (providerQuote / estimateShippingDollars)
// stays in the file dormant. Local Hereford pickup stays free.
const SHIPPING_FLAT_CENTS = 900;
const SHIPPING_CAP_CENTS = 1295;
const DEPT_WEIGHT_LB = { Men: 3.0, Unisex: 2.8, Women: 2.5, Kids: 1.8, Baby: 1.0, Toys: 1.5, Electronics: 2.0 };
const DEPT_PARCEL_IN = {
  Men: { l: 13, w: 8, h: 5 }, Unisex: { l: 13, w: 8, h: 5 }, Women: { l: 12, w: 7, h: 4.5 },
  Kids: { l: 10, w: 6, h: 4 }, Baby: { l: 7, w: 5, h: 3 }, Toys: { l: 10, w: 8, h: 6 }, Electronics: { l: 9, w: 7, h: 4 },
};
const ZONE_NEAR = new Set(['TX', 'OK', 'NM', 'KS', 'CO']); // +$0.00
const ZONE_CENTRAL = new Set(['AR', 'LA', 'MO', 'NE', 'SD', 'ND', 'MN', 'IA', 'WI', 'MI', 'IL', 'IN', 'OH', 'KY', 'TN', 'MS', 'AL']); // +$1.50
const ZONE_EAST = new Set(['FL', 'GA', 'SC', 'NC', 'VA', 'WV', 'PA', 'NY', 'NJ', 'CT', 'MA', 'VT', 'NH', 'ME', 'MD', 'DE', 'DC']); // +$3.00
const ZONE_WEST = new Set(['CA', 'OR', 'WA', 'NV', 'AZ', 'UT', 'ID', 'MT', 'WY']); // +$3.00 (AK/HI: +$6.00)
const US_STATE_CODES = {
  ALABAMA: 'AL', ALASKA: 'AK', ARIZONA: 'AZ', ARKANSAS: 'AR', CALIFORNIA: 'CA', COLORADO: 'CO', CONNECTICUT: 'CT',
  DELAWARE: 'DE', 'DISTRICT OF COLUMBIA': 'DC', FLORIDA: 'FL', GEORGIA: 'GA', HAWAII: 'HI', IDAHO: 'ID',
  ILLINOIS: 'IL', INDIANA: 'IN', IOWA: 'IA', KANSAS: 'KS', KENTUCKY: 'KY', LOUISIANA: 'LA', MAINE: 'ME',
  MARYLAND: 'MD', MASSACHUSETTS: 'MA', MICHIGAN: 'MI', MINNESOTA: 'MN', MISSISSIPPI: 'MS', MISSOURI: 'MO',
  MONTANA: 'MT', NEBRASKA: 'NE', NEVADA: 'NV', 'NEW HAMPSHIRE': 'NH', 'NEW JERSEY': 'NJ', 'NEW MEXICO': 'NM',
  'NEW YORK': 'NY', 'NORTH CAROLINA': 'NC', 'NORTH DAKOTA': 'ND', OHIO: 'OH', OKLAHOMA: 'OK', OREGON: 'OR',
  PENNSYLVANIA: 'PA', 'RHODE ISLAND': 'RI', 'SOUTH CAROLINA': 'SC', 'SOUTH DAKOTA': 'SD', TENNESSEE: 'TN',
  TEXAS: 'TX', UTAH: 'UT', VERMONT: 'VT', VIRGINIA: 'VA', WASHINGTON: 'WA', 'WEST VIRGINIA': 'WV',
  WISCONSIN: 'WI', WYOMING: 'WY',
};
function normalizeState(s) {
  const t = String(s || '').trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(t)) return t;
  return US_STATE_CODES[t] || '';
}
const deptOf = (p) => {
  const d = String(p?.department || '').trim();
  return Object.prototype.hasOwnProperty.call(DEPT_WEIGHT_LB, d) ? d : '';
};
const itemWeightLb = (p) => {
  const w = Number(p?.weight_lbs);
  if (Number.isFinite(w) && w > 0) return w;
  return DEPT_WEIGHT_LB[deptOf(p)] ?? 2.5;
};
const itemParcelIn = (p) => {
  const pc = p?.parcel_in || {};
  if (Number(pc.l) > 0 && Number(pc.w) > 0 && Number(pc.h) > 0) return { l: Number(pc.l), w: Number(pc.w), h: Number(pc.h) };
  return DEPT_PARCEL_IN[deptOf(p)] || { l: 13, w: 8, h: 5 };
};
// Cart alert for the store owners (Maria asked 2026-11-08: «tienes que
// avisarme de esas cosas» — she got no notice when a customer put a shoe in
// a cart). Fires ONCE per cart, when a NEW non-empty cart row appears;
// updates to an existing cart do not re-notify. House carts (owner testing)
// never notify. Fire-and-forget: never blocks the storefront sync.
function sendCartNotification(items, itemCount, subtotalCents, email) {
  const subtotal = ((Number(subtotalCents) || 0) / 100).toFixed(2);
  const lines = (items || []).map(it => `• ${orderItemTitle(it)}${Number(it.qty) > 1 ? ` × ${it.qty}` : ''}`);
  const who = email ? `Cliente: ${email}` : 'Visitante (sin cuenta)';
  const text = `¡Carrito nuevo en tu página!\n\n${who}\n\n${lines.join('\n')}\n\nSubtotal: $${subtotal}\n\nTodavía NO es venta — es un carrito activo. Si paga, te llega el aviso de venta.\nVelo en tu panel: https://andysshoesupply.com/admin\n— Andy's Shoe Supply`;
  const html = emailShell(emailBody(
    '<p style="margin-top:0"><strong>¡Carrito nuevo en tu página!</strong></p>'
    + `<p>${escHtml(who)}</p>`
    + '<ul>' + lines.map(l => `<li>${escHtml(l.replace(/^• /, ''))}</li>`).join('') + '</ul>'
    + `<p><strong>Subtotal: $${subtotal}</strong></p>`
    + '<p>Todavía NO es venta — es un carrito activo. Si paga, te llega el aviso de venta.</p>'
    + '<p><a href="https://andysshoesupply.com/admin">Verlo en tu panel</a></p>'
  ));
  return Promise.all(ORDER_NOTIFY_EMAILS.map(to =>
    sendEmail({ to, subject: `🛒 Carrito nuevo en tu página — $${subtotal}`, html, text })));
}

// ---------- Server-side carts (admin visibility, 2026-10-15) ----------
// The storefront mirrors every cart change here: keyed by a per-device id
// for guests, attached to the account email when the customer is logged in.
// Prices are recomputed from the catalog (storePriceOf) — numbers sent by
// the client are never trusted. An empty cart deletes its row, so the panel
// only ever lists live, non-empty carts. The local checkout flow is
// unaffected: this is a mirror for visibility, not a checkout dependency.
app.post('/api/cart/sync', (req, res) => {
  try {
    const cartKey = String((req.body && req.body.cartKey) || '').trim();
    if (!/^[A-Za-z0-9-]{8,64}$/.test(cartKey)) return res.status(400).json({ ok: false, error: 'bad cart key' });
    const rawItems = Array.isArray(req.body && req.body.items) ? req.body.items : [];
    if (!rawItems.length) {
      db.prepare('DELETE FROM carts WHERE cart_key = ?').run(cartKey);
      return res.json({ ok: true, cleared: true });
    }
    const lines = resolveCartLines(rawItems.slice(0, 50));
    // Persist a title snapshot per line: if the shoe later leaves the
    // catalog (sold), the admin panel still shows its name, not the raw id.
    const items = lines.map(l => ({ id: l.id, size: l.size, qty: l.qty, title: (l.p && (l.p.title || l.p.name)) || null }));
    const itemCount = lines.reduce((a, l) => a + l.qty, 0);
    const subtotal = lines.reduce((a, l) => a + Math.round(storePriceOf(l.p) * 100) * l.qty, 0);
    const acct = accountUser(req);
    const existed = db.prepare('SELECT 1 FROM carts WHERE cart_key = ?').get(cartKey);
    db.prepare(`INSERT INTO carts (cart_key, email, items, item_count, subtotal_cents, updated_at)
      VALUES (?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(cart_key) DO UPDATE SET email = COALESCE(excluded.email, carts.email),
        items = excluded.items, item_count = excluded.item_count,
        subtotal_cents = excluded.subtotal_cents, updated_at = datetime('now')`)
      .run(cartKey, acct ? acct.email : null, JSON.stringify(items), itemCount, subtotal);
    if (!existed && !isHouseRequest(req)) {
      sendCartNotification(items, itemCount, subtotal, acct ? acct.email : null)
        .catch(e => console.error('cart notify failed:', e.message));
    }
    res.json({ ok: true, itemCount, subtotal_cents: subtotal });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: e.message || 'cart sync failed' });
  }
});

// Admin: every non-empty cart, latest activity first — customer email when
// known, items with size and quantity, subtotal at direct prices. House
// carts (owner testing with her own accounts) are filtered out: they are
// not customers.
app.get('/api/admin/carts', requireAdmin, async (req, res) => {
  const rows = db.prepare(`SELECT cart_key, email, items, item_count, subtotal_cents, updated_at, created_at
    FROM carts WHERE item_count > 0 ORDER BY updated_at DESC LIMIT 100`).all();
  const visible = rows.filter(r => !isHouseEmail(r.email));
  const out = [];
  for (const r of visible) {
    let items = []; try { items = JSON.parse(r.items || '[]'); } catch {}
    // Bundle shipping for this cart (Maria 2027-01-01: the panel must show
    // the cart's TOTAL price already summed — subtotal + tiered shipping).
    let shipping_cents;
    try {
      const q = await computeShipping(resolveCartLines(items), {});
      shipping_cents = q.amount_cents;
    } catch {
      const n = Math.max(0, Number(r.item_count) || 0);
      shipping_cents = n <= 2 ? 900 : 1500 + 600 * Math.ceil((n - 4) / 2);
    }
    out.push({
      email: r.email || null,
      items: items.map(it => ({ title: orderItemTitle(it), qty: Math.max(1, Number(it.qty) || 1) })),
      item_count: r.item_count,
      subtotal_cents: r.subtotal_cents,
      shipping_cents,
      total_cents: r.subtotal_cents + shipping_cents,
      updated_at: r.updated_at,
      created_at: r.created_at,
    });
  }
  res.json(out);
});

// ---------- Abandoned-cart reminder (Maria, approved 2026-12-01) ----------
// ONE courtesy email per cart, ever — big-brand style ("Still thinking it
// over?"), in the approved brand design: brand header, red band headline
// and a photo card per item (Maria, 2026-12-01: the plain-text
// first version "salió mal" — the reminder must be pretty, with the
// shoe's photo, and always sent from the store's own account/mailer).
// Sent only when ALL of these hold:
//   - the cart carries a real customer email (guest carts store none; house
//     accounts and the store's own address are never customers),
//   - the cart has sat untouched for at least CART_REMINDER_IDLE_HOURS — it
//     is a live, un-completed cart (an emptied or checked-out cart deletes
//     its row via /api/cart/sync), and it is not ancient history, and
//   - EVERY item is still in stock in the live inventory (the same invQty
//     the checkout path enforces — never promise a sold-out pair).
// Urgency copy ("only 1 pair left") is used ONLY when the scarcest item
// really has qty 1; otherwise the email just says "still available"
// (Maria: no fake urgency). reminder_sent_at is claimed atomically BEFORE
// sending so overlapping sweeps can never double-send; the claim is
// released only when the send did not actually go out (Resend error /
// email not configured), so a later sweep may retry a genuinely unsent
// reminder — but a sent one is never, ever repeated.
const CART_REMINDER_IDLE_HOURS = 12;
const CART_REMINDER_MAX_AGE_DAYS = 30;
const CART_REMINDER_SWEEP_MS = 60 * 60 * 1000;
const isCartReminderExcludedEmail = (email) =>
  isHouseEmail(email) || normalizeEmail(email) === 'andyshoesupply@gmail.com';
const sqliteTs = (d) => d.toISOString().slice(0, 19).replace('T', ' ');

// Short product name for the subject line: catalog title minus its size tail.
function cartReminderShortName(p) {
  let t = String((p && (p.title || p.name)) || '').split('/')[0].split(' — ')[0].trim();
  if (t.length > 60) t = t.slice(0, 57).replace(/\s+\S*$/, '') + '…';
  return t || 'your pair';
}

// Size label for a cart line, found the same way orderItemTitle finds
// it: the "__size_X" embedded in the id (Payment Link flow) or the
// item's own size field (dynamic checkout); the catalog size is the
// fallback.
function cartReminderSizeOf(it, p) {
  const raw = String(it.id || '');
  const m = raw.match(/__size_(.+)$/);
  if (m) return m[1];
  if (it.size != null && String(it.size) !== '') return String(it.size);
  return p && p.size ? String(p.size) : '';
}

// One product card in the approved mockup's big-card style (photo on
// top, centered name, size, giant price with the black 15% OFF VS EBAY
// badge) linking to the product's own page /p/<id>/. Maria (2026-12-01):
// the reminder must carry the shoe's PHOTO in the pretty brand design —
// the first version's plain text list "salió mal".
function cartReminderCard({ it, p, baseId }) {
  const link = `https://andysshoesupply.com/p/${baseId}/`;
  const img = escHtml(newArrivalImg(p));
  const title = escHtml(p.title || p.name || 'Your pair');
  const price = '$' + storePriceOf(p).toFixed(2);
  const size = cartReminderSizeOf(it, p);
  const qty = Math.max(1, Number(it.qty) || 1);
  const sizeLine = (size || qty > 1)
    ? `<div style="font-size:17px;color:#555555;margin-top:6px">${size ? 'Size: ' + escHtml(size) : ''}${size && qty > 1 ? ' · ' : ''}${qty > 1 ? 'Qty ' + qty : ''}</div>`
    : '';
  return '<div style="padding:14px 34px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border:2px solid #eeeeee;border-radius:18px;overflow:hidden">'
    + `<tr><td style="padding:0;background:#ffffff"><a href="${link}" style="text-decoration:none"><img src="${img}" alt="${title}" width="572" style="width:100%;height:auto;display:block;border:0"></a></td></tr>`
    + '<tr><td align="center" style="padding:20px 24px 24px;text-align:center">'
    + `<a href="${link}" style="text-decoration:none;color:#111111"><div style="font-size:23px;font-weight:900;color:#111111;line-height:1.25">${title}</div></a>`
    + sizeLine
    + `<div style="margin-top:12px"><span style="font-size:44px;font-weight:900;color:#111111">${price}</span> <span style="display:inline-block;background:#111111;color:#ffffff;font-size:14px;font-weight:900;letter-spacing:1px;padding:5px 14px;border-radius:999px;vertical-align:middle">15% OFF VS EBAY</span></div>`
    + '</td></tr></table></div>';
}

// Bundle payment link for a cart reminder (Maria 2027-01-01: the cart
// email must charge the WHOLE cart in one tap — every item plus the
// tiered bundle shipping — never just link to one product page; and
// the panel label rule applies here too: "bundle" only from 3 items).
const CART_LINK_RATE_IDS = { 0: null, 900: 'shr_1UXkYYEdHeGX3tx8eMzIi7LS', 1500: 'shr_1UtDi5EdHeGX3tx8HrVCqf5z', 2100: 'shr_1UtDi6EdHeGX3tx8BH05wtfb', 2700: 'shr_1UtDi6EdHeGX3tx8xr1adMjU', 3300: 'shr_1UtDi6EdHeGX3tx8iARvJgbQ', 3900: 'shr_1UtDi7EdHeGX3tx8spXHnr2g' };
async function cartBundlePaymentLink(lines, rawItems) {
  const st = stripe();
  const resolved = resolveCartLines(rawItems);
  const quote = await computeShipping(resolved, {});
  const shipCents = quote.amount_cents;
  let rateId = CART_LINK_RATE_IDS[shipCents];
  if (rateId === undefined && shipCents > 0) {
    const rate = await st.shippingRates.create({ display_name: 'USPS Ground Advantage', type: 'fixed_amount', fixed_amount: { amount: shipCents, currency: 'usd' } });
    rateId = rate.id; CART_LINK_RATE_IDS[shipCents] = rateId;
  }
  const line_items = [];
  for (const { it, p } of lines) {
    const price = await st.prices.create({ currency: 'usd', unit_amount: Math.round(storePriceOf(p) * 100), product_data: { name: String(p.title || p.name || "Andy's Shoe Supply item").slice(0, 250) } });
    line_items.push({ price: price.id, quantity: Math.max(1, Number(it.qty) || 1) });
  }
  const params = { line_items, metadata: { kind: 'cart-reminder-bundle' } };
  if (rateId) params.shipping_options = [{ shipping_rate: rateId }];
  const link = await st.paymentLinks.create(params);
  const subtotal = lines.reduce((a, { it, p }) => a + Math.round(storePriceOf(p) * 100) * Math.max(1, Number(it.qty) || 1), 0);
  return { url: link.url, subtotal_cents: subtotal, shipping_cents: shipCents, total_cents: subtotal + shipCents, item_count: quote.items != null ? quote.items : resolved.reduce((a, l) => a + l.qty, 0) };
}

// Builds and sends the reminder for ONE cart row. Returns { sent: true }
// or { sent: false, reason }. With force=true the caller is explicitly
// re-sending to this cart (ops endpoint): the marker is refreshed
// instead of required to be NULL, and restored untouched if the send
// does not actually go out — so even a forced resend can never produce
// a duplicate delivered email.
async function sendCartReminder(row, { force = false } = {}) {
  const email = String(row.email || '').trim();
  if (!email || isCartReminderExcludedEmail(email)) return { sent: false, reason: 'excluded_email' };
  let items = []; try { items = JSON.parse(row.items || '[]'); } catch {}
  if (!items.length) return { sent: false, reason: 'empty_cart' };
  // Stock gate: every line must resolve to a live catalog product with
  // at least the carted quantity still in inventory.
  const lines = [];
  let allInStock = true, scarcest = null;
  for (const it of items) {
    const baseId = String(it.id || '').split('__size_')[0];
    const p = byId.get(baseId);
    const need = Math.max(1, Number(it.qty) || 1);
    const have = p ? invQty(baseId) : 0;
    if (!p || have < need) { allInStock = false; break; }
    const line = { it, p, baseId, have };
    lines.push(line);
    if (!scarcest || have < scarcest.have) scarcest = line;
  }
  if (!allInStock || !lines.length || !scarcest) return { sent: false, reason: 'out_of_stock' };

  const urgent = scarcest.have === 1;
  const hero = urgent ? scarcest : lines[0];
  const heroName = cartReminderShortName(hero.p);
  const heroUrl = `https://andysshoesupply.com/p/${hero.baseId}/`;
  // One-tap bundle checkout for the whole cart (Maria 2027-01-01). If
  // Stripe link creation fails, fall back to the hero product page so
  // the reminder still goes out.
  let bundle = null;
  try { bundle = await cartBundlePaymentLink(lines, items); }
  catch (e) { console.error('[cart-reminder] bundle link failed:', e.message); }
  const ctaUrl = bundle ? bundle.url : heroUrl;
  const subject = urgent
    ? `Still thinking it over? Your ${heroName} is almost gone 👀`
    : "Your cart is waiting at Andy's Shoe Supply";
  const itemText = lines.map(({ it, p, baseId }) =>
    `👟 ${orderItemTitle(it)} — $${storePriceOf(p).toFixed(2)}\n   https://andysshoesupply.com/p/${baseId}/`);
  const urgencyText = urgent
    ? (lines.length > 1
      ? `⏰ Heads up: there's only 1 pair left of the ${heroName} in this size, and we can't hold carts — when it's gone, it's gone.`
      : `⏰ Heads up: there's only 1 pair left in this size, and we can't hold carts — when it's gone, it's gone.`)
    : 'Good news — everything in your cart is still available.';
  const totalsText = bundle
    ? `\n\nSubtotal: $${(bundle.subtotal_cents / 100).toFixed(2)} · ${bundle.item_count >= 3 ? `Bundle shipping (${bundle.item_count} items)` : `Shipping (${bundle.item_count} item${bundle.item_count === 1 ? '' : 's'})`}: ${bundle.shipping_cents === 0 ? 'FREE' : '$' + (bundle.shipping_cents / 100).toFixed(2)} · Total: $${(bundle.total_cents / 100).toFixed(2)}`
    : '';
  const text = `Hi there,\n\nYou left this in your cart at Andy's Shoe Supply:\n\n${itemText.join('\n')}\n\n${urgencyText}${totalsText}\n\n👉 Complete your order here:\n${ctaUrl}\n\nFREE pickup in Hereford, TX, or fast shipping anywhere in the US.\n\n— Maria Montes, Andy's Shoe Supply\n(806) 344-4186 · 223 N Greenwood St, Hereford, TX\nThis is a one-time courtesy reminder. No spam, ever.`;
  const urgencyHtml = urgent
    ? `<div style="padding:20px 34px 0"><div style="background:#e01a22;color:#ffffff;text-align:center;font-size:19px;font-weight:900;padding:14px 16px;border-radius:12px">${escHtml(urgencyText)}</div></div>`
    : `<p style="font-size:16px;line-height:1.6;color:#333333;text-align:center;padding:20px 40px 0;margin:0">${escHtml(urgencyText)}</p>`;
  const totalsHtml = bundle
    ? `<div style="padding:20px 34px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border:2px solid #eeeeee;border-radius:14px"><tr><td style="padding:16px 22px;font-size:16px;color:#333333;line-height:1.7">Subtotal: <strong style="color:#111111">$${(bundle.subtotal_cents / 100).toFixed(2)}</strong> · ${bundle.item_count >= 3 ? `Bundle shipping (${bundle.item_count} items)` : `Shipping (${bundle.item_count} item${bundle.item_count === 1 ? '' : 's'})`}: <strong style="color:#111111">${bundle.shipping_cents === 0 ? 'FREE' : '$' + (bundle.shipping_cents / 100).toFixed(2)}</strong> · Total: <strong style="color:#111111;font-size:19px">$${(bundle.total_cents / 100).toFixed(2)}</strong></td></tr></table></div>`
    : '';
  const mariaHtml = '<div style="padding:22px 34px 4px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td width="86" valign="top"><img src="https://andysshoesupply.com/assets/maria-montes.jpg" width="72" height="72" alt="Maria Montes" style="border-radius:50%;display:block;border:0"></td><td valign="middle" style="font-size:15px;color:#333333;line-height:1.55"><strong style="color:#111111">Maria Montes</strong> · Andy\'s Shoe Supply<br>(806) 344-4186 · 223 N Greenwood St, Hereford, TX</td></tr></table></div>';
  const html = emailShell(
    emailBand('YOUR CART MISSES YOU', 'Still thinking<br>it over?')
    + '<p style="text-align:center;font-size:19px;line-height:1.6;color:#222222;padding:26px 40px 4px;margin:0">Hi there! 👋 You left this in your cart at Andy\'s Shoe Supply — we saved it for you, but we can\'t hold it forever:</p>'
    + lines.map(cartReminderCard).join('')
    + urgencyHtml
    + totalsHtml
    + emailCta(ctaUrl, 'Complete your purchase →')
    + '<p style="text-align:center;color:#444444;font-size:15px;padding:16px 30px 2px;margin:0">100% authentic · <strong>FREE pickup in Hereford, TX</strong> · Fast shipping anywhere in the US</p>'
    + mariaHtml
    + '<p style="text-align:center;font-size:12.5px;color:#999999;padding:2px 30px 4px;margin:0">This is a one-time courtesy reminder. No spam, ever.</p>'
  );

  // Claim this cart's one reminder before sending (atomic: a second
  // sweep hitting the same row sees reminder_sent_at already set). A
  // forced resend refreshes the marker instead of requiring it NULL.
  const claim = force
    ? db.prepare(`UPDATE carts SET reminder_sent_at = datetime('now') WHERE cart_key = ?`).run(row.cart_key)
    : db.prepare(`UPDATE carts SET reminder_sent_at = datetime('now')
        WHERE cart_key = ? AND reminder_sent_at IS NULL`).run(row.cart_key);
  if (!claim.changes) return { sent: false, reason: 'already_claimed' };
  const r = await sendEmail({ to: email, subject, html, text });
  if (r && r.ok) {
    console.log(`[cart-reminder] sent to ${email} (cart ${row.cart_key}, ${urgent ? 'urgent qty=1' : 'still available'}${force ? ', forced resend' : ''})`);
    return { sent: true };
  }
  // Nothing actually went out — release the claim so a later sweep
  // can retry; a forced resend restores the marker it found. Either
  // way the customer still gets at most one delivered email per claim.
  if (force) db.prepare('UPDATE carts SET reminder_sent_at = ? WHERE cart_key = ?').run(row.reminder_sent_at ?? null, row.cart_key);
  else db.prepare('UPDATE carts SET reminder_sent_at = NULL WHERE cart_key = ?').run(row.cart_key);
  return { sent: false, reason: 'send_failed' };
}

async function runAbandonedCartReminders(opts = {}) {
  // Explicit one-off resend (ops endpoint only): re-send the reminder
  // to the cart belonging to ONE customer email, even if that cart's
  // reminder already went out (Maria, 2026-12-01: re-send the pretty
  // version to the customer who got the plain manual one). Only that
  // cart is touched; house addresses stay excluded and the stock gate
  // still applies.
  const forceEmail = String((opts && opts.forceEmail) || '').trim();
  if (forceEmail) {
    if (isCartReminderExcludedEmail(forceEmail))
      return { forced: true, email: forceEmail, sent: 0, skipped: 1, reason: 'excluded_email' };
    let row = db.prepare(`SELECT cart_key, email, items, reminder_sent_at FROM carts
      WHERE lower(email) = lower(?) AND item_count > 0
      ORDER BY updated_at DESC LIMIT 1`).get(forceEmail);
    if (!row) { // fall back to the normalized form (e.g. +tag variants)
      const target = normalizeEmail(forceEmail);
      row = db.prepare(`SELECT cart_key, email, items, reminder_sent_at FROM carts
        WHERE email IS NOT NULL AND email <> '' AND item_count > 0 ORDER BY updated_at DESC`).all()
        .find(r => normalizeEmail(r.email) === target) || null;
    }
    if (!row) return { forced: true, email: forceEmail, sent: 0, skipped: 1, reason: 'cart_not_found' };
    try {
      const r = await sendCartReminder(row, { force: true });
      return { forced: true, email: forceEmail, sent: r.sent ? 1 : 0, skipped: r.sent ? 0 : 1, ...(r.reason ? { reason: r.reason } : {}) };
    } catch (e) {
      console.error('[cart-reminder] forced resend failed for', forceEmail, e.message);
      return { forced: true, email: forceEmail, sent: 0, skipped: 1, reason: 'error' };
    }
  }

  const now = Date.now();
  const idleCutoff = sqliteTs(new Date(now - CART_REMINDER_IDLE_HOURS * 3600 * 1000));
  const ageCutoff = sqliteTs(new Date(now - CART_REMINDER_MAX_AGE_DAYS * 24 * 3600 * 1000));
  const rows = db.prepare(`SELECT cart_key, email, items FROM carts
    WHERE email IS NOT NULL AND email <> '' AND item_count > 0
      AND reminder_sent_at IS NULL
      AND updated_at <= ? AND created_at >= ?
    ORDER BY updated_at ASC LIMIT 50`).all(idleCutoff, ageCutoff);
  let sent = 0, skipped = 0;
  for (const row of rows) {
    try {
      const r = await sendCartReminder(row);
      if (r.sent) sent++; else skipped++;
    } catch (e) {
      console.error('[cart-reminder] failed for cart', row.cart_key, e.message);
      skipped++;
    }
  }
  return { candidates: rows.length, sent, skipped };
}

// In-process sweep: first pass a couple of minutes after boot (so a
// free-plan cold start finishes restoring its DB snapshot first), then
// hourly — same unref'd pattern as the R2 snapshot loop above.
let cartReminderSweepRunning = false;
async function cartReminderSweep() {
  if (cartReminderSweepRunning) return;
  cartReminderSweepRunning = true;
  try {
    const r = await runAbandonedCartReminders();
    if (r.sent) console.log(`[cart-reminder] sweep: sent ${r.sent}, skipped ${r.skipped} of ${r.candidates} candidate cart(s)`);
  } catch (e) { console.error('[cart-reminder] sweep failed:', e.message); }
  finally { cartReminderSweepRunning = false; }
}
setTimeout(() => { cartReminderSweep().catch(() => {}); }, 2 * 60 * 1000).unref();
setInterval(() => { cartReminderSweep().catch(() => {}); }, CART_REMINDER_SWEEP_MS).unref();

// Manual/ops trigger for the same sweep (x-cron-secret, like the other
// /api/cron jobs). Safe to call anytime: the per-cart claim is atomic.
// With a JSON body { "force_email": "customer@example.com" } (or the
// ?force_email= query param) it instead re-sends the reminder to that
// ONE customer's cart only — even if already reminded — and refreshes
// its marker. No force_email = the plain sweep, unchanged.
app.post('/api/cron/cart-reminders', async (req, res) => {
  try {
    const secret = process.env.CRON_SECRET;
    if (!secret) return res.status(503).json({ ok: false, error: 'CRON_SECRET not configured' });
    const a = Buffer.from(req.get('x-cron-secret') || ''), b = Buffer.from(secret);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b))
      return res.status(401).json({ ok: false, error: 'unauthorized' });
    const forceEmail = String((req.body && req.body.force_email) || req.query.force_email || '').trim();
    const r = await runAbandonedCartReminders(forceEmail ? { forceEmail } : {});
    res.json({ ok: true, ...r });
  } catch (e) {
    console.error('cart reminders cron error:', e.message);
    res.status(500).json({ ok: false, error: 'cart reminders failed', detail: e.message });
  }
});

// ---------- Customer feedback (printed thank-you card QR, 2026-10-16) ----------
// The public form at https://andysshoesupply.com/feedback POSTs here — no
// account needed. A star rating (1-5) and/or the "how can we improve?" text;
// at least one of the two is required. Stored only for the admin panel:
// nothing is published automatically.
// Basic abuse brake: max 5 submissions per IP per 10 minutes (in-memory).
const feedbackHits = new Map();
function feedbackRateOk(ip) {
  const now = Date.now(), win = 10 * 60 * 1000, max = 5;
  const arr = (feedbackHits.get(ip) || []).filter(t => now - t < win);
  if (arr.length >= max) { feedbackHits.set(ip, arr); return false; }
  arr.push(now); feedbackHits.set(ip, arr);
  return true;
}
app.post('/api/feedback', (req, res) => {
  try {
    if (!feedbackRateOk(req.ip || 'unknown'))
      return res.status(429).json({ ok: false, error: 'Too many submissions — please try again in a few minutes.' });
    const b = req.body || {};
    const rawRating = (b.rating === undefined || b.rating === null || b.rating === '') ? null : Number(b.rating);
    if (rawRating !== null && (!Number.isInteger(rawRating) || rawRating < 1 || rawRating > 5))
      return res.status(400).json({ ok: false, error: 'Rating must be between 1 and 5 stars.' });
    const improve = typeof b.improve === 'string' ? b.improve.trim().slice(0, 2000) : '';
    const product = typeof b.product === 'string' ? b.product.trim().slice(0, 200) : '';
    const name = typeof b.name === 'string' ? b.name.trim().slice(0, 100) : '';
    if (rawRating === null && !improve)
      return res.status(400).json({ ok: false, error: 'Please tap a star rating or tell us how we can improve.' });
    const info = db.prepare('INSERT INTO feedback (rating, improve, product, name) VALUES (?, ?, ?, ?)')
      .run(rawRating, improve || null, product || null, name || null);
    res.json({ ok: true, id: Number(info.lastInsertRowid) });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: e.message || 'feedback failed' });
  }
});

// Admin: most recent customer feedback first.
app.get('/api/admin/feedback', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT id, rating, improve, product, name, created_at FROM feedback ORDER BY id DESC LIMIT 200').all();
  res.json(rows);
});

// ---------- Size waitlist «¿No está tu talla? Te aviso» (Maria, 2026-11-06) ----------
// Public form on the store (product dialog + /prices): a visitor leaves the
// brand/model and size they want plus a phone OR an email. Requests are only
// STORED — nothing is ever emailed or texted automatically. Maria reviews
// matches herself (admin list below) when new pairs land via the eBay sync.
// Basic abuse brake: max 5 submissions per IP per 10 minutes (in-memory).
const sizeAlertHits = new Map();
function sizeAlertRateOk(ip) {
  const now = Date.now(), win = 10 * 60 * 1000, max = 5;
  const arr = (sizeAlertHits.get(ip) || []).filter(t => now - t < win);
  if (arr.length >= max) { sizeAlertHits.set(ip, arr); return false; }
  arr.push(now); sizeAlertHits.set(ip, arr);
  return true;
}
app.post('/api/size-alerts', (req, res) => {
  try {
    if (!sizeAlertRateOk(req.ip || 'unknown'))
      return res.status(429).json({ ok: false, error: 'Too many submissions — please try again in a few minutes.' });
    const b = req.body || {};
    const clean = (v, n) => typeof v === 'string' ? v.trim().slice(0, n) : '';
    const brand = clean(b.brand, 120);
    const model = clean(b.model, 160);
    const productId = clean(b.product_id, 40);
    const size = clean(b.size, 40);
    const phone = clean(b.phone, 40);
    const email = clean(b.email, 160).toLowerCase();
    const lang = b.lang === 'en' ? 'en' : 'es';
    const source = b.source === 'prices' ? 'prices' : 'product';
    if (!size)
      return res.status(400).json({ ok: false, error: 'Please tell us the size you are looking for.' });
    if (!phone && !email)
      return res.status(400).json({ ok: false, error: 'Please leave a phone number or an email so we can reach you.' });
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      return res.status(400).json({ ok: false, error: 'That email does not look right — please check it.' });
    if (phone && phone.replace(/\D/g, '').length < 7)
      return res.status(400).json({ ok: false, error: 'That phone number does not look right — please check it.' });
    const info = db.prepare('INSERT INTO size_alerts (brand, model, product_id, size, phone, email, lang, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(brand || null, model || null, productId || null, size, phone || null, email || null, lang, source);
    res.json({ ok: true, id: Number(info.lastInsertRowid) });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: e.message || 'size alert failed' });
  }
});

// Admin: size-waitlist requests, most recent first (Maria/Muse cross these
// against new arrivals from the eBay→store sync and reach out manually).
app.get('/api/admin/size-alerts', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT id, brand, model, product_id, size, phone, email, lang, source, created_at FROM size_alerts ORDER BY id DESC LIMIT 500').all();
  res.json(rows);
});

// Admin: delete one size-waitlist request (handled or entered by mistake).
app.delete('/api/admin/size-alerts/:id', requireAdmin, (req, res) => {
  const info = db.prepare('DELETE FROM size_alerts WHERE id = ?').run(Number(req.params.id) || 0);
  res.json({ ok: true, deleted: Number(info.changes) });
});

// ---------- Customer offers «Manda tu oferta» (Maria, 2026-11-28) ----------
// Public form on the product dialog and the /p/ pages: the visitor names
// their price for one product. The offer is STORED, the owners are emailed
// immediately (Maria asked: «cuando alguien mande oferta que me llegue en
// correo») and the customer gets a confirmation email so they know it
// landed. Maria answers offers herself from her inbox / the admin list —
// nothing is auto-accepted. House accounts never trigger the owner email.
// Basic abuse brake: max 5 submissions per IP per 10 minutes (in-memory).
const offerHits = new Map();
function offerRateOk(ip) {
  const now = Date.now(), win = 10 * 60 * 1000, max = 5;
  const arr = (offerHits.get(ip) || []).filter(t => now - t < win);
  if (arr.length >= max) { offerHits.set(ip, arr); return false; }
  arr.push(now); offerHits.set(ip, arr);
  return true;
}

// ---- eBay-style offer thread helpers (Maria, 2026-11-28) ----
// Timing copied from eBay Best Offer: the seller has 24 hours to answer a
// buyer's offer; a seller counteroffer gives the buyer 96 hours to accept,
// decline or counter back. Expiry is lazy: the stored status flips to
// 'expired' the first time anyone looks after the deadline. The buyer runs
// the whole thread from the product page with email + their offer code
// (sent in the confirmation email from the moment they offer).
const OFFER_ALERT_EMAILS = [...new Set([...ORDER_NOTIFY_EMAILS, 'andyshoesupply@gmail.com'])];
const H24 = 24 * 3600 * 1000, H96 = 96 * 3600 * 1000;
const offerActHits = new Map();
function offerActRateOk(ip) {
  const now = Date.now(), win = 10 * 60 * 1000, max = 30;
  const arr = (offerActHits.get(ip) || []).filter(t => now - t < win);
  if (arr.length >= max) { offerActHits.set(ip, arr); return false; }
  arr.push(now); offerActHits.set(ip, arr); return true;
}
function offerExpiresAt(ms) { return new Date(Date.now() + ms).toISOString(); }
function offerStatus(o) {
  if (!o) return null;
  if ((o.status === 'new' || o.status === 'countered') && o.expires_at && Date.now() > Date.parse(o.expires_at)) {
    try { db.prepare("UPDATE offers SET status = 'expired' WHERE id = ?").run(o.id); } catch {}
    o.status = 'expired';
  }
  return o.status;
}
function offerByCreds(email, code) {
  if (!email || !code) return null;
  return db.prepare('SELECT * FROM offers WHERE lower(email) = ? AND upper(pay_code) = ? ORDER BY id DESC').get(email, code) || null;
}
function offerPublicView(o) {
  return { ok: true, id: o.id, product_id: o.product_id, title: o.product_title, size: o.size,
    listed_price: o.listed_price, amount: o.amount, final_amount: o.final_amount,
    status: offerStatus(o), round: o.round || 1, expires_at: o.expires_at, lang: o.lang };
}
async function offerAlertOwners(subject, textBody) {
  const html = emailShell(emailBody('<p style="margin:0">' + escHtml(textBody).replace(/\n/g, '<br>') + '</p>'));
  await Promise.all(OFFER_ALERT_EMAILS.map(to => sendEmail({ to, subject, html, text: textBody })))
    .catch(e => console.error('offer owner alert failed:', e.message));
}
function offerAuth(req) {
  const id = Number(req.params.id) || 0;
  const o = db.prepare('SELECT * FROM offers WHERE id = ?').get(id);
  const b = req.body || {};
  const email = String(b.email || '').trim().toLowerCase().slice(0, 160);
  const code = String(b.code || '').trim().toUpperCase().slice(0, 12);
  if (!o || !o.pay_code || String(o.email || '').toLowerCase() !== email || String(o.pay_code).toUpperCase() !== code) return null;
  return o;
}

app.post('/api/offers', async (req, res) => {
  try {
    if (!offerRateOk(req.ip || 'unknown'))
      return res.status(429).json({ ok: false, error: 'Too many submissions — please try again in a few minutes.' });
    const b = req.body || {};
    const clean = (v, n) => typeof v === 'string' ? v.trim().slice(0, n) : '';
    const productId = clean(b.product_id, 40);
    const p = byId.get(productId);
    if (!p) return res.status(400).json({ ok: false, error: 'Unknown product.' });
    const listed = Number(p.price_direct || p.price || 0);
    const amount = Math.round(Number(b.amount) * 100) / 100;
    if (!Number.isFinite(amount) || amount <= 0)
      return res.status(400).json({ ok: false, error: 'Please enter your offer amount.' });
    if (listed > 0 && amount > listed * 2)
      return res.status(400).json({ ok: false, error: 'That offer is higher than the listed price — you can buy it right now at the listed price.' });
    let name = clean(b.name, 120);
    const email = clean(b.email, 160).toLowerCase();
    const phone = clean(b.phone, 40);
    const size = clean(b.size, 60);
    const message = clean(b.message, 1000);
    const lang = b.lang === 'es' ? 'es' : 'en';
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      return res.status(400).json({ ok: false, error: 'Please enter a valid email so we can answer your offer.' });
    if (!name) name = email.split('@')[0];
    const priorCount = db.prepare('SELECT COUNT(*) AS c FROM offers WHERE lower(email) = ? AND product_id = ?').get(email.toLowerCase(), productId).c;
    if (priorCount >= 3)
      return res.status(400).json({ ok: false, error: lang === 'es' ? 'Ya hiciste 3 ofertas por este artículo, que es el límite.' : 'You have already made 3 offers on this item, which is the limit.' });
    const title = String(p.title || p.name || productId);
    const newCode = offerPayCode();
    const info = db.prepare('INSERT INTO offers (product_id, product_title, size, listed_price, amount, name, email, phone, message, lang, pay_code, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(productId, title, size || null, listed || null, amount, name, email, phone || null, message || null, lang, newCode, offerExpiresAt(H24));
    const offerId = Number(info.lastInsertRowid);
    const pct = listed > 0 ? Math.round((1 - amount / listed) * 100) : null;
    const productUrl = `https://andysshoesupply.com/p/${encodeURIComponent(productId)}/`;
    const house = isHouseEmail(email);
    {
      const text = `¡Nueva oferta en tu página!\n\nProducto: ${title}${size ? `\nTalla: ${size}` : ''}\nPrecio en tu página: $${listed.toFixed(2)}\nOFERTA DEL CLIENTE: $${amount.toFixed(2)}${pct != null ? ` (${pct}% menos)` : ''}\n\nCliente: ${name}\nCorreo: ${email}${phone ? `\nTeléfono: ${phone}` : ''}${message ? `\nMensaje: ${message}` : ''}\n\nRespóndele directo a su correo (${email}).\nVer el producto: ${productUrl}\nTodas las ofertas: https://andysshoesupply.com/ofertas\n— Andy's Shoe Supply`;
      const html = emailShell(emailBody(
        '<p style="margin-top:0"><strong>¡Nueva oferta en tu página!</strong></p>'
        + `<p><strong>Producto:</strong> ${escHtml(title)}${size ? `<br><strong>Talla:</strong> ${escHtml(size)}` : ''}</p>`
        + `<p>Precio en tu página: $${listed.toFixed(2)}<br><strong style="font-size:20px">Oferta del cliente: $${amount.toFixed(2)}</strong>${pct != null ? ` (${pct}% menos)` : ''}</p>`
        + `<p><strong>Cliente:</strong> ${escHtml(name)}<br><strong>Correo:</strong> <a href="mailto:${escHtml(email)}">${escHtml(email)}</a>${phone ? `<br><strong>Teléfono:</strong> ${escHtml(phone)}` : ''}${message ? `<br><strong>Mensaje:</strong> ${escHtml(message)}` : ''}</p>`
        + `<p>Respóndele directo a su correo.</p>`
        + `<p><a href="${productUrl}">Ver el producto</a> · <a href="https://andysshoesupply.com/ofertas">Ver todas las ofertas</a></p>`
      ));
      Promise.all(OFFER_ALERT_EMAILS.map(to =>
        sendEmail({ to, subject: `💰 Nueva oferta: $${amount.toFixed(2)} por ${title.slice(0, 60)}`, html, text })))
        .catch(e => console.error('offer owner email failed:', e.message));
      // Confirmation to the customer (their language), so they know it landed.
      if (!house) {
      const cText = lang === 'es'
        ? `¡Hola ${name}! Recibimos tu oferta de $${amount.toFixed(2)} por ${title}${size ? ` (talla ${size})` : ''}. Te respondemos en menos de 24 horas a este correo.\n\nTu código de oferta: ${newCode}\nCon tu correo y este código puedes ver el estado de tu oferta, aceptar una contraoferta y pagar directo en la página del producto (${productUrl}), en «Ya mandé una oferta». ¡Gracias por tu oferta!\n— Andy's Shoe Supply · Hereford, TX · https://andysshoesupply.com`
        : `Hi ${name}! We received your offer of $${amount.toFixed(2)} for ${title}${size ? ` (size ${size})` : ''}. We reply within 24 hours to this email.\n\nYour offer code: ${newCode}\nWith your email and this code you can check your offer's status, accept a counteroffer and pay right on the product page (${productUrl}), under "I already sent an offer". Thanks for your offer!\n— Andy's Shoe Supply · Hereford, TX · https://andysshoesupply.com`;
      const cHtml = emailShell(emailBody(lang === 'es'
        ? `<p style="margin-top:0">¡Hola ${escHtml(name)}! Recibimos tu oferta de <strong>$${amount.toFixed(2)}</strong> por <strong>${escHtml(title)}</strong>${size ? ` (talla ${escHtml(size)})` : ''}.</p><p>La revisamos y te respondemos a este correo muy pronto. ¡Gracias por tu oferta!</p>`
        : `<p style="margin-top:0">Hi ${escHtml(name)}! We received your offer of <strong>$${amount.toFixed(2)}</strong> for <strong>${escHtml(title)}</strong>${size ? ` (size ${escHtml(size)})` : ''}.</p><p>We'll review it and reply to this email very soon. Thanks for your offer!</p>`));
      sendEmail({ to: email, subject: lang === 'es' ? 'Recibimos tu oferta — Andy\'s Shoe Supply' : 'We received your offer — Andy\'s Shoe Supply', html: cHtml, text: cText })
        .catch(e => console.error('offer customer email failed:', e.message));
      }
    }
    res.json({ ok: true, id: offerId });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: e.message || 'offer failed' });
  }
});

// Admin: customer offers, most recent first.
app.get('/api/admin/offers', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT id, product_id, product_title, size, listed_price, amount, final_amount, pay_code, round, expires_at, name, email, phone, message, lang, status, created_at FROM offers ORDER BY id DESC LIMIT 500').all();
  rows.forEach(r => { r.status = offerStatus(r); });
  res.json(rows);
});

// Admin: delete one offer (handled or entered by mistake).
app.delete('/api/admin/offers/:id', requireAdmin, (req, res) => {
  const info = db.prepare('DELETE FROM offers WHERE id = ?').run(Number(req.params.id) || 0);
  res.json({ ok: true, deleted: Number(info.changes) });
});

// ---------- Offer accept -> customer pays (Maria, 2026-11-28) ----------
// Maria asked the missing half of the offers system: «cuando me mande la
// oferta cómo la acepto y cuando la acepto cómo la paga el cliente». She
// taps Aceptar in /admin; the customer gets an email with a personal pay
// link; the link creates a normal Stripe Checkout session at the AGREED
// amount (+ flat $9.00 shipping) whose metadata carries offer_id, so the
// existing webhook records the order, decrements inventory, buys the
// label and flips the offer to 'paid'. Nothing is auto-accepted.
app.post('/api/admin/offers/:id/accept', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id) || 0;
    const o = db.prepare('SELECT * FROM offers WHERE id = ?').get(id);
    if (!o) return res.status(404).json({ ok: false, error: 'Offer not found.' });
    if (o.status === 'paid') return res.status(400).json({ ok: false, error: 'Offer already paid.' });
    const token = o.pay_token || crypto.randomBytes(24).toString('hex');
    const code = o.pay_code || offerPayCode();
    const productUrl = `https://andysshoesupply.com/p/${encodeURIComponent(o.product_id)}/`;
    db.prepare("UPDATE offers SET status = 'accepted', pay_token = ?, pay_code = ?, final_amount = ? WHERE id = ?").run(token, code, Number(o.amount), id);
    const payUrl = `https://andys-store-backend.onrender.com/api/offers/${id}/pay?token=${token}`;
    const amt = Number(o.amount).toFixed(2);
    const title = o.product_title || o.product_id;
    const sizeBit = o.size ? (o.lang === 'es' ? ` (talla ${o.size})` : ` (size ${o.size})`) : '';
    const text = o.lang === 'es'
      ? `¡Hola ${o.name}! ¡ACEPTAMOS tu oferta de $${amt} por ${title}${sizeBit}!\n\nPaga tu par aquí:\n${payUrl}\n\nTotal al pagar: $${amt} + $9.00 de envío. ¿Prefieres recoger gratis en Hereford, TX? Respóndenos a este correo ANTES de pagar y te lo ajustamos.\nOjo: el par sigue a la venta hasta que se complete el pago; si alguien más lo compra primero, te avisamos.\n\nTu código de oferta: ${code}\n¿Prefieres pagar directo en la página? Entra a ${productUrl}, abre «Haz una oferta» y usa tu correo y este código en «Ya mandé una oferta».\n\n¡Gracias!\n— Andy's Shoe Supply · Hereford, TX · https://andysshoesupply.com`
      : `Hi ${o.name}! We ACCEPTED your offer of $${amt} for ${title}${sizeBit}!\n\nPay for your pair here:\n${payUrl}\n\nTotal at checkout: $${amt} + $9.00 shipping. Prefer free pickup in Hereford, TX? Reply to this email BEFORE paying and we'll set it up.\nNote: the pair stays listed until payment is completed; if someone else buys it first, we'll let you know.\n\nYour offer code: ${code}\nPrefer to pay right on the page? Go to ${productUrl}, open "Make an offer" and use your email and this code under "I already sent an offer".\n\nThank you!\n— Andy's Shoe Supply · Hereford, TX · https://andysshoesupply.com`;
    const html = emailShell(o.lang === 'es'
      ? emailBody(`<p style="margin-top:0">¡Hola ${escHtml(o.name)}! <strong>¡ACEPTAMOS tu oferta de $${amt}</strong> por <strong>${escHtml(title)}</strong>${escHtml(sizeBit)}.</p>`)
        + emailCta(payUrl, `👉 Pagar mi par — $${amt}`)
        + emailBody(`<p style="margin-top:0">Total al pagar: $${amt} + $9.00 de envío. ¿Prefieres recoger gratis en Hereford, TX? Respóndenos a este correo <strong>antes</strong> de pagar y te lo ajustamos.</p><p>Tu código de oferta: <strong>${code}</strong> — ¿prefieres pagar directo en la página? Entra a <a href="${productUrl}">la página del producto</a>, abre «Haz una oferta» y usa tu correo y este código en «Ya mandé una oferta».</p><p>El par sigue a la venta hasta que se complete el pago.</p>`)
      : emailBody(`<p style="margin-top:0">Hi ${escHtml(o.name)}! <strong>We ACCEPTED your offer of $${amt}</strong> for <strong>${escHtml(title)}</strong>${escHtml(sizeBit)}.</p>`)
        + emailCta(payUrl, `👉 Pay for my pair — $${amt}`)
        + emailBody(`<p style="margin-top:0">Total at checkout: $${amt} + $9.00 shipping. Prefer free pickup in Hereford, TX? Reply to this email <strong>before</strong> paying and we'll set it up.</p><p>Your offer code: <strong>${code}</strong> — prefer to pay right on the page? Go to <a href="${productUrl}">the product page</a>, open "Make an offer" and use your email and this code under "I already sent an offer".</p><p>The pair stays listed until payment is completed.</p>`));
    await sendEmail({ to: o.email, subject: o.lang === 'es' ? `✅ ¡Aceptamos tu oferta de $${amt}! Paga aquí tu par` : `✅ We accepted your $${amt} offer! Pay for your pair here`, html, text });
    res.json({ ok: true, payUrl });
  } catch (e) {
    console.error('offer accept failed:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Admin: reject an offer — the customer gets a polite no (their language).
app.post('/api/admin/offers/:id/reject', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id) || 0;
    const o = db.prepare('SELECT * FROM offers WHERE id = ?').get(id);
    if (!o) return res.status(404).json({ ok: false, error: 'Offer not found.' });
    db.prepare("UPDATE offers SET status = 'rejected' WHERE id = ?").run(id);
    const amt = Number(o.amount).toFixed(2);
    const listed = o.listed_price != null ? Number(o.listed_price).toFixed(2) : null;
    const title = o.product_title || o.product_id;
    const productUrl = `https://andysshoesupply.com/p/${encodeURIComponent(o.product_id)}/`;
    const text = o.lang === 'es'
      ? `Hola ${o.name}, gracias por tu oferta de $${amt} por ${title}. Esta vez no la podemos aceptar${listed ? `; el precio en la página es $${listed}` : ''}. Si quieres, mándanos otra oferta o compra el par directo aquí: ${productUrl}\n\n¡Gracias por pensar en nosotros!\n— Andy's Shoe Supply · Hereford, TX`
      : `Hi ${o.name}, thanks for your offer of $${amt} for ${title}. We can't accept that one this time${listed ? `; the listed price on our site is $${listed}` : ''}. You're welcome to send another offer, or grab the pair right away here: ${productUrl}\n\nThanks for thinking of us!\n— Andy's Shoe Supply · Hereford, TX`;
    const html = emailShell(emailBody(o.lang === 'es'
      ? `<p style="margin-top:0">Hola ${escHtml(o.name)}, gracias por tu oferta de <strong>$${amt}</strong> por <strong>${escHtml(title)}</strong>. Esta vez no la podemos aceptar${listed ? `; el precio en la página es <strong>$${listed}</strong>` : ''}.</p><p>Si quieres, mándanos otra oferta o <a href="${productUrl}">compra el par directo aquí</a>.</p><p>¡Gracias por pensar en nosotros!</p>`
      : `<p style="margin-top:0">Hi ${escHtml(o.name)}, thanks for your offer of <strong>$${amt}</strong> for <strong>${escHtml(title)}</strong>. We can't accept that one this time${listed ? `; the listed price on our site is <strong>$${listed}</strong>` : ''}.</p><p>You're welcome to send another offer, or <a href="${productUrl}">grab the pair right away here</a>.</p><p>Thanks for thinking of us!</p>`));
    sendEmail({ to: o.email, subject: o.lang === 'es' ? 'Sobre tu oferta — Andy\'s Shoe Supply' : 'About your offer — Andy\'s Shoe Supply', html, text })
      .catch(e => console.error('offer reject email failed:', e.message));
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Short, unambiguous pay code (no 0/O/1/I/L). The customer can type it on
// the product page together with their email to pay an accepted/countered
// offer right there — no need to hunt for the email link (Maria, 2026-11-28).
function offerPayCode() {
  const abc = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  for (let t = 0; t < 12; t++) {
    let c = '';
    for (let i = 0; i < 6; i++) c += abc[crypto.randomInt(abc.length)];
    if (!db.prepare('SELECT 1 FROM offers WHERE pay_code = ?').get(c)) return c;
  }
  return crypto.randomBytes(6).toString('hex').toUpperCase();
}

// Admin: counter-offer — Maria names HER price; the customer gets an email
// with the pay link + code at the COUNTER amount (final_amount). If they
// pay, the webhook closes it as a normal order. They can also ignore it or
// send a fresh offer from the product page.
app.post('/api/admin/offers/:id/counter', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id) || 0;
    const o = db.prepare('SELECT * FROM offers WHERE id = ?').get(id);
    if (!o) return res.status(404).json({ ok: false, error: 'Offer not found.' });
    if (o.status === 'paid') return res.status(400).json({ ok: false, error: 'Offer already paid.' });
    const amount = Math.round(Number((req.body || {}).amount) * 100) / 100;
    if (!Number.isFinite(amount) || amount <= 0)
      return res.status(400).json({ ok: false, error: 'Escribe el monto de tu contraoferta.' });
    const listed = Number(o.listed_price || 0);
    if (listed > 0 && amount > listed)
      return res.status(400).json({ ok: false, error: 'La contraoferta no puede ser mayor que el precio de la página.' });
    const token = o.pay_token || crypto.randomBytes(24).toString('hex');
    const code = o.pay_code || offerPayCode();
    db.prepare("UPDATE offers SET status = 'countered', pay_token = ?, pay_code = ?, final_amount = ?, expires_at = ? WHERE id = ?").run(token, code, amount, offerExpiresAt(H96), id);
    const payUrl = `https://andys-store-backend.onrender.com/api/offers/${id}/pay?token=${token}`;
    const productUrl = `https://andysshoesupply.com/p/${encodeURIComponent(o.product_id)}/`;
    const amt = Number(o.amount).toFixed(2);
    const ctr = amount.toFixed(2);
    const title = o.product_title || o.product_id;
    const sizeBit = o.size ? (o.lang === 'es' ? ` (talla ${o.size})` : ` (size ${o.size})`) : '';
    const text = o.lang === 'es'
      ? `¡Hola ${o.name}! Gracias por tu oferta de $${amt} por ${title}${sizeBit}. No llegamos a ese precio, pero te hacemos una CONTRAOFERTA: $${ctr}.\n\nSi te sirve, paga tu par aquí:\n${payUrl}\n\nTotal al pagar: $${ctr} + $9.00 de envío. ¿Prefieres recoger gratis en Hereford, TX? Respóndenos a este correo ANTES de pagar y te lo ajustamos.\nTu código de oferta: ${code} — también puedes pagar directo en la página del producto (${productUrl}) con tu correo y este código, en «Ya mandé una oferta».\nEsta contraoferta vence en 96 horas (4 días). ¿No te sirve? Puedes aceptarla, rechazarla o contraofertar de nuevo desde la página del producto, en «Ya mandé una oferta», con tu correo y tu código.\n\n¡Gracias!\n— Andy's Shoe Supply · Hereford, TX · https://andysshoesupply.com`
      : `Hi ${o.name}! Thanks for your offer of $${amt} for ${title}${sizeBit}. We can't quite do that price, but here's our COUNTEROFFER: $${ctr}.\n\nIf that works for you, pay for your pair here:\n${payUrl}\n\nTotal at checkout: $${ctr} + $9.00 shipping. Prefer free pickup in Hereford, TX? Reply to this email BEFORE paying and we'll set it up.\nYour offer code: ${code} — you can also pay right on the product page (${productUrl}) with your email and this code, under "I already sent an offer".\nThis counteroffer expires in 96 hours (4 days). Doesn't work? You can accept it, decline it, or counter back from the product page, under "I already sent an offer", with your email and your code.\n\nThank you!\n— Andy's Shoe Supply · Hereford, TX · https://andysshoesupply.com`;
    const html = emailShell(o.lang === 'es'
      ? emailBody(`<p style="margin-top:0">¡Hola ${escHtml(o.name)}! Gracias por tu oferta de <strong>$${amt}</strong> por <strong>${escHtml(title)}</strong>${escHtml(sizeBit)}. No llegamos a ese precio, pero te hacemos una <strong>contraoferta: $${ctr}</strong>.</p>`)
        + emailCta(payUrl, `👉 Pagar mi par — $${ctr}`)
        + emailBody(`<p style="margin-top:0">Total al pagar: $${ctr} + $9.00 de envío. ¿Prefieres recoger gratis en Hereford, TX? Respóndenos a este correo <strong>antes</strong> de pagar.</p><p>Tu código de oferta: <strong>${code}</strong> — también puedes pagar directo en <a href="${productUrl}">la página del producto</a>, en «Ya mandé una oferta». ¿No te sirve? Mándanos otra oferta desde ahí.</p>`)
      : emailBody(`<p style="margin-top:0">Hi ${escHtml(o.name)}! Thanks for your offer of <strong>$${amt}</strong> for <strong>${escHtml(title)}</strong>${escHtml(sizeBit)}. We can't quite do that price, but here's our <strong>counteroffer: $${ctr}</strong>.</p>`)
        + emailCta(payUrl, `👉 Pay for my pair — $${ctr}`)
        + emailBody(`<p style="margin-top:0">Total at checkout: $${ctr} + $9.00 shipping. Prefer free pickup in Hereford, TX? Reply to this email <strong>before</strong> paying.</p><p>Your offer code: <strong>${code}</strong> — you can also pay right on <a href="${productUrl}">the product page</a>, under "I already sent an offer". Doesn't work? Send us another offer from there.</p>`));
    await sendEmail({ to: o.email, subject: o.lang === 'es' ? `↩️ Nuestra contraoferta: $${ctr} por tu par` : `↩️ Our counteroffer: $${ctr} for your pair`, html, text });
    res.json({ ok: true, payUrl, code });
  } catch (e) {
    console.error('offer counter failed:', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Public: pay an accepted/countered offer FROM the store page — the
// customer types the email + code from our answer email into the offer
// dialog ("Ya mandé una oferta") and lands on the same Stripe checkout as
// the email link. Returns JSON {url} for the page to redirect to.
app.post('/api/offers/redeem', async (req, res) => {
  try {
    if (!offerRateOk(req.ip || 'unknown'))
      return res.status(429).json({ ok: false, error: 'rate' });
    const b = req.body || {};
    const email = String(b.email || '').trim().toLowerCase().slice(0, 160);
    const code = String(b.code || '').trim().toUpperCase().slice(0, 12);
    if (!email || !code) return res.status(400).json({ ok: false, error: 'missing' });
    const o = db.prepare('SELECT * FROM offers WHERE lower(email) = ? AND upper(pay_code) = ? ORDER BY id DESC').get(email, code);
    if (!o) return res.status(404).json({ ok: false, error: 'not_found' });
    if (o.status === 'paid') return res.status(400).json({ ok: false, error: 'paid' });
    if (offerStatus(o) === 'expired') return res.status(400).json({ ok: false, error: 'expired' });
    if (o.status !== 'accepted' && o.status !== 'countered')
      return res.status(400).json({ ok: false, error: 'not_ready' });
    const p = byId.get(String(o.product_id));
    if (!p) return res.status(400).json({ ok: false, error: 'gone' });
    if (Array.isArray(p.variants) && p.variants.length && o.size) {
      const v = p.variants.find(vv => String(vv.size) === String(o.size));
      if (v && Number(v.qty || 0) < 1) return res.status(400).json({ ok: false, error: 'sold_out' });
    }
    if (invQty(o.product_id) < 1) return res.status(400).json({ ok: false, error: 'sold_out' });
    const amountCents = Math.round(Number(o.final_amount ?? o.amount) * 100);
    if (!(amountCents > 0)) return res.status(400).json({ ok: false, error: 'bad_amount' });
    const session = await stripe().checkout.sessions.create({
      mode: 'payment',
      line_items: [{
        price_data: {
          currency: 'usd',
          unit_amount: amountCents,
          product_data: { name: (String(p.title || o.product_id).slice(0, 120) + (o.size ? ` — Size ${o.size}` : '')) },
        },
        quantity: 1,
      }],
      success_url: 'https://andysshoesupply.com/?paid=1&cs={CHECKOUT_SESSION_ID}',
      cancel_url: `https://andysshoesupply.com/p/${encodeURIComponent(o.product_id)}/`,
      customer_email: o.email || undefined,
      automatic_tax: { enabled: true },
      shipping_address_collection: { allowed_countries: ['US'] },
      shipping_options: [{
        shipping_rate_data: {
          type: 'fixed_amount',
          fixed_amount: { amount: SHIPPING_FLAT_CENTS, currency: 'usd' },
          display_name: 'USPS Ground Advantage — flat rate',
        },
      }],
      metadata: {
        source: 'offer',
        offer_id: String(o.id),
        items: JSON.stringify([{ id: String(o.product_id), ...(o.size ? { size: o.size } : {}) }]),
        fulfillment: 'shipping',
        buyer_email: String(o.email || '').slice(0, 120),
        buyer_name: String(o.name || '').slice(0, 80),
      },
    }, { idempotencyKey: crypto.randomUUID() });
    res.json({ ok: true, url: session.url });
  } catch (e) {
    console.error('offer redeem failed:', e.message);
    res.status(500).json({ ok: false, error: 'server' });
  }
});

// ---------- Buyer side of the thread (eBay-style, Maria 2026-11-28) ----------
// The buyer follows and answers the negotiation from the product page with
// email + offer code — no account, no email-link hunting. Paying happens
// with an embedded Stripe checkout mounted on the store page itself.

// Public: view my offer thread.
app.post('/api/offers/status', async (req, res) => {
  try {
    if (!offerActRateOk(req.ip || 'unknown')) return res.status(429).json({ ok: false, error: 'rate' });
    const b = req.body || {};
    const email = String(b.email || '').trim().toLowerCase().slice(0, 160);
    const code = String(b.code || '').trim().toUpperCase().slice(0, 12);
    const o = offerByCreds(email, code);
    if (!o) return res.status(404).json({ ok: false, error: 'not_found' });
    res.json(offerPublicView(o));
  } catch (e) { res.status(500).json({ ok: false, error: 'server' }); }
});

// Buyer accepts the seller's counteroffer (final_amount stands; then pays).
app.post('/api/offers/:id/buyer-accept', async (req, res) => {
  try {
    if (!offerActRateOk(req.ip || 'unknown')) return res.status(429).json({ ok: false, error: 'rate' });
    const o = offerAuth(req);
    if (!o) return res.status(404).json({ ok: false, error: 'not_found' });
    if (offerStatus(o) === 'expired') return res.status(400).json({ ok: false, error: 'expired' });
    if (o.status !== 'countered') return res.status(400).json({ ok: false, error: 'not_ready' });
    db.prepare("UPDATE offers SET status = 'accepted', expires_at = NULL WHERE id = ?").run(o.id);
    o.status = 'accepted';
    await offerAlertOwners(`✅ El cliente ACEPTÓ tu contraoferta de $${Number(o.final_amount).toFixed(2)}`,
      `El cliente ${o.name} (${o.email}) aceptó tu contraoferta de $${Number(o.final_amount).toFixed(2)} por ${o.product_title || o.product_id}${o.size ? ` (talla ${o.size})` : ''}.\nQueda pendiente que complete el pago en la página.`);
    res.json(offerPublicView(o));
  } catch (e) { console.error('buyer-accept failed:', e.message); res.status(500).json({ ok: false, error: 'server' }); }
});

// Buyer declines the counteroffer, or retracts a still-pending offer.
app.post('/api/offers/:id/buyer-decline', async (req, res) => {
  try {
    if (!offerActRateOk(req.ip || 'unknown')) return res.status(429).json({ ok: false, error: 'rate' });
    const o = offerAuth(req);
    if (!o) return res.status(404).json({ ok: false, error: 'not_found' });
    if (o.status !== 'countered' && o.status !== 'new') return res.status(400).json({ ok: false, error: 'not_ready' });
    db.prepare("UPDATE offers SET status = 'declined', expires_at = NULL WHERE id = ?").run(o.id);
    o.status = 'declined';
    await offerAlertOwners(`El cliente cerró su oferta por ${o.product_title || o.product_id}`,
      `El cliente ${o.name} (${o.email}) ${o.final_amount ? 'rechazó tu contraoferta' : 'retiró su oferta'} por ${o.product_title || o.product_id}${o.size ? ` (talla ${o.size})` : ''}. Su oferta era de $${Number(o.amount).toFixed(2)}.`);
    res.json(offerPublicView(o));
  } catch (e) { console.error('buyer-decline failed:', e.message); res.status(500).json({ ok: false, error: 'server' }); }
});

// Buyer counters back: a new round starts, the seller has 24h again.
app.post('/api/offers/:id/buyer-counter', async (req, res) => {
  try {
    if (!offerActRateOk(req.ip || 'unknown')) return res.status(429).json({ ok: false, error: 'rate' });
    const o = offerAuth(req);
    if (!o) return res.status(404).json({ ok: false, error: 'not_found' });
    if (offerStatus(o) === 'expired') return res.status(400).json({ ok: false, error: 'expired' });
    if (o.status !== 'countered') return res.status(400).json({ ok: false, error: 'not_ready' });
    if ((o.round || 1) >= 5) return res.status(400).json({ ok: false, error: 'limit' });
    const amount = Math.round(Number((req.body || {}).amount) * 100) / 100;
    if (!Number.isFinite(amount) || amount <= 0)
      return res.status(400).json({ ok: false, error: o.lang === 'es' ? 'Escribe el monto de tu nueva oferta.' : 'Enter your new offer amount.' });
    if (o.final_amount != null && amount >= Number(o.final_amount))
      return res.status(400).json({ ok: false, error: o.lang === 'es' ? 'Tu nueva oferta debe ser menor que nuestra contraoferta.' : 'Your new offer must be lower than our counteroffer.' });
    const prevCounter = o.final_amount;
    const newRound = (o.round || 1) + 1;
    db.prepare("UPDATE offers SET amount = ?, final_amount = NULL, status = 'new', round = ?, expires_at = ? WHERE id = ?")
      .run(amount, newRound, offerExpiresAt(H24), o.id);
    o.amount = amount; o.final_amount = null; o.status = 'new'; o.round = newRound; o.expires_at = offerExpiresAt(H24);
    await offerAlertOwners(`↩️ Nueva contraoferta del cliente: $${amount.toFixed(2)} por ${o.product_title || o.product_id}`,
      `El cliente ${o.name} (${o.email}) respondió a tu contraoferta de $${Number(prevCounter).toFixed(2)} con una nueva oferta: $${amount.toFixed(2)} por ${o.product_title || o.product_id}${o.size ? ` (talla ${o.size})` : ''} (ronda ${newRound}).\nPrecio en tu página: $${Number(o.listed_price || 0).toFixed(2)}. Tienes 24 horas para responder aquí: https://andysshoesupply.com/ofertas`);
    res.json(offerPublicView(o));
  } catch (e) { console.error('buyer-counter failed:', e.message); res.status(500).json({ ok: false, error: 'server' }); }
});

// Embedded Stripe checkout for an accepted/countered offer — the customer
// pays WITHOUT leaving the store page (Maria, 2026-11-28). Paying a
// counteroffer counts as accepting it, exactly like eBay. The existing
// webhook (metadata source 'offer') closes the order on completion.
app.post('/api/offers/:id/embedded-session', async (req, res) => {
  try {
    if (!offerActRateOk(req.ip || 'unknown')) return res.status(429).json({ ok: false, error: 'rate' });
    const o = offerAuth(req);
    if (!o) return res.status(404).json({ ok: false, error: 'not_found' });
    if (o.status === 'paid') return res.status(400).json({ ok: false, error: 'paid' });
    if (offerStatus(o) === 'expired') return res.status(400).json({ ok: false, error: 'expired' });
    if (o.status !== 'accepted' && o.status !== 'countered')
      return res.status(400).json({ ok: false, error: 'not_ready' });
    const p = byId.get(String(o.product_id));
    if (!p) return res.status(400).json({ ok: false, error: 'gone' });
    if (Array.isArray(p.variants) && p.variants.length && o.size) {
      const v = p.variants.find(vv => String(vv.size) === String(o.size));
      if (v && Number(v.qty || 0) < 1) return res.status(400).json({ ok: false, error: 'sold_out' });
    }
    if (invQty(o.product_id) < 1) return res.status(400).json({ ok: false, error: 'sold_out' });
    const amountCents = Math.round(Number(o.final_amount ?? o.amount) * 100);
    if (!(amountCents > 0)) return res.status(400).json({ ok: false, error: 'bad_amount' });
    const session = await stripe().checkout.sessions.create({
      mode: 'payment',
      ui_mode: 'embedded',
      redirect_on_completion: 'never',
      line_items: [{
        price_data: {
          currency: 'usd',
          unit_amount: amountCents,
          product_data: { name: (String(p.title || o.product_id).slice(0, 120) + (o.size ? ` — Size ${o.size}` : '')) },
        },
        quantity: 1,
      }],
      customer_email: o.email || undefined,
      automatic_tax: { enabled: true },
      shipping_address_collection: { allowed_countries: ['US'] },
      shipping_options: [{
        shipping_rate_data: {
          type: 'fixed_amount',
          fixed_amount: { amount: SHIPPING_FLAT_CENTS, currency: 'usd' },
          display_name: 'USPS Ground Advantage — flat rate',
        },
      }],
      metadata: {
        source: 'offer',
        offer_id: String(o.id),
        items: JSON.stringify([{ id: String(o.product_id), ...(o.size ? { size: o.size } : {}) }]),
        fulfillment: 'shipping',
        buyer_email: String(o.email || '').slice(0, 120),
        buyer_name: String(o.name || '').slice(0, 80),
      },
    }, { idempotencyKey: crypto.randomUUID() });
    res.json({ ok: true, clientSecret: session.client_secret });
  } catch (e) { console.error('embedded-session failed:', e.message); res.status(500).json({ ok: false, error: 'server' }); }
});

// Public: the customer's personal pay link from the acceptance email.
// Validates the token + accepted status + live stock, then opens a Stripe
// Checkout session at the agreed amount and redirects to it.
app.get('/api/offers/:id/pay', async (req, res) => {
  const id = Number(req.params.id) || 0;
  const o = db.prepare('SELECT * FROM offers WHERE id = ?').get(id);
  const es = o && o.lang === 'es';
  const fail = (msg) => res.status(400).send(`<!doctype html><html><head><meta charset="utf-8"><title>Andy's Shoe Supply</title></head><body style="font-family:system-ui;background:#111;color:#f5f5f5;text-align:center;padding:48px 20px"><h2>Andy's Shoe Supply</h2><p>${msg}</p><p><a style="color:#ffd34d" href="https://andysshoesupply.com/">${es ? 'Ir a la tienda' : 'Go to the store'}</a></p></body></html>`);
  try {
    if (!o || !o.pay_token || String(req.query.token || '') !== o.pay_token)
      return fail(es ? 'Este enlace de pago no es válido. Revisa el correo más reciente que te mandamos.' : 'This payment link is not valid. Please check the latest email we sent you.');
    if (o.status === 'paid')
      return fail(es ? '¡Esta oferta ya se pagó! Si tienes dudas, respóndenos al correo.' : 'This offer was already paid! If you have questions, just reply to our email.');
    if (offerStatus(o) === 'expired')
      return fail(es ? 'Esta oferta ya venció. Mándanos una oferta nueva desde la página del producto.' : 'This offer has expired. Send us a new offer from the product page.');
    if (o.status !== 'accepted' && o.status !== 'countered')
      return fail(es ? 'Esta oferta todavía no tiene respuesta. Te avisamos por correo cuando la revisemos.' : 'This offer has no answer yet. We will email you when we review it.');
    const p = byId.get(String(o.product_id));
    if (!p)
      return fail(es ? 'Lo sentimos, este par ya no está disponible.' : 'Sorry, this pair is no longer available.');
    if (Array.isArray(p.variants) && p.variants.length && o.size) {
      const v = p.variants.find(vv => String(vv.size) === String(o.size));
      if (v && Number(v.qty || 0) < 1)
        return fail(es ? 'Lo sentimos, esa talla se acaba de vender.' : 'Sorry, that size just sold out.');
    }
    if (invQty(o.product_id) < 1)
      return fail(es ? 'Lo sentimos, este par se acaba de vender.' : 'Sorry, this pair just sold out.');
    const amountCents = Math.round(Number(o.final_amount ?? o.amount) * 100);
    if (!(amountCents > 0))
      return fail(es ? 'El monto de la oferta no es válido.' : 'The offer amount is not valid.');
    const session = await stripe().checkout.sessions.create({
      mode: 'payment',
      line_items: [{
        price_data: {
          currency: 'usd',
          unit_amount: amountCents,
          product_data: { name: (String(p.title || o.product_id).slice(0, 120) + (o.size ? ` — Size ${o.size}` : '')) },
        },
        quantity: 1,
      }],
      success_url: 'https://andysshoesupply.com/?paid=1&cs={CHECKOUT_SESSION_ID}',
      cancel_url: `https://andysshoesupply.com/p/${encodeURIComponent(o.product_id)}/`,
      customer_email: o.email || undefined,
      automatic_tax: { enabled: true },
      shipping_address_collection: { allowed_countries: ['US'] },
      shipping_options: [{
        shipping_rate_data: {
          type: 'fixed_amount',
          fixed_amount: { amount: SHIPPING_FLAT_CENTS, currency: 'usd' },
          display_name: 'USPS Ground Advantage — flat rate',
        },
      }],
      metadata: {
        source: 'offer',
        offer_id: String(o.id),
        items: JSON.stringify([{ id: String(o.product_id), ...(o.size ? { size: o.size } : {}) }]),
        fulfillment: 'shipping',
        buyer_email: String(o.email || '').slice(0, 120),
        buyer_name: String(o.name || '').slice(0, 80),
      },
    }, { idempotencyKey: crypto.randomUUID() });
    res.redirect(303, session.url);
  } catch (e) {
    console.error('offer pay failed:', e.message);
    fail(es ? 'Algo salió mal abriendo el pago. Respóndenos al correo y te ayudamos.' : 'Something went wrong opening the payment. Reply to our email and we will help.');
  }
});

// Validate + group raw cart entries [{id, size?, qty?}] against the catalog.
// Accepts the legacy "id__size_6" id form as well (size split out of the id).
function resolveCartLines(rawItems) {
  const map = new Map();
  for (const raw of rawItems || []) {
    let id = String(raw?.id || '');
    let size = raw?.size != null && String(raw.size) !== '' ? String(raw.size) : null;
    const m = id.match(/^(.+?)__size_(.+)$/);
    if (m) { id = m[1]; size = size ?? m[2]; }
    const p = byId.get(id);
    if (!p) { const e = new Error(`Unknown product ${id}`); e.status = 400; throw e; }
    const qty = Math.max(1, Math.min(99, Number(raw?.qty) || 1));
    const key = id + '|' + (size || '');
    if (map.has(key)) map.get(key).qty += qty;
    else map.set(key, { id, size, qty, p });
  }
  return [...map.values()];
}
// One parcel for the whole cart: combined weight, box of the heaviest item
// (same single-parcel assumption the label buyers already use).
function cartWeightParcel(lines) {
  let totalLb = 0, heaviest = null, heaviestW = -1;
  for (const l of lines) {
    const w = itemWeightLb(l.p);
    totalLb += w * l.qty;
    if (w > heaviestW) { heaviestW = w; heaviest = l.p; }
  }
  const pc = heaviest ? itemParcelIn(heaviest) : { l: 13, w: 8, h: 5 };
  return { totalLb, parcel: { weightLb: totalLb, boxL: pc.l, boxW: pc.w, boxH: pc.h } };
}
function estimateShippingDollars(totalLb, state) {
  const w = Math.max(0.1, Number(totalLb) || 0);
  let base;
  if (w <= 1) base = 6.95; else if (w <= 2) base = 7.95; else if (w <= 3) base = 9.25;
  else if (w <= 4) base = 10.75; else base = 10.75 + (Math.ceil(w) - 4) * 1.25;
  let adder = 3.00; // unknown state: mid-zone default
  if (ZONE_NEAR.has(state)) adder = 0;
  else if (ZONE_CENTRAL.has(state)) adder = 1.50;
  else if (ZONE_EAST.has(state) || ZONE_WEST.has(state)) adder = 3.00;
  else if (state === 'AK' || state === 'HI') adder = 6.00;
  return base + adder;
}
// Destination city for a ZIP (Shippo REQUIRES a complete address_to —
// street1 + city + state + zip — to return rates at all; the earlier
// city:'' / no-street shapes were rejected and EVERY live quote silently
// fell back to the estimate table, found 2026-12-03). Keyless lookup via
// Zippopotam, cached per ZIP, short timeout; null when it cannot resolve
// (the caller then still tries the minimal shape before giving up).
const _zipCityCache = new Map();
async function zipCity(zip) {
  const z = String(zip || '').slice(0, 5);
  if (!/^\d{5}$/.test(z)) return null;
  if (_zipCityCache.has(z)) return _zipCityCache.get(z);
  let city = null;
  try {
    const ctl = new AbortController();
    const to = setTimeout(() => ctl.abort(), 1500);
    const r = await fetch(`https://api.zippopotam.us/us/${z}`, { signal: ctl.signal });
    clearTimeout(to);
    if (r.ok) {
      const j = await r.json().catch(() => ({}));
      city = (Array.isArray(j.places) && j.places[0] && j.places[0]['place name']) || null;
    }
  } catch { city = null; }
  _zipCityCache.set(z, city);
  return city;
}
// Cheapest rate across EVERY carrier/service the provider returns
// (Maria 2026-12-03: «lo más barato posible» — review USPS, UPS, FedEx,
// whoever is cheapest for the zone; cubic-priced USPS rates, when the
// account returns them, win automatically through this same pick).
function pickCheapestShippoRate(rates) {
  return (rates || [])
    .filter(x => Number(x.amount) > 0)
    .sort((a, b) => Number(a.amount) - Number(b.amount))[0] || null;
}
function shippoServiceLabel(rate) {
  const svc = rate?.servicelevel?.name || '';
  const prov = rate?.provider || '';
  return (prov && svc) ? `${prov} ${svc}` : (svc || prov || null);
}
// Real carrier rate when a provider is configured. Throws on any provider
// failure; computeShipping catches and falls back to the estimate.
async function providerQuote(lines, dest) {
  const { parcel } = cartWeightParcel(lines);
  const zip = String(dest.zip || '');
  if (process.env.EASYPOST_API_KEY) {
    const shipment = await epCreateShipment({
      name: 'Customer', street1: 'Address at checkout', city: (await zipCity(zip)) || '', state: dest.state,
      zip, country: 'US',
    }, parcel);
    const pick = epPickRate(shipment.rates);
    if (pick && Number(pick.rate) > 0) return { dollars: Number(pick.rate), source: 'easypost', service: pick.carrier ? `${pick.carrier} ${pick.service || ''}`.trim() : null };
    throw new Error('EasyPost returned no usable rate');
  }
  if (process.env.SHIPPO_TOKEN) {
    // Shippo rejects incomplete quote addresses (empty city / missing
    // street1 failed validation and silently forced the estimate fallback —
    // found 2026-12-03: EVERY live quote came back source:'estimate' even
    // after the first shape retry). Try a COMPLETE address first (real
    // city for the ZIP + a generic street line — USPS/UPS/FedEx rate by
    // ZIP, the street line is never used for delivery on a quote), then
    // the minimal ZIP+state shape, before giving up. The full provider
    // error (field errors + carrier messages) is kept in the thrown error
    // so the Render log shows the real cause if it still fails.
    const parcels = [{
      length: String(parcel.boxL), width: String(parcel.boxW), height: String(parcel.boxH),
      distance_unit: 'in', weight: String(parcel.weightLb), mass_unit: 'lb',
    }];
    const city = await zipCity(zip);
    const addressShapes = [];
    if (city) addressShapes.push({ name: 'Customer', street1: '1 Main St', city, state: dest.state, zip, country: 'US' });
    addressShapes.push({ name: 'Customer', state: dest.state, zip, country: 'US' });
    let sh = null, lastErr = null;
    for (const address_to of addressShapes) {
      const r = await fetch(`${SHIPPO_API}/shipments/`, {
        method: 'POST', headers: shippoHeaders(),
        body: JSON.stringify({ address_from: SHIP_FROM, address_to, parcels, async: false }),
      });
      const rawText = await r.text().catch(() => '');
      let j = {};
      try { j = JSON.parse(rawText); } catch { /* non-JSON body — keep raw text for the log */ }
      if (r.ok && Array.isArray(j.rates) && j.rates.length) { sh = j; break; }
      const msgs = Array.isArray(j.messages) ? j.messages.map(m => `${m.source || ''}: ${m.text || ''}`).join('; ') : '';
      lastErr = new Error(`Shippo quote failed: HTTP ${r.status} | body: ` + (rawText.slice(0, 300) || JSON.stringify(j).slice(0, 250)) + (msgs ? ' | messages: ' + msgs.slice(0, 250) : ''));
    }
    if (!sh) throw lastErr || new Error('Shippo returned no rates');
    const pick = pickCheapestShippoRate(sh.rates || []);
    if (pick) return { dollars: Number(pick.amount), source: 'shippo', service: shippoServiceLabel(pick) };
    throw new Error('Shippo returned no rates');
  }
  return null;
}
async function computeShipping(lines, dest) {
  // FLAT $9.00 (Maria 2026-12-09: «Vuelve a poner flat shipping en la
  // página de $9»). Every shipping order pays SHIPPING_FLAT_CENTS,
  // regardless of destination, weight or cart size; the $2-per-unit-over-
  // $30 shipping discount of the calculated era (2026-12-03) does NOT
  // apply on top of the flat. The calculated path (providerQuote /
  // estimateShippingDollars / SHIPPING_CAP_CENTS) stays dormant in this
  // file in case Maria asks for calculated shipping again. The return
  // shape is unchanged so /api/shipping/quote and /api/checkout keep
  // working untouched and always agree with each other.
  //
  // EXCEPTION (Maria's standing rule for the $6 tees; bug found by the
  // 2026-12-29 store audit, run 849): a product flagged free_shipping in
  // the catalog (the three $6 t-shirts) ships FREE on the store page —
  // their per-product Payment Links already carry the $0 Stripe rate.
  // A cart made up ONLY of free-shipping items therefore pays $0 here
  // too; any cart containing a regular item keeps the flat $9.00.
  const allFree = Array.isArray(lines) && lines.length > 0
    && lines.every(l => l && l.p && l.p.free_shipping === true);
  if (allFree) {
    return {
      amount_cents: 0,
      source: 'free_shipping', capped: false, service: 'USPS Ground Advantage',
      base_cents: 0, discount_cents: 0, discount_items: 0,
    };
  }
  // TIERED BUNDLE SHIPPING (Maria 2027-01-01: «cuando alguien pasa de dos
  // artículos tienes que cobrarle $15 por el bundle, y así sucesivamente»).
  // Charged by the number of PAID-shipping items in the cart (quantities
  // summed; free_shipping-flagged lines ride along free and do not count):
  //   1–2 items → $9.00 · 3–4 → $15.00 · 5–6 → $21.00 · 7–8 → $27.00 ·
  //   9–10 → $33.00 · 11–12 → $39.00 · beyond: +$6 per extra pair of items.
  // The storefront mirrors this exact table and shows the tier + item
  // count on the shipping row, so the customer sees the change clearly.
  const paidLines = (Array.isArray(lines) ? lines : [])
    .filter(l => l && l.p && l.p.free_shipping !== true);
  const itemCount = paidLines.reduce((s, l) => s + (Math.max(1, parseInt(l.qty, 10) || 1)), 0);
  const tierCents = itemCount <= 2 ? 900
    : 1500 + 600 * Math.ceil((itemCount - 4) / 2);
  return {
    amount_cents: tierCents,
    source: 'bundle_tier', capped: false, service: 'USPS Ground Advantage',
    base_cents: tierCents, discount_cents: 0, discount_items: 0,
    items: itemCount,
  };
}

// ---------- Stripe checkout ----------
function stripe() {
  if (!process.env.STRIPE_SECRET_KEY) throw new Error('STRIPE_SECRET_KEY not configured');
  return require('stripe')(process.env.STRIPE_SECRET_KEY);
}

// ---------- Promo codes (Maria 2026-11-27) ----------
// Customers could not find where to type a code like BFRIDAY: the only field
// was a small link on Stripe's own page. The storefront now has its own
// discount-code field; it validates here against Stripe and /api/checkout
// applies the code to the session so the discount is already on at Stripe.
async function findActivePromotionCode(code) {
  const list = await stripe().promotionCodes.list({ code, active: true, limit: 1 });
  const pc = (list.data && list.data[0]) || null;
  if (!pc) return null;
  if (pc.expires_at && pc.expires_at * 1000 < Date.now()) return null;
  if (pc.max_redemptions && pc.times_redeemed >= pc.max_redemptions) return null;
  return pc;
}
function promotionCoupon(pc) {
  return (pc && pc.promotion && pc.promotion.coupon) || (pc && pc.coupon) || {};
}

app.post('/api/promo/validate', async (req, res) => {
  try {
    const code = String((req.body || {}).code || '').trim().toUpperCase();
    if (!code) return res.status(400).json({ ok: false, error: 'empty' });
    if (!process.env.STRIPE_SECRET_KEY) return res.status(503).json({ ok: false, error: 'unavailable' });
    const pc = await findActivePromotionCode(code);
    if (!pc) return res.json({ ok: false, error: 'invalid' });
    const coupon = promotionCoupon(pc);
    return res.json({
      ok: true,
      code,
      percent_off: coupon.percent_off || null,
      amount_off: coupon.amount_off ? coupon.amount_off / 100 : null,
      currency: coupon.currency || 'usd',
    });
  } catch (e) {
    console.error('promo validate failed:', e.message);
    return res.status(503).json({ ok: false, error: 'unavailable' });
  }
});

// POST { items: [{id, size?}], buyer: {name, email}, fulfillment: 'shipping'|'pickup',
//        shipTo: {line1, city, state, zip} }  (shipTo required only for shipping)
// Dynamic Stripe Checkout with CALCULATED shipping capped at $12.95 (the
// amount is always recomputed server-side from the catalog weights + the
// destination, never trusted from the client). Without STRIPE_SECRET_KEY —
// or if Stripe rejects the session — single-item carts fall back to the
// per-product Payment Link, so selling never breaks.
app.post('/api/checkout', async (req, res) => {
  try {
    const rawItems = Array.isArray(req.body.items) ? req.body.items : [];
    const promoCode = String(req.body.promoCode || '').trim().toUpperCase();
    const buyer = req.body.buyer || {};
    const fulfillment = req.body.fulfillment === 'pickup' ? 'pickup' : 'shipping';
    // Gift wrap (Maria 2026-11-08): one toggle for the whole order, $4.99
    // PER PAIR, plus an optional free gift message (max 200 chars).
    const giftWrap = req.body.giftWrap === true;
    const giftMessage = giftWrap ? String(req.body.giftMessage || '').trim().slice(0, 200) : '';
    const shipTo = req.body.shipTo || {};
    if (!rawItems.length) return res.status(400).json({ ok: false, error: 'Empty cart' });
    let lines;
    try { lines = resolveCartLines(rawItems); }
    catch (e) { return res.status(e.status || 400).json({ ok: false, error: e.message }); }
    // Maria's admin overrides win over the catalog: hidden products cannot
    // be bought at all, and a price_direct override replaces the computed
    // store price as the unit amount (in cents) for the Stripe session.
    const overrides = getOverrides();
    for (const l of lines) {
      const ov = overrides[l.id];
      if (ov && ov.hidden === true) return res.status(400).json({ ok: false, error: 'Sold out' });
      l.unitCents = ov && Number(ov.price_direct) > 0
        ? Math.round(Number(ov.price_direct) * 100)
        : Math.round(storePriceOf(l.p) * 100);
    }
    // Maria 2026-10-14: customers who created an account get an EXTRA 3% OFF
    // the item price (on top of the 15% OFF direct price). The discount is
    // decided HERE from the account session token — never from anything the
    // browser claims — and shipping is calculated from the destination either way.
    const acctUser = accountUser(req);
    let accountDiscountCents = 0;
    if (acctUser) {
      for (const l of lines) {
        const d = Math.round(l.unitCents * 0.03);
        if (d > 0) { l.unitCents -= d; accountDiscountCents += d * l.qty; }
      }
    }
    // Inventory: per-size variant quantities from the catalog first, then the
    // tracked total stock for the product.
    const wantedById = new Map();
    for (const l of lines) {
      if (Array.isArray(l.p.variants) && l.p.variants.length) {
        const v = l.size != null ? l.p.variants.find(vv => String(vv.size) === l.size) : null;
        if (!v || Number(v.qty || 0) < l.qty) return res.status(400).json({ ok: false, error: 'Sold out' });
        l.variant = v;
      }
      wantedById.set(l.id, (wantedById.get(l.id) || 0) + l.qty);
    }
    for (const [id, q] of wantedById) {
      if (invQty(id) < q) return res.status(400).json({ ok: false, error: 'Sold out' });
    }
    // Maria 2026-10-11: Stripe Checkout collects the buyer's shipping address
    // on its own page, so the storefront no longer asks for it up front.
    // shipTo is accepted when provided but never required.
    // Fallback to the per-product Payment Link (single-item carts only).
    const fallback = () => {
      if (lines.length !== 1 || lines[0].qty !== 1)
        return res.status(503).json({ ok: false, error: 'Checkout unavailable' });
      const l = lines[0];
      const url = (l.variant && l.variant.payment_url) || l.p.payment_url || null;
      if (!url) return res.status(503).json({ ok: false, error: 'Checkout unavailable' });
      return res.json({ ok: false, fallback: true, url });
    };
    if (!process.env.STRIPE_SECRET_KEY) return fallback();
    // Promo code typed in the storefront's own discount field (Maria
    // 2026-11-27): resolve it against Stripe and apply it to the session so
    // the discount is already on when Stripe opens. An invalid code stops
    // the checkout with a clear error instead of silently charging full
    // price. Stripe forbids discounts + allow_promotion_codes together.
    let promoPc = null;
    if (promoCode) {
      try { promoPc = await findActivePromotionCode(promoCode); } catch (e) { promoPc = null; }
      if (!promoPc) return res.status(400).json({ ok: false, error: 'promo_invalid' });
    }
    const lineItems = lines.map(l => ({
      price_data: {
        currency: 'usd',
        unit_amount: l.unitCents,
        product_data: { name: (String(l.p.title || l.id).slice(0, 120) + (l.size ? ` — Size ${l.size}` : '')) },
      },
      quantity: l.qty,
    }));
    if (lineItems.some(li => !(li.price_data.unit_amount > 0)))
      return res.status(400).json({ ok: false, error: 'Price unavailable' });
    // Gift wrap is charged per pair: quantity = total pairs in the order.
    const giftWrapQty = giftWrap ? lines.reduce((n, l) => n + (Number(l.qty) || 0), 0) : 0;
    if (giftWrap && giftWrapQty > 0) {
      lineItems.push({
        price_data: {
          currency: 'usd',
          unit_amount: 499,
          product_data: { name: 'Gift wrap' },
        },
        quantity: giftWrapQty,
      });
    }
    const params = {
      mode: 'payment',
      line_items: lineItems,
      success_url: 'https://andysshoesupply.com/?paid=1&cs={CHECKOUT_SESSION_ID}',
      cancel_url: 'https://andysshoesupply.com/',
      customer_email: String(buyer.email || '').trim() || undefined,
      // Maria 2026-10-11: let Stripe calculate sales tax automatically.
      // No-op until Stripe Tax is activated and TX registration added in dashboard.
      automatic_tax: { enabled: true },
      metadata: {
        source: 'direct-store',
        items: JSON.stringify(lines.map(l => ({
          id: l.id,
          ...(l.size ? { size: l.size } : {}),
          ...(l.qty > 1 ? { qty: l.qty } : {}),
        }))),
        fulfillment,
        ...(giftWrap && giftWrapQty > 0 ? {
          gift_wrap: '1',
          gift_wrap_qty: String(giftWrapQty),
          ...(giftMessage ? { gift_message: giftMessage } : {}),
        } : {}),
        ...(acctUser ? { account_email: acctUser.email, account_discount_cents: String(accountDiscountCents) } : {}),
        buyer_email: String(buyer.email || '').slice(0, 120),
        buyer_name: String(buyer.name || '').slice(0, 80),
        ...(promoPc ? { promo_code: promoCode } : {}),
      },
    };
    // With a code from the storefront field, apply it directly; otherwise
    // keep Stripe's own promotion-code field available (Maria 2026-11-25:
    // without allow_promotion_codes no code can ever be typed at Stripe).
    if (promoPc) params.discounts = [{ promotion_code: promoPc.id }];
    else params.allow_promotion_codes = true;
    if (fulfillment === 'shipping') {
      // Flat $9.00 shipping (Maria 2026-12-09). ZIP/state gate REMOVED
      // 2026-12-10 (Maria approved): the amount never depended on the
      // destination, and Stripe collects the full delivery address on
      // its own page, so the storefront no longer asks for ZIP/state
      // before checkout. shipTo stays accepted when an older client
      // still sends it, but it is never required.
      const destState = normalizeState(shipTo.state);
      const destZip = String(shipTo.zip || '').trim();
      const q = await computeShipping(lines, { state: destState, zip: destZip });
      params.metadata.shipping_cents = String(q.amount_cents);
      params.metadata.shipping_source = q.source;
      params.metadata.shipping_base_cents = String(q.base_cents);
      params.metadata.shipping_discount_cents = String(q.discount_cents);
      if (q.service) params.metadata.shipping_service = q.service.slice(0, 120);
      if (/^\d{5}/.test(destZip)) params.metadata.ship_zip = destZip;
      if (destState) params.metadata.ship_state = destState;
      params.shipping_address_collection = { allowed_countries: ['US'] };
      params.shipping_options = [{
        shipping_rate_data: {
          type: 'fixed_amount',
          fixed_amount: { amount: q.amount_cents, currency: 'usd' },
          display_name: 'USPS Ground Advantage',
        },
      }];
    }
    let session;
    try {
      session = await stripe().checkout.sessions.create(params, { idempotencyKey: crypto.randomUUID() });
    } catch (e) {
      console.error('stripe session create failed, falling back to payment link:', e.message);
      return fallback();
    }
    res.json({ ok: true, url: session.url });
  } catch (e) {
    console.error('checkout error:', e.message);
    res.status(500).json({ ok: false, error: 'Checkout failed', detail: e.message });
  }
});

async function onStripeWebhook(req, res) {
  const sig = req.headers['stripe-signature'];
  try {
    // Note: constructEvent is pure crypto verification — it needs only the
    // webhook secret, NOT the Stripe API secret key.
    const event = require('stripe').webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
    if (event.type === 'checkout.session.completed') {
      const s = event.data.object;
      // Two flows: legacy cart checkout (metadata.items JSON) and per-product
      // Payment Links (payment link metadata.product_id copied onto the session).
      let items = [];
      try { items = JSON.parse(s.metadata.items || '[]'); } catch { items = []; }
      if (!items.length && s.metadata.product_id) {
        items = [{ id: String(s.metadata.product_id), qty: 1 }];
      }
      if (!items.length) {
        console.warn('webhook: session with no recognizable items', s.id);
        res.json({ received: true, ignored: true });
        return;
      }
      // Inventory decrement. Item ids may embed the size ("...__size_6" from
      // Payment Links) — decrement the base product either way.
      const fulfillment = s.metadata.fulfillment === 'pickup' ? 'pickup' : 'shipping';
      for (const it of items) {
        const baseId = String(it.id).split('__size_')[0];
        const q = Number(it.qty) > 0 ? Number(it.qty) : 1;
        db.prepare('UPDATE inventory SET qty = MAX(0, qty - ?) WHERE product_id = ?').run(q, baseId);
      }
      // Offer payments (source 'offer'): mark the accepted offer as paid.
      if (s.metadata.offer_id) {
        try { db.prepare("UPDATE offers SET status = 'paid' WHERE id = ?").run(Number(s.metadata.offer_id) || 0); } catch {}
      }
      // Shipping address: Payment Links collect it via shipping_address_collection.
      // Current Stripe API versions moved it to collected_information.shipping_details
      // (shipping_details arrives null — that is why Order #1 on 2026-12-17 was saved
      // with an empty address and its auto-label failed). Fall back to the
      // PaymentIntent's shipping, which always carries the address.
      let sh = s.shipping_details || s.collected_information?.shipping_details || {};
      if ((!sh.address?.line1 || !sh.address?.postal_code) && s.payment_intent) {
        try {
          const pi = await require('stripe')(process.env.STRIPE_SECRET_KEY)
            .paymentIntents.retrieve(String(s.payment_intent));
          if (pi?.shipping?.address?.line1) sh = pi.shipping;
        } catch (e) { console.warn('webhook: PI shipping fallback failed:', e.message); }
      }
      const shipTo = {
        name: sh.name || s.metadata.ship_name || '',
        phone: sh.phone || s.customer_details?.phone || '',
        line1: sh.address?.line1 || '',
        line2: sh.address?.line2 || '',
        city: sh.address?.city || '',
        state: sh.address?.state || '',
        zip: sh.address?.postal_code || '',
        country: sh.address?.country || 'US',
      };
      const shipCharged = Number(s.total_details?.amount_shipping) || 0;
      const giftWrapFlag = s.metadata.gift_wrap === '1' ? 1 : 0;
      const giftMessageSaved = giftWrapFlag ? String(s.metadata.gift_message || '').slice(0, 200) : '';
      const info = db.prepare(`INSERT OR IGNORE INTO orders
        (stripe_session, email, items, amount_total, ship_to, status, fulfillment, ship_charged_cents, gift_wrap, gift_message)
        VALUES (?, ?, ?, ?, ?, 'paid', ?, ?, ?, ?)`)
        .run(s.id, s.customer_email || s.customer_details?.email || '',
             JSON.stringify(items), s.amount_total || 0, JSON.stringify(shipTo),
             fulfillment, shipCharged, giftWrapFlag, giftMessageSaved);
      console.log('Order paid:', s.id, items.length, 'items');
      // Buy the shipping label right away (async, never blocks the webhook reply).
      if (info.changes > 0) {
        const orderId = db.prepare('SELECT id FROM orders WHERE stripe_session = ?').get(s.id)?.id;
        // Pickup orders never need a label; shipping orders keep the auto-buy.
        if (orderId && fulfillment !== 'pickup') buyLabelForOrder(orderId).catch(e => console.error('auto-label failed:', e.message));
        // Purchase confirmation + review invite, once per order: the
        // INSERT OR IGNORE above dedups webhook retries (changes = 0 on replays).
        // One review token per new order; the email carries it (?rt=<token>).
        const reviewToken = orderId
          ? createReviewToken(orderId, s.customer_email || s.customer_details?.email || '')
          : null;
        sendPurchaseConfirmation(s, items, reviewToken, orderId).catch(e => console.error('purchase email failed:', e.message));
        sendOrderNotification(s, items, orderId).catch(e => console.error('order notify email failed:', e.message));
        sendOrderSms(s, items, orderId).catch(e => console.error('order sms failed:', e.message));
      }
    }
    res.json({ received: true });
  } catch (e) {
    console.error('webhook error:', e.message);
    res.status(400).json({ error: e.message });
  }
}

// ---------- USPS (developer.usps.com API, OAuth client credentials) ----------
let uspsToken = null, uspsTokenExp = 0;
async function uspsAccessToken() {
  if (Date.now() < uspsTokenExp - 60000 && uspsToken) return uspsToken;
  const id = process.env.USPS_CLIENT_ID, secret = process.env.USPS_CLIENT_SECRET;
  if (!id || !secret) throw new Error('USPS_CLIENT_ID / USPS_CLIENT_SECRET not configured');
  const r = await fetch('https://api.usps.com/oauth2/v3/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: id, client_secret: secret, grant_type: 'client_credentials' }),
  });
  if (!r.ok) throw new Error('USPS auth failed: ' + (await r.text()).slice(0, 200));
  const j = await r.json();
  uspsToken = j.access_token; uspsTokenExp = Date.now() + (j.expires_in || 3600) * 1000;
  return uspsToken;
}

// POST { toZip, weightOz, lengthIn, widthIn, heightIn }
app.post('/api/usps/rates', requireAdmin, async (req, res) => {
  try {
    const token = await uspsAccessToken();
    const { toZip, weightOz = 16, lengthIn = 12, widthIn = 9, heightIn = 6 } = req.body;
    if (!toZip) return res.status(400).json({ error: 'toZip required' });
    const r = await fetch('https://api.usps.com/prices/v3/base-rates/search', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        originZIPCode: SHIP_FROM_ZIP, destinationZIPCode: String(toZip),
        weight: Number(weightOz) / 16, length: Number(lengthIn), width: Number(widthIn), height: Number(heightIn),
        mailClass: 'ALL', processingCategory: 'MACHINABLE', rateIndicator: 'SP', destinationEntryFacilityType: 'NONE',
      }),
    });
    const j = await r.json();
    if (!r.ok) return res.status(502).json({ error: 'USPS rates failed', detail: JSON.stringify(j).slice(0, 300) });
    const wanted = /GROUND ADVANTAGE|PRIORITY/i;
    const rates = (j.rates || j.rateOptions || []).filter(x => wanted.test(x.mailClass || x.description || ''))
      .map(x => ({ service: x.mailClass || x.description, price: Number(x.totalBasePrice ?? x.price ?? 0) }));
    res.json({ rates });
  } catch (e) {
    res.status(500).json({ error: 'USPS rates error', detail: e.message });
  }
});

// POST { orderId } — buy label for a paid order (uses stored ship-to from metadata)
app.post('/api/usps/label', requireAdmin, async (req, res) => {
  try {
    const token = await uspsAccessToken();
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(req.body.orderId));
    if (!order || order.status !== 'paid') return res.status(404).json({ error: 'Paid order not found' });
    // NOTE: full ship-to parsing from metadata happens at deploy time with Maria's real flow.
    res.json({ ok: false, note: 'Label purchase wiring continues at deploy with live USPS credentials.' });
  } catch (e) {
    res.status(500).json({ error: 'USPS label error', detail: e.message });
  }
});

// ---------- Shippo: automatic label purchase (commercial USPS rates via API) ----------
const SHIPPO_API = 'https://api.goshippo.com'; // was api.shippo.com — that host now returns HTTP 404 with an empty body (found 2026-12-03); the live API is api.goshippo.com
function shippoHeaders() {
  if (!process.env.SHIPPO_TOKEN) throw new Error('SHIPPO_TOKEN not configured');
  return { 'Authorization': `ShippoToken ${process.env.SHIPPO_TOKEN}`, 'Content-Type': 'application/json', 'Shippo-API-Version': '2018-02-08' };
}
const SHIP_FROM = {
  name: process.env.SHIP_FROM_NAME || 'Andys Shoe Supply',
  street1: process.env.SHIP_FROM_STREET || '223 N Greenwood St',
  city: process.env.SHIP_FROM_CITY || 'Hereford',
  state: process.env.SHIP_FROM_STATE || 'TX',
  zip: process.env.SHIP_FROM_ZIP || '79045',
  country: 'US',
  phone: process.env.SHIP_FROM_PHONE || '7025806374',
  email: process.env.SHIP_FROM_EMAIL || 'roinelpadin@gmail.com',
};

// Parcel for an order's items: box + weight of the heaviest product; fallback 13x8x5 in, 2.5 lb
function parcelForItems(items) {
  let weightLb = 2.5, boxL = 13, boxW = 8, boxH = 5;
  for (const it of items || []) {
    const p = byId.get(String(it.id));
    const w = Number(p?.weight_lbs);
    if (Number.isFinite(w) && w > 0 && w >= weightLb) {
      weightLb = w;
      const pc = p?.parcel_in || {};
      if (Number(pc.l) > 0) boxL = Number(pc.l);
      if (Number(pc.w) > 0) boxW = Number(pc.w);
      if (Number(pc.h) > 0) boxH = Number(pc.h);
    }
  }
  return { weightLb, boxL, boxW, boxH };
}

async function buyLabelShippo(orderId) {
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(orderId));
  if (!order || order.status !== 'paid') throw new Error('Paid order not found');
  if (order.label_url) return { label_url: order.label_url, tracking_number: order.tracking_number }; // already done
  const items = JSON.parse(order.items || '[]');
  const shipTo = JSON.parse(order.ship_to || '{}');
  if (!shipTo.zip || !shipTo.line1) throw new Error('Order is missing the shipping address');
  const { weightLb, boxL, boxW, boxH } = parcelForItems(items);
  const shipmentRes = await fetch(`${SHIPPO_API}/shipments/`, {
    method: 'POST', headers: shippoHeaders(),
    body: JSON.stringify({
      address_from: SHIP_FROM,
      address_to: {
        name: shipTo.name || 'Customer', street1: shipTo.line1, street2: shipTo.line2 || '',
        city: shipTo.city, state: shipTo.state, zip: shipTo.zip, country: shipTo.country || 'US',
        phone: shipTo.phone || '', email: order.email || '',
      },
      parcels: [{
        length: String(boxL), width: String(boxW), height: String(boxH),
        distance_unit: 'in', weight: String(weightLb), mass_unit: 'lb',
      }],
      async: false,
    }),
  });
  const shipment = await shipmentRes.json();
  if (!shipmentRes.ok) throw new Error('Shippo shipment failed: ' + JSON.stringify(shipment).slice(0, 300));
  const rates = shipment.rates || [];
  // Cheapest rate across EVERY carrier/service in the account — the same
  // pick the quote used, so the label never costs more than what was
  // quoted (Maria 2026-12-03: «lo más barato posible»).
  // No insurance/extras/signature is ever requested in the payload (Maria 2026-12-03).
  const pick = pickCheapestShippoRate(rates);
  if (!pick) throw new Error('Shippo returned no rates');
  const txRes = await fetch(`${SHIPPO_API}/transactions/`, {
    method: 'POST', headers: shippoHeaders(),
    body: JSON.stringify({ rate: pick.object_id, label_file_type: 'PNG', async: false }),
  });
  const tx = await txRes.json();
  if (!txRes.ok || tx.status !== 'SUCCESS') throw new Error('Shippo label failed: ' + JSON.stringify(tx).slice(0, 300));
  db.prepare('UPDATE orders SET tracking_number = ?, label_url = ? WHERE id = ?')
    .run(tx.tracking_number || '', tx.label_url || '', orderId);
  await storeNormalizedPrintLabel(orderId, tx.label_url); // print-ready 4x6 PDF for the admin panel (never fatal)
  console.log(`Label bought for order ${orderId}: ${tx.tracking_number} $${tx.rate}`);
  notifyOrderShipped(orderId, pick.provider); // customer "on its way" email, once
  return { label_url: tx.label_url, tracking_number: tx.tracking_number };
}

// ---------- EasyPost: rates + label purchase (no manual approval gate; key active at signup) ----------
const EASYPOST_API = 'https://api.easypost.com/v2';
function epHeaders() {
  if (!process.env.EASYPOST_API_KEY) throw new Error('EASYPOST_API_KEY not configured');
  return {
    'Authorization': 'Basic ' + Buffer.from(process.env.EASYPOST_API_KEY + ':').toString('base64'),
    'Content-Type': 'application/json',
  };
}
function epPickRate(rates) {
  const usps = rates.filter(r => /usps/i.test(r.carrier || ''));
  return rates.find(r => /usps/i.test(r.carrier || '') && /ground advantage/i.test(r.service || ''))
    || usps.sort((a, b) => Number(a.rate) - Number(b.rate))[0]
    || rates.slice().sort((a, b) => Number(a.rate) - Number(b.rate))[0]
    || null;
}
async function epCreateShipment(toAddr, parcel) {
  const r = await fetch(`${EASYPOST_API}/shipments`, {
    method: 'POST', headers: epHeaders(),
    body: JSON.stringify({
      shipment: {
        from_address: {
          name: SHIP_FROM.name, street1: SHIP_FROM.street1, city: SHIP_FROM.city,
          state: SHIP_FROM.state, zip: SHIP_FROM.zip, country: SHIP_FROM.country,
          phone: SHIP_FROM.phone, email: SHIP_FROM.email,
        },
        to_address: toAddr,
        parcel: {
          length: parcel.boxL, width: parcel.boxW, height: parcel.boxH,
          weight: Math.max(1, Math.round(parcel.weightLb * 16)), // EasyPost weighs in ounces
        },
        options: { label_format: 'PDF', label_size: '4x6', currency: 'USD' },
      },
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('EasyPost shipment failed: ' + JSON.stringify(j.error || j).slice(0, 300));
  if (!Array.isArray(j.rates) || !j.rates.length) {
    const msgs = (j.messages || []).filter(m => m.type === 'rate_error')
      .map(m => `${m.carrier}: ${m.message}`).join('; ');
    throw new Error('EasyPost returned no rates' + (msgs ? ': ' + msgs.slice(0, 250) : ''));
  }
  return j;
}

async function buyLabelEasyPost(orderId) {
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(orderId));
  if (!order || order.status !== 'paid') throw new Error('Paid order not found');
  if (order.label_url) return { label_url: order.label_url, tracking_number: order.tracking_number }; // already done
  const items = JSON.parse(order.items || '[]');
  const shipTo = JSON.parse(order.ship_to || '{}');
  if (!shipTo.zip || !shipTo.line1) throw new Error('Order is missing the shipping address');
  const parcel = parcelForItems(items);
  const shipment = await epCreateShipment({
    name: shipTo.name || 'Customer', street1: shipTo.line1, street2: shipTo.line2 || '',
    city: shipTo.city, state: shipTo.state, zip: shipTo.zip, country: shipTo.country || 'US',
    phone: shipTo.phone || '', email: order.email || '',
  }, parcel);
  const pick = epPickRate(shipment.rates);
  if (!pick) throw new Error('EasyPost returned no rates');
  const buyRes = await fetch(`${EASYPOST_API}/shipments/${shipment.id}/buy`, {
    method: 'POST', headers: epHeaders(),
    body: JSON.stringify({ rate: { id: pick.id } }),
  });
  const bought = await buyRes.json().catch(() => ({}));
  if (!buyRes.ok || !bought.postage_label?.label_url) {
    throw new Error('EasyPost label failed: ' + JSON.stringify(bought.error || bought).slice(0, 300));
  }
  db.prepare('UPDATE orders SET tracking_number = ?, label_url = ? WHERE id = ?')
    .run(bought.tracking_code || '', bought.postage_label.label_url, orderId);
  await storeNormalizedPrintLabel(orderId, bought.postage_label.label_url); // print-ready 4x6 PDF for the admin panel (never fatal)
  const sr = bought.selected_rate || pick;
  console.log(`Label bought (EasyPost) for order ${orderId}: ${bought.tracking_code} ${sr.carrier} ${sr.service} $${sr.rate}`);
  notifyOrderShipped(orderId, sr.carrier); // customer "on its way" email, once
  return { label_url: bought.postage_label.label_url, tracking_number: bought.tracking_code || '', carrier: sr.carrier, service: sr.service, rate: Number(sr.rate) };
}

// Label dispatcher: EasyPost when its key is set, Shippo as fallback
async function buyLabelForOrder(orderId) {
  if (process.env.EASYPOST_API_KEY) return buyLabelEasyPost(orderId);
  if (process.env.SHIPPO_TOKEN) return buyLabelShippo(orderId);
  throw new Error('No shipping provider configured (set EASYPOST_API_KEY or SHIPPO_TOKEN)');
}

// Public shipping quote: POST { items: [{id, size?}], state, zip } ->
// { ok, amount_cents, amount, source, capped } where amount is the shipping
// CHARGED to the customer — flat $9.00 since 2026-12-09 (Maria's order;
// calculated rates ran 2026-12-01 → 2026-12-09). The legacy body
// { to: {...}, items } is still answered by legacyShippingQuote below.
app.post('/api/shipping/quote', async (req, res) => {
  if (req.body && req.body.to) return legacyShippingQuote(req, res);
  try {
    const rawItems = Array.isArray(req.body.items) ? req.body.items : [];
    const state = normalizeState(req.body.state);
    const zip = String(req.body.zip || '').trim();
    if (!rawItems.length) return res.status(400).json({ ok: false, error: 'Empty items' });
    // Flat $9.00 (2026-12-10): destination is optional for a quote.
    let lines;
    try { lines = resolveCartLines(rawItems); }
    catch (e) { return res.status(e.status || 400).json({ ok: false, error: e.message }); }
    const q = await computeShipping(lines, { state, zip });
    res.json({
      ok: true, amount_cents: q.amount_cents, amount: (q.amount_cents / 100).toFixed(2),
      source: q.source, capped: q.capped, service: q.service || null,
      base_cents: q.base_cents, base: (q.base_cents / 100).toFixed(2),
      discount_cents: q.discount_cents, discount: (q.discount_cents / 100).toFixed(2),
      discount_items: q.discount_items,
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: 'Shipping quote error', detail: e.message });
  }
});

// Legacy quote shape: POST { to: {name?, street1, city, state, zip}, items: [{id, qty}] }
async function legacyShippingQuote(req, res) {
  try {
    if (!process.env.EASYPOST_API_KEY && !process.env.SHIPPO_TOKEN) {
      return res.status(503).json({ error: 'Shipping provider not configured yet' });
    }
    const to = req.body.to || {};
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    for (const f of ['street1', 'city', 'state', 'zip']) {
      if (!String(to[f] || '').trim()) return res.status(400).json({ error: `Missing address field: ${f}` });
    }
    if (!items.length) return res.status(400).json({ error: 'Empty items' });
    for (const it of items) if (!byId.get(String(it.id))) return res.status(400).json({ error: `Unknown product ${it.id}` });
    if (!process.env.EASYPOST_API_KEY) return res.status(503).json({ error: 'Quote provider not configured yet' });
    const parcel = parcelForItems(items);
    const shipment = await epCreateShipment({
      name: to.name || 'Customer', street1: to.street1, street2: to.street2 || '',
      city: to.city, state: to.state, zip: String(to.zip), country: to.country || 'US', phone: to.phone || '',
    }, parcel);
    const rates = shipment.rates
      .map(r => ({ carrier: r.carrier, service: r.service, rate: Number(r.rate), currency: r.currency || 'USD', rate_id: r.id }))
      .sort((a, b) => a.rate - b.rate);
    res.json({ rates, parcel: { weight_oz: Math.max(1, Math.round(parcel.weightLb * 16)), length_in: parcel.boxL, width_in: parcel.boxW, height_in: parcel.boxH } });
  } catch (e) {
    res.status(500).json({ error: 'Shipping quote error', detail: e.message });
  }
}

// Manual trigger (admin): POST { orderId }
app.post('/api/labels/buy', requireAdmin, async (req, res) => {
  try {
    res.json(await buyLabelForOrder(req.body.orderId));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---------- Orders feed (for the notification job) ----------
app.get('/api/orders/pending-labels', requireAdmin, (req, res) => {
  const rows = db.prepare(`SELECT id, stripe_session, email, items, amount_total, ship_to,
    tracking_number, label_url, created_at FROM orders
    WHERE status = 'paid' AND label_url IS NOT NULL AND notified = 0 ORDER BY id`).all();
  res.json(rows.map(r => ({ ...r, items: JSON.parse(r.items || '[]'), ship_to: JSON.parse(r.ship_to || '{}') })));
});

app.post('/api/orders/:id/notified', requireAdmin, (req, res) => {
  db.prepare('UPDATE orders SET notified = 1 WHERE id = ?').run(Number(req.params.id));
  res.json({ ok: true });
});

// Public order summary for the post-payment thank-you screen. The Stripe
// Checkout session id is the capability (unguessable, names exactly one
// order); only a shopper-facing summary is returned — never the address.
// found:false + pending:true while the webhook is still landing.
app.get('/api/orders/by-session/:sessionId', async (req, res) => {
  const sid = String(req.params.sessionId || '');
  if (!/^cs_[A-Za-z0-9_]+$/.test(sid)) return res.status(400).json({ found: false });
  const order = db.prepare('SELECT * FROM orders WHERE stripe_session = ?').get(sid);
  if (!order) return res.json({ found: false, pending: true });
  await refreshOrderDelivery(order); // light tracking check on consult
  res.json({
    found: true,
    order: {
      id: order.id,
      items: orderLinesOf(order),
      amount_total: order.amount_total,
      fulfillment: order.fulfillment || 'shipping',
      status: order.status,
      tracking_number: order.tracking_number || '',
      created_at: order.created_at,
    },
  });
});

// ---------- Print-ready labels: «Imprimir etiqueta» (Roinel 2026-12-18) ----------
// The admin panel must print the label ALREADY bought — cropped to its black
// border, upright, on an exact 4x6in PDF page (288x432pt), ready to print at
// 100%. Provider label images (Shippo/EasyPost) arrive as a full page with
// the label rotated and/or floating in white margins, so on every backend
// purchase the image is normalized (crop -> upright -> 4x6 PDF) and stored in
// orders.label_data; the panel then serves those bytes through a signed,
// expiring URL (the file contains the customer's address, so it is never a
// public or guessable link, and never the bare admin token).
function cronAuthorized(req) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const a = Buffer.from(req.get('x-cron-secret') || ''), b = Buffer.from(secret);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function labelSignature(orderId, exp) {
  return crypto.createHmac('sha256', process.env.CRON_SECRET || '').update(`label:${orderId}:${exp}`).digest('hex');
}
// Relative path (the admin page prefixes its API base) to the stored print
// file when one exists; otherwise the provider label URL; otherwise null.
function labelPrintPath(order) {
  if (order.label_data) {
    if (!process.env.CRON_SECRET) return order.label_url || null;
    const exp = Math.floor(Date.now() / 1000) + 48 * 3600;
    return `/api/orders/${order.id}/label?exp=${exp}&sig=${labelSignature(order.id, exp)}`;
  }
  return order.label_url || null;
}

// Serve the stored print-ready label file. Guarded by the HMAC signature the
// backend itself minted into /api/orders/recent (48h expiry).
app.get('/api/orders/:id/label', (req, res) => {
  const id = Number(req.params.id);
  const exp = Number(req.query.exp || 0);
  const sig = String(req.query.sig || '');
  if (!process.env.CRON_SECRET) return res.status(503).json({ error: 'label signing not configured' });
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return res.status(403).json({ error: 'link expired' });
  const expected = labelSignature(id, exp);
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(403).json({ error: 'bad signature' });
  const row = db.prepare('SELECT label_data, label_mime FROM orders WHERE id = ?').get(id);
  if (!row || !row.label_data) return res.status(404).json({ error: 'label not found' });
  const buf = Buffer.from(row.label_data, 'base64');
  const ext = (row.label_mime || 'application/pdf') === 'application/pdf' ? 'pdf' : 'png';
  res.setHeader('Content-Type', row.label_mime || 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="etiqueta-pedido-${id}.${ext}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(buf);
});

// Attach an externally-bought label to an order: find the Shippo transaction
// by the order's tracking number and record its label_url (Order #1 was
// bought in the Shippo dashboard, so the backend never saw the URL).
app.post('/api/cron/orders/attach-shippo-label', async (req, res) => {
  if (!cronAuthorized(req)) return res.status(401).json({ ok: false, error: 'unauthorized' });
  try {
    const id = Number((req.body || {}).orderId);
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
    if (!order) return res.status(404).json({ ok: false, error: 'order not found' });
    if (order.label_url) return res.json({ ok: true, already: true, label_url: order.label_url });
    if (!order.tracking_number) return res.status(400).json({ ok: false, error: 'order has no tracking_number' });
    if (!process.env.SHIPPO_TOKEN) return res.status(503).json({ ok: false, error: 'SHIPPO_TOKEN not configured' });
    let found = null;
    for (let page = 1; page <= 10 && !found; page++) {
      let r, j;
      try {
        r = await fetch(`${SHIPPO_API}/transactions/?page=${page}`, { headers: shippoHeaders(), signal: AbortSignal.timeout(15000) });
        j = await r.json().catch(() => ({}));
      } catch (e) {
        return res.status(502).json({ ok: false, error: 'shippo list failed', detail: e.message });
      }
      if (!r.ok) return res.status(502).json({ ok: false, error: 'shippo list failed', detail: JSON.stringify(j).slice(0, 200) });
      const results = j.results || [];
      found = results.find(t => t.tracking_number === order.tracking_number && t.label_url) || null;
      if (!j.next || !results.length) break;
    }
    if (!found) return res.json({ ok: true, found: false });
    db.prepare('UPDATE orders SET label_url = ? WHERE id = ?').run(found.label_url, id);
    res.json({ ok: true, found: true, label_url: found.label_url });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Attach a ready-made label file (base64) to an order — used for labels
// bought outside the backend when a print-ready 4x6 PDF was prepared from
// the original (Order #1). The bytes live in orders.label_data and are
// served only through the signed URL above.
app.post('/api/cron/orders/attach-label-file', (req, res) => {
  if (!cronAuthorized(req)) return res.status(401).json({ ok: false, error: 'unauthorized' });
  const { orderId, mime, data_base64 } = req.body || {};
  const id = Number(orderId);
  const order = db.prepare('SELECT id FROM orders WHERE id = ?').get(id);
  if (!order) return res.status(404).json({ ok: false, error: 'order not found' });
  if (!['application/pdf', 'image/png', 'image/jpeg'].includes(mime)) return res.status(400).json({ ok: false, error: 'unsupported mime' });
  const b64 = String(data_base64 || '');
  if (!b64 || b64.length > 3500000) return res.status(400).json({ ok: false, error: 'bad data' });
  const buf = Buffer.from(b64, 'base64');
  if (buf.length < 100) return res.status(400).json({ ok: false, error: 'bad data' });
  db.prepare('UPDATE orders SET label_data = ?, label_mime = ? WHERE id = ?').run(b64, mime, id);
  res.json({ ok: true, orderId: id, bytes: buf.length, mime });
});

// === LABEL NORMALIZER BEGIN ===
// Dependency-free PNG decode (8-bit, non-interlaced, color types 0/2/3/4/6)
// on top of zlib — enough for Shippo/EasyPost label PNGs.
function decodePng(buf) {
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a png');
  let pos = 8, width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  let palette = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); bitDepth = data[8]; colorType = data[9]; interlace = data[12]; }
    else if (type === 'PLTE') palette = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error(`unsupported png (bitDepth ${bitDepth}, interlace ${interlace})`);
  const bpp = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!bpp) throw new Error('unsupported png color type ' + colorType);
  if (colorType === 3 && !palette) throw new Error('palette png without PLTE');
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const px = Buffer.alloc(height * stride);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[p++];
    const rowOff = y * stride, prevOff = (y - 1) * stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[p++];
      const a = i >= bpp ? px[rowOff + i - bpp] : 0;
      const b = y > 0 ? px[prevOff + i] : 0;
      const c = (i >= bpp && y > 0) ? px[prevOff + i - bpp] : 0;
      let v;
      switch (filter) {
        case 0: v = x; break;
        case 1: v = x + a; break;
        case 2: v = x + b; break;
        case 3: v = x + ((a + b) >> 1); break;
        case 4: { const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c); v = x + (pa <= pb && pa <= pc ? a : (pb <= pc ? b : c)); break; }
        default: throw new Error('bad png filter ' + filter);
      }
      px[rowOff + i] = v & 255;
    }
  }
  const rgb = Buffer.alloc(width * height * 3);
  for (let i = 0, n = width * height; i < n; i++) {
    let r, g, bl;
    if (colorType === 2) { r = px[i * 3]; g = px[i * 3 + 1]; bl = px[i * 3 + 2]; }
    else if (colorType === 6) { const a = px[i * 4 + 3] / 255; r = px[i * 4] * a + 255 * (1 - a); g = px[i * 4 + 1] * a + 255 * (1 - a); bl = px[i * 4 + 2] * a + 255 * (1 - a); }
    else if (colorType === 0) { r = g = bl = px[i]; }
    else if (colorType === 4) { const a = px[i * 2 + 1] / 255; r = g = bl = px[i * 2] * a + 255 * (1 - a); }
    else { const idx = px[i] * 3; r = palette[idx]; g = palette[idx + 1]; bl = palette[idx + 2]; }
    rgb[i * 3] = r; rgb[i * 3 + 1] = g; rgb[i * 3 + 2] = bl;
  }
  return { width, height, rgb };
}

function cropLabelToContent(img, threshold = 235) {
  const { width, height, rgb } = img;
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      if (rgb[i] < threshold || rgb[i + 1] < threshold || rgb[i + 2] < threshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) throw new Error('blank label image');
  const w = maxX - minX + 1, h = maxY - minY + 1;
  const out = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    rgb.copy(out, y * w * 3, ((minY + y) * width + minX) * 3, ((minY + y) * width + minX + w) * 3);
  }
  return { width: w, height: h, rgb: out };
}

function rotateLabel90cw(img) {
  const { width, height, rgb } = img;
  const out = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const si = (y * width + x) * 3;
      const dx = height - 1 - y, dy = x;
      const di = (dy * height + dx) * 3;
      out[di] = rgb[si]; out[di + 1] = rgb[si + 1]; out[di + 2] = rgb[si + 2];
    }
  }
  return { width: height, height: width, rgb: out };
}

// Single-page PDF, MediaBox exactly 288x432pt (4x6in). The cropped label is
// stretched to fill the page when its ratio is already ~2:3 (a real label);
// otherwise it is fitted and centered so it is never distorted.
function buildLabelPdf(img) {
  const pageW = 288, pageH = 432;
  const ratio = img.height / img.width, target = pageH / pageW;
  let dw = pageW, dh = pageH, dx = 0, dy = 0;
  if (Math.abs(ratio - target) / target > 0.02) {
    const s = Math.min(pageW / img.width, pageH / img.height);
    dw = Math.round(img.width * s * 100) / 100;
    dh = Math.round(img.height * s * 100) / 100;
    dx = Math.round((pageW - dw) * 50) / 100;
    dy = Math.round((pageH - dh) * 50) / 100;
  }
  const imgData = zlib.deflateSync(img.rgb, { level: 6 });
  const content = `q\n${dw} 0 0 ${dh} ${dx} ${dy} cm\n/Im1 Do\nQ\n`;
  let buf = Buffer.from('%PDF-1.4\n', 'latin1');
  const offsets = [0];
  const push = (b) => { buf = Buffer.concat([buf, b]); };
  const obj = (n, body) => {
    offsets[n] = buf.length;
    push(Buffer.from(`${n} 0 obj\n`, 'latin1'));
    push(typeof body === 'string' ? Buffer.from(body, 'latin1') : body);
    push(Buffer.from('\nendobj\n', 'latin1'));
  };
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  obj(3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] /Resources << /XObject << /Im1 4 0 R >> >> /Contents 5 0 R >>`);
  offsets[4] = buf.length;
  push(Buffer.from(`4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${imgData.length} >>\nstream\n`, 'latin1'));
  push(imgData);
  push(Buffer.from('\nendstream\nendobj\n', 'latin1'));
  obj(5, `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}endstream`);
  const xrefAt = buf.length;
  let xref = 'xref\n0 6\n0000000000 65535 f \n';
  for (let n = 1; n <= 5; n++) xref += `${String(offsets[n]).padStart(10, '0')} 00000 n \n`;
  push(Buffer.from(xref + `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF`, 'latin1'));
  return buf;
}

function normalizeLabelImage(buf) {
  let img = cropLabelToContent(decodePng(buf));
  if (img.width > img.height) img = rotateLabel90cw(img); // page scans carry the label sideways
  return buildLabelPdf(img);
}
// === LABEL NORMALIZER END ===

// Fetch a freshly bought provider label image and store its normalized
// print-ready 4x6 PDF. Never fatal: any failure leaves label_url as the
// print source, exactly as before this feature existed.
async function storeNormalizedPrintLabel(orderId, labelUrl) {
  try {
    if (!labelUrl) return false;
    if (/\.pdf($|\?)/i.test(labelUrl)) return false; // provider already returned a PDF; nothing to normalize here
    const r = await fetch(labelUrl, { signal: AbortSignal.timeout(20000) });
    if (!r.ok) return false;
    const buf = Buffer.from(await r.arrayBuffer());
    const pdf = normalizeLabelImage(buf);
    db.prepare('UPDATE orders SET label_data = ?, label_mime = ? WHERE id = ?')
      .run(pdf.toString('base64'), 'application/pdf', Number(orderId));
    console.log(`Print label (normalized 4x6 PDF) stored for order ${orderId}`);
    return true;
  } catch (e) {
    console.warn(`Print label normalize failed for order ${orderId}:`, e.message);
    return false;
  }
}

// Cron sweep for delivered orders (header x-cron-secret, same guard as the
// other cron endpoints): checks tracking on shipped orders not yet marked
// delivered; each delivery flips the status + sends the thank-you/review
// email exactly once (orders.delivered_notified).
app.post('/api/cron/delivery-check', async (req, res) => {
  try {
    const secret = process.env.CRON_SECRET;
    if (!secret) return res.status(503).json({ ok: false, error: 'CRON_SECRET not configured' });
    const a = Buffer.from(req.get('x-cron-secret') || ''), b = Buffer.from(secret);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b))
      return res.status(401).json({ ok: false, error: 'unauthorized' });
    const rows = db.prepare(`SELECT * FROM orders WHERE tracking_number IS NOT NULL AND tracking_number <> ''
      AND delivered_notified = 0 AND status <> 'delivered' ORDER BY id DESC LIMIT 50`).all();
    let delivered = 0;
    for (const o of rows) { if (await refreshOrderDelivery(o)) delivered++; }
    res.json({ ok: true, checked: rows.length, delivered });
  } catch (e) {
    console.error('delivery-check error:', e.message);
    res.status(500).json({ ok: false, error: 'delivery check failed', detail: e.message });
  }
});

app.get('/api/orders/recent', requireAdmin, (req, res) => {
  const rows = db.prepare(`SELECT id, email, items, amount_total, ship_to, tracking_number,
    label_url, (label_data IS NOT NULL AND label_data <> '') AS has_label_data,
    notified, status, fulfillment, shipped_notified, delivered_notified, created_at FROM orders ORDER BY id DESC LIMIT 50`).all();
  res.json(rows.map(r => ({
    ...r,
    has_label_data: undefined,
    // What the admin «Imprimir etiqueta» button opens: the stored print-ready
    // 4x6 PDF when there is one (signed, expiring path), else the provider URL.
    label_print_url: labelPrintPath({ id: r.id, label_url: r.label_url, label_data: r.has_label_data ? '1' : null }),
  })));
});
// ---------- Inventory (for the private admin panel to sync) ----------
app.get('/api/inventory', requireAdmin, (req, res) => {
  res.json(db.prepare('SELECT product_id AS id, qty FROM inventory').all());
});

// ---------- Visit counter (Maria asked 2026-10-10: her own visitor stats) ----------
// The storefront POSTs one beacon per page load; we count distinct visitors
// per Chicago day (hash of IP+UA, raw IPs are never stored; obvious bots out).
// ---------- Visit detail feed (Maria 2026-11-24: "quién entró a la página") ----------
// Beyond the daily counter, each visit/product view is logged as an event so
// the admin panel can show WHO entered: subscriber name+email when the visit
// carries a signed-in session, plus device, browser, approximate city (from
// IP geolocation), referrer host and the products viewed. A visitor's phone
// number is NOT knowable from a web visit and is never claimed here. House
// devices/accounts are excluded (isHouseRequest), same rule as the counter.
const geoCache = new Map(); // ip -> {city, region, country} | null
function parseDevice(ua) {
  const u = String(ua || '');
  let device = 'Otro dispositivo';
  if (/iPad/i.test(u)) device = 'iPad';
  else if (/iPhone/i.test(u)) device = 'iPhone';
  else if (/Android/i.test(u)) device = /Mobile/i.test(u) ? 'Teléfono Android' : 'Tableta Android';
  else if (/Windows/i.test(u)) device = 'Computadora (Windows)';
  else if (/Macintosh|Mac OS X/i.test(u)) device = 'Mac';
  else if (/Linux/i.test(u)) device = 'Computadora (Linux)';
  let browser = '';
  if (/Edg\//i.test(u)) browser = 'Edge';
  else if (/SamsungBrowser/i.test(u)) browser = 'Samsung Internet';
  else if (/Firefox\//i.test(u)) browser = 'Firefox';
  else if (/Chrome\//i.test(u)) browser = 'Chrome';
  else if (/Safari\//i.test(u)) browser = 'Safari';
  return { device, browser };
}
function refHostOf(ref) {
  try { return new URL(String(ref || '')).hostname.replace(/^www\./, '').slice(0, 80); } catch (e) { return ''; }
}
async function geoForIp(ip) {
  if (!ip || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.|::1|fe80:)/i.test(ip)) return null;
  if (geoCache.has(ip)) return geoCache.get(ip);
  let geo = null;
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 1800);
    const r = await fetch('http://ip-api.com/json/' + encodeURIComponent(ip) + '?fields=status,city,regionName,country,hosting,mobile,isp,org', { signal: ctl.signal });
    clearTimeout(timer);
    const j = await r.json();
    if (j && j.status === 'success') geo = { city: j.city || '', region: j.regionName || '', country: j.country || '', hosting: j.hosting ? 1 : 0, mobile: j.mobile ? 1 : 0, isp: j.isp || j.org || '' };
  } catch (e) { /* geo is best-effort only */ }
  if (geoCache.size > 500) geoCache.clear();
  if (geo) geoCache.set(ip, geo); // failures are not cached: next visit retries
  return geo;
}
function visitorOf(req) {
  const ua = String(req.get('user-agent') || '');
  const ip = String(req.get('x-forwarded-for') || req.ip || '').split(',')[0].trim();
  return { ua, ip, visitor: crypto.createHash('sha256').update(ip + '|' + ua).digest('hex').slice(0, 24) };
}
function logVisitEvent(req, ev) {
  try {
    if (isHouseRequest(req)) return; // house devices/accounts never appear
    const u = accountUser(req);
    const { device, browser } = parseDevice(ev.ua);
    db.prepare(`INSERT INTO visit_events (day, visitor, user_email, user_name, kind, path, product_id, product_title, referrer, device, browser, city, region, country, hosting, isp)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      ev.day, ev.visitor, u ? u.email : null, u ? (u.name || '') : null,
      ev.kind || 'visit', ev.path || null, ev.productId || null, ev.productTitle || null,
      ev.referrer || null, device, browser,
      ev.geo ? (ev.geo.city || null) : null, ev.geo ? (ev.geo.region || null) : null, ev.geo ? (ev.geo.country || null) : null,
      ev.geo ? (ev.geo.hosting ? 1 : 0) : null, ev.geo ? (ev.geo.isp || null) : null);
  } catch (e) { console.error('visit event log failed:', e.message); }
}
app.post('/api/visit', async (req, res) => {
  try {
    const ua = String(req.get('user-agent') || '');
    if (!/bot|crawler|spider|headless|lighthouse/i.test(ua)) {
      const { ip, visitor } = visitorOf(req);
      const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
      db.prepare('INSERT OR IGNORE INTO visits (day, visitor) VALUES (?, ?)').run(day, visitor);
      const geo = await geoForIp(ip);
      const body = req.body || {};
      logVisitEvent(req, { ua, day, visitor, kind: 'visit',
        path: String(body.path || '').slice(0, 200), referrer: refHostOf(body.ref), geo });
      try { db.prepare("DELETE FROM visit_events WHERE day < date('now', '-90 days')").run(); } catch (e) {}
    }
  } catch (e) { console.error('visit log failed:', e.message); }
  res.status(204).end();
});

// Maria 2026-12-01: dwell-time + human-interaction signals for the activity
// feed. The storefront sends a heartbeat every ~20s while the tab is visible
// and a one-time interact beacon on the first scroll/tap/click/keypress.
// Servers and link-checkers never send either, so a visitor with heartbeats
// or an interaction is a person; time inside = last event - first event.
app.post('/api/visit/heartbeat', (req, res) => {
  try {
    const ua = String(req.get('user-agent') || '');
    if (!/bot|crawler|spider|headless|lighthouse/i.test(ua)) {
      const { ip, visitor } = visitorOf(req);
      const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
      logVisitEvent(req, { ua, day, visitor, kind: 'heartbeat',
        path: String((req.body || {}).path || '').slice(0, 200), geo: geoCache.get(ip) || null });
    }
  } catch (e) {}
  res.status(204).end();
});
app.post('/api/visit/interact', (req, res) => {
  try {
    const ua = String(req.get('user-agent') || '');
    if (!/bot|crawler|spider|headless|lighthouse/i.test(ua)) {
      const { ip, visitor } = visitorOf(req);
      const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
      logVisitEvent(req, { ua, day, visitor, kind: 'interact',
        path: String((req.body || {}).path || '').slice(0, 200), geo: geoCache.get(ip) || null });
    }
  } catch (e) {}
  res.status(204).end();
});
// Maria 2026-10-11: product view tracking for the admin "Más vistos" list.
// Fire-and-forget from the storefront when a product is viewed.
app.post('/api/views', (req, res) => {
  try {
    const id = String((req.body && req.body.id) || '').slice(0, 64);
    if (!id) return res.json({ ok: false });
    if (isHouseRequest(req)) return res.json({ ok: true }); // marked devices never count or appear
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
    db.prepare(`INSERT INTO product_views (product_id, day, views) VALUES (?, ?, 1)
      ON CONFLICT(product_id, day) DO UPDATE SET views = views + 1`).run(id, day);
    // Detail feed: which visitor (and subscriber, if signed in) viewed it.
    try {
      const { ua, ip, visitor } = visitorOf(req);
      if (!/bot|crawler|spider|headless|lighthouse/i.test(ua)) {
        let title = '';
        try { const p = CATALOG.find(x => String(x.id || x.itemId) === id); if (p) title = p.title || p.name || ''; } catch (e) {}
        logVisitEvent(req, { ua, day, visitor, kind: 'product', productId: id, productTitle: title,
          geo: geoCache.get(ip) || null });
      }
    } catch (e) {}
    res.json({ ok: true });
  } catch (e) { res.json({ ok: false }); }
});

// ===== CUENTAS: sales ledger (Maria pone el costo; el sistema saca la ganancia) =====
function saleNum(v){ const n = Number(v); return isFinite(n) ? n : 0; }
function saleRowOut(r){ if(!r) return r; const o = Object.assign({}, r); o.ganancia = (r.costo_par == null || r.neto_antes_costo == null) ? null : Math.round((r.neto_antes_costo - r.costo_par) * 100) / 100; return o; }
function upsertSale(s){
  if(!s || !s.pedido) return false;
  db.prepare(`INSERT INTO sales_ledger (pedido,fecha,plataforma,articulo,talla,precio,envio_cobrado,descuento,impuesto,comision,ad_fee,etiqueta,ajuste,neto_antes_costo,costo_par,nota,bruto)
    VALUES (@pedido,@fecha,@plataforma,@articulo,@talla,@precio,@envio,@descuento,@impuesto,@comision,@ad_fee,@etiqueta,@ajuste,@neto,@costo,@nota,@bruto)
    ON CONFLICT(pedido) DO UPDATE SET fecha=excluded.fecha, plataforma=excluded.plataforma, articulo=excluded.articulo, talla=excluded.talla,
      precio=excluded.precio, envio_cobrado=excluded.envio_cobrado, descuento=excluded.descuento, impuesto=excluded.impuesto,
      comision=excluded.comision, ad_fee=excluded.ad_fee, etiqueta=excluded.etiqueta, ajuste=excluded.ajuste,
      neto_antes_costo=excluded.neto_antes_costo, costo_par=COALESCE(excluded.costo_par, sales_ledger.costo_par), nota=excluded.nota, bruto=excluded.bruto, updated_at=datetime('now')`)
    .run({ pedido: String(s.pedido), fecha: s.fecha || null, plataforma: s.plataforma || 'eBay',
      articulo: s.articulo || '', talla: s.talla || '', precio: saleNum(s.precio),
      envio: saleNum(s.envio_cobrado_comprador != null ? s.envio_cobrado_comprador : s.envio_cobrado),
      descuento: saleNum(s.descuento_cupon != null ? s.descuento_cupon : s.descuento),
      impuesto: saleNum(s.impuesto), comision: saleNum(s.comision_transaccion != null ? s.comision_transaccion : s.comision),
      ad_fee: saleNum(s.ad_fee), etiqueta: saleNum(s.etiqueta),
      ajuste: saleNum(s.ajuste_pago_insuficiente != null ? s.ajuste_pago_insuficiente : s.ajuste),
      neto: (s.neto_antes_costo == null ? null : saleNum(s.neto_antes_costo)),
      costo: (s.costo_par == null ? null : saleNum(s.costo_par)), nota: s.nota || '',
      bruto: (s.bruto != null ? saleNum(s.bruto) : Math.round((saleNum(s.precio)
        - saleNum(s.descuento_cupon != null ? s.descuento_cupon : s.descuento)
        + saleNum(s.envio_cobrado_comprador != null ? s.envio_cobrado_comprador : s.envio_cobrado)
        + saleNum(s.impuesto)) * 100) / 100) });
  return true;
}
async function syncStoreOrders(){
  try{
    const paid = db.prepare("SELECT * FROM orders WHERE status IN ('paid','delivered')").all();
    for(const o of paid){
      const pid = 'TIENDA-' + o.id;
      if (db.prepare('SELECT 1 FROM sales_ledger WHERE pedido = ?').get(pid)) continue;
      let fee = 0, feeOk = false;
      try{
        const st = process.env.STRIPE_SECRET_KEY ? stripe() : null;
        if (st && o.stripe_session){
          const sess = await st.checkout.sessions.retrieve(o.stripe_session);
          if (sess && sess.payment_intent){
            const pi = await st.paymentIntents.retrieve(sess.payment_intent, { expand: ['latest_charge.balance_transaction'] });
            const bt = pi && pi.latest_charge && pi.latest_charge.balance_transaction;
            if (bt && bt.fee != null){ fee = bt.fee / 100; feeOk = true; }
          }
        }
      }catch(e){}
      let items = []; try{ items = JSON.parse(o.items || '[]'); }catch(e){}
      const titles = items.map(it => orderItemTitle(it) + (Number(it.qty) > 1 ? ' x' + it.qty : '')).join(' + ');
      const total = (o.amount_total || 0) / 100;
      db.prepare("INSERT OR IGNORE INTO sales_ledger (pedido,fecha,plataforma,articulo,talla,precio,comision,neto_antes_costo,costo_par,nota) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .run(pid, String(o.created_at || '').slice(0, 10), 'Tienda', titles || 'Venta de la tienda', '', total, fee, Math.round((total - fee) * 100) / 100, 25,
          feeOk ? 'Venta de la tienda directa. Neto = total cobrado - comision de Stripe. La etiqueta de envio no esta incluida en este neto.' : 'Venta de la tienda directa. Comision de Stripe no verificada; neto = total cobrado.');
    }
  }catch(e){}
}
app.get('/api/admin/sales', requireAdmin, async (req, res) => {
  await syncStoreOrders();
  const rows = db.prepare('SELECT * FROM sales_ledger ORDER BY fecha DESC, id DESC LIMIT 5000').all().map(saleRowOut);
  const AGGCOLS = `COUNT(*) n, COALESCE(SUM(precio),0) bruto, COALESCE(SUM(neto_antes_costo),0) neto,
    COALESCE(SUM(CASE WHEN costo_par IS NOT NULL THEN neto_antes_costo - costo_par END),0) ganancia,
    COALESCE(SUM(CASE WHEN costo_par IS NULL THEN 1 ELSE 0 END),0) sin_costo,
    COALESCE(SUM(CASE WHEN costo_par IS NOT NULL THEN 1 ELSE 0 END),0) con_costo,
    COALESCE(SUM(CASE WHEN costo_par IS NULL THEN neto_antes_costo END),0) neto_sin_costo`;
  const agg = (where) => db.prepare(`SELECT ${AGGCOLS} FROM sales_ledger ${where}`).get();
  const r2avg = x => Math.round((x + Number.EPSILON) * 100) / 100;
  // Fechas calendario en hora de Chicago (las ventas guardan su fecha local YYYY-MM-DD)
  const cp = (() => { try { const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' }).formatToParts(new Date()); const o = {}; for (const x of p) o[x.type] = x.value; return o; } catch (e) { return null; } })();
  let periods = null, by_platform_period = null, by_day = null, by_month = null, month = null, promedios = null, top = null;
  if (cp && cp.year) {
    const todayStr = cp.year + '-' + cp.month + '-' + cp.day;
    const base = new Date(Date.UTC(+cp.year, +cp.month - 1, +cp.day));
    const fmtD = (dt) => dt.toISOString().slice(0, 10);
    const dowMap = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
    const monday = new Date(base); monday.setUTCDate(base.getUTCDate() - (dowMap[cp.weekday] != null ? dowMap[cp.weekday] : 0));
    const sunday = new Date(monday); sunday.setUTCDate(monday.getUTCDate() + 6);
    const monthStr = todayStr.slice(0, 7), yearStr = todayStr.slice(0, 4);
    const d30 = new Date(base); d30.setUTCDate(base.getUTCDate() - 29);
    const PW = {
      hoy: `WHERE fecha = '${todayStr}'`,
      semana: `WHERE fecha BETWEEN '${fmtD(monday)}' AND '${fmtD(sunday)}'`,
      mes: `WHERE substr(fecha,1,7) = '${monthStr}'`,
      anio: `WHERE substr(fecha,1,4) = '${yearStr}'`,
      todo: ''
    };
    periods = { hoy: agg(PW.hoy), semana: agg(PW.semana), mes: agg(PW.mes), anio: agg(PW.anio), todo: agg('') };
    month = periods.mes;
    const platMap = {};
    for (const k of Object.keys(PW)) {
      for (const r of db.prepare(`SELECT plataforma, ${AGGCOLS} FROM sales_ledger ${PW[k]} GROUP BY plataforma`).all()) {
        if (!platMap[r.plataforma]) platMap[r.plataforma] = { plataforma: r.plataforma };
        platMap[r.plataforma][k] = { n: r.n, bruto: r.bruto, neto: r.neto, ganancia: r.ganancia, sin_costo: r.sin_costo };
      }
    }
    by_platform_period = Object.values(platMap).sort((a, b) => ((b.todo || {}).n || 0) - ((a.todo || {}).n || 0));
    const groupPlat = (rowsG) => {
      const map = {};
      for (const r of rowsG) {
        if (!map[r.k]) map[r.k] = { n: 0, bruto: 0, neto: 0, ganancia: 0, plataformas: [] };
        map[r.k].n += r.n; map[r.k].bruto += r.bruto; map[r.k].neto += r.neto; map[r.k].ganancia += r.ganancia;
        map[r.k].plataformas.push({ plataforma: r.plataforma, n: r.n, bruto: r.bruto, neto: r.neto, ganancia: r.ganancia });
      }
      return Object.keys(map).sort().reverse().map(k => Object.assign({ key: k }, map[k]));
    };
    by_day = groupPlat(db.prepare(`SELECT fecha AS k, plataforma, ${AGGCOLS} FROM sales_ledger WHERE fecha >= '${fmtD(d30)}' GROUP BY fecha, plataforma ORDER BY fecha DESC`).all())
      .map(d => ({ fecha: d.key, n: d.n, bruto: d.bruto, neto: d.neto, ganancia: d.ganancia, plataformas: d.plataformas }));
    const dimOf = (k) => { const p = String(k).split('-').map(Number); return new Date(Date.UTC(p[0], p[1], 0)).getUTCDate(); };
    const firstRowM = db.prepare("SELECT MIN(fecha) AS f FROM sales_ledger WHERE fecha IS NOT NULL AND fecha <> ''").get();
    const firstFechaM = firstRowM && firstRowM.f ? String(firstRowM.f) : null;
    const firstMesKey = firstFechaM ? firstFechaM.slice(0, 7) : null;
    const diasDeMes = (k) => {
      if (k === monthStr) return Math.max(1, Number(cp.day) || 1); // mes en curso: dias transcurridos
      if (firstMesKey && k === firstMesKey) return Math.max(1, dimOf(k) - Number(firstFechaM.slice(8, 10)) + 1); // primer mes: desde la primera venta
      return dimOf(k);
    };
    by_month = groupPlat(db.prepare(`SELECT substr(fecha,1,7) AS k, plataforma, ${AGGCOLS} FROM sales_ledger GROUP BY substr(fecha,1,7), plataforma ORDER BY k DESC`).all())
      .map(d => { const dias = diasDeMes(d.key); return { mes: d.key, n: d.n, bruto: d.bruto, neto: d.neto, ganancia: d.ganancia, plataformas: d.plataformas, dias, ventas_dia: dias > 0 ? r2avg(d.n / dias) : 0, neto_dia: dias > 0 ? r2avg(d.neto / dias) : 0, ticket: d.n ? r2avg(d.neto / d.n) : 0 }; });
    // Promedios sobre el periodo REAL de actividad: primera venta registrada -> hoy
    if (periods.todo && periods.todo.n > 0) {
      const first = db.prepare("SELECT MIN(fecha) AS f FROM sales_ledger WHERE fecha IS NOT NULL AND fecha <> ''").get();
      if (first && first.f) {
        const fp = String(first.f).split('-').map(Number);
        const firstDate = new Date(Date.UTC(fp[0], fp[1] - 1, fp[2]));
        const dias = Math.round((base - firstDate) / 86400000) + 1;
        const tot = periods.todo, mesA = periods.mes, diasMes = +cp.day;
        if (dias > 0) {
          promedios = {
            desde: first.f, hasta: todayStr, dias, n: tot.n, neto: tot.neto,
            ventas_dia: r2avg(tot.n / dias), neto_dia: r2avg(tot.neto / dias),
            ventas_semana: r2avg(tot.n / (dias / 7)), neto_semana: r2avg(tot.neto / (dias / 7)),
            ventas_mes: r2avg(tot.n / (dias / 30.44)), neto_mes: r2avg(tot.neto / (dias / 30.44)),
            ticket: r2avg(tot.neto / tot.n),
            mes_actual: { n: mesA.n, neto: mesA.neto, dias: diasMes, ventas_dia: r2avg(mesA.n / diasMes), neto_dia: r2avg(mesA.neto / diasMes) }
          };
        }
      }
    }
    // Top — records del negocio: mejor dia (ventas y $), mejor semana (lun-dom), mejor mes (total y ritmo)
    const dayAgg = db.prepare("SELECT fecha AS f, COUNT(*) AS n, COALESCE(SUM(neto_antes_costo),0) AS neto FROM sales_ledger WHERE fecha IS NOT NULL AND fecha <> '' GROUP BY fecha ORDER BY fecha").all();
    if (dayAgg.length) {
      const diaOut = (d) => ({ fecha: d.f, n: d.n, neto: r2avg(d.neto), ticket: d.n ? r2avg(d.neto / d.n) : 0 });
      const byNV = [...dayAgg].sort((a, b) => b.n - a.n || b.neto - a.neto || (a.f < b.f ? 1 : -1))[0];
      const byNM = [...dayAgg].sort((a, b) => b.neto - a.neto || b.n - a.n || (a.f < b.f ? 1 : -1))[0];
      const wkMap = {};
      for (const d of dayAgg) {
        const p = String(d.f).split('-').map(Number);
        const dt = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
        dt.setUTCDate(dt.getUTCDate() - ((dt.getUTCDay() + 6) % 7));
        const k = fmtD(dt);
        if (!wkMap[k]) wkMap[k] = { desde: k, n: 0, neto: 0 };
        wkMap[k].n += d.n; wkMap[k].neto += d.neto;
      }
      const wkArr = Object.values(wkMap).map(w => {
        const p = w.desde.split('-').map(Number);
        const fin = new Date(Date.UTC(p[0], p[1] - 1, p[2])); fin.setUTCDate(fin.getUTCDate() + 6);
        return { desde: w.desde, hasta: fmtD(fin), n: w.n, neto: r2avg(w.neto), ventas_dia: r2avg(w.n / 7), neto_dia: r2avg(w.neto / 7) };
      });
      const bestWk = wkArr.sort((a, b) => b.n - a.n || b.neto - a.neto || (a.desde < b.desde ? 1 : -1))[0] || null;
      const bmArr = (by_month || []).filter(m => m.n > 0);
      const mesOut = (m) => m ? { mes: m.mes, n: m.n, neto: r2avg(m.neto), dias: m.dias, ventas_dia: m.ventas_dia, neto_dia: m.neto_dia, ticket: m.ticket, en_curso: m.mes === monthStr } : null;
      const bestMes = bmArr.length ? [...bmArr].sort((a, b) => b.n - a.n || b.neto - a.neto)[0] : null;
      const bestRitmo = bmArr.length ? [...bmArr].sort((a, b) => b.ventas_dia - a.ventas_dia || b.n - a.n || b.neto - a.neto)[0] : null;
      top = {
        dia_ventas: diaOut(byNV),
        dia_dinero: diaOut(byNM),
        semana: bestWk,
        mes: mesOut(bestMes),
        ritmo: (bestRitmo && bestMes && bestRitmo.mes !== bestMes.mes) ? mesOut(bestRitmo) : null
      };
    }
  }
  if (!month) month = agg("WHERE substr(fecha,1,7) = strftime('%Y-%m','now','localtime')");
  const by_platform = db.prepare(`SELECT plataforma, ${AGGCOLS} FROM sales_ledger GROUP BY plataforma ORDER BY n DESC`).all()
    .map(r => ({ ...r, ticket: r.n ? r2avg(r.neto / r.n) : 0 }));
  // Bruto recogido (Maria 2026-12-06): lo que pagaron los compradores en
  // total. Usa la columna bruto del ingest; si una fila no la trae, se
  // calcula de sus componentes (precio - descuento + envio + impuesto).
  // OJO: el "bruto" de AGGCOLS es otra cosa (SUM(precio) para periodos) y
  // NO se toca, para no mover ningun numero existente.
  const BRUTOEXPR = `COALESCE(bruto, COALESCE(precio,0) - COALESCE(descuento,0) + COALESCE(envio_cobrado,0) + COALESCE(impuesto,0))`;
  const totalAgg = agg('');
  totalAgg.recogido = r2avg(db.prepare(`SELECT COALESCE(SUM(${BRUTOEXPR}),0) r FROM sales_ledger`).get().r);
  const recByPlat = {};
  for (const r of db.prepare(`SELECT plataforma, COALESCE(SUM(${BRUTOEXPR}),0) r FROM sales_ledger GROUP BY plataforma`).all()) recByPlat[r.plataforma] = r2avg(r.r);
  for (const p of by_platform) p.recogido = recByPlat[p.plataforma] || 0;
  res.json({ rows, total: totalAgg, month, by_platform, periods, by_platform_period, by_day, by_month, promedios, top });
});
app.patch('/api/admin/sales/:id/cost', requireAdmin, (req, res) => {
  const c = req.body ? req.body.costo_par : undefined;
  const val = (c === null || c === '' || c === undefined) ? null : Number(c);
  if (val !== null && (!isFinite(val) || val < 0)) return res.status(400).json({ error: 'costo invalido' });
  const info = db.prepare("UPDATE sales_ledger SET costo_par = ?, updated_at = datetime('now') WHERE id = ?").run(val, req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'venta no encontrada' });
  res.json(saleRowOut(db.prepare('SELECT * FROM sales_ledger WHERE id = ?').get(req.params.id)));
});
app.post('/api/admin/sales/manual', requireAdmin, (req, res) => {
  const b = req.body || {};
  const precio = Number(b.precio);
  if (!b.articulo || !isFinite(precio) || precio <= 0) return res.status(400).json({ error: 'Falta el articulo o el precio' });
  const costo = (b.costo_par === null || b.costo_par === '' || b.costo_par === undefined) ? null : Number(b.costo_par);
  if (costo !== null && (!isFinite(costo) || costo < 0)) return res.status(400).json({ error: 'costo invalido' });
  const fecha = /^\d{4}-\d{2}-\d{2}$/.test(String(b.fecha || '')) ? String(b.fecha) : new Date().toISOString().slice(0, 10);
  const metodo = ['Efectivo', 'Venmo', 'Cash App', 'Tarjeta', 'Otro'].includes(b.metodo) ? b.metodo : 'Efectivo';
  const pedido = 'PERSONA-' + Date.now();
  const nota = 'Venta en persona. Pago: ' + metodo + (b.nota ? '. ' + String(b.nota).slice(0, 200) : '');
  db.prepare("INSERT INTO sales_ledger (pedido,fecha,plataforma,articulo,talla,precio,neto_antes_costo,costo_par,nota) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(pedido, fecha, 'En persona', String(b.articulo).slice(0, 200), String(b.talla || '').slice(0, 40), precio, precio, costo, nota);
  res.json(saleRowOut(db.prepare('SELECT * FROM sales_ledger WHERE pedido = ?').get(pedido)));
});
app.delete('/api/admin/sales/:id', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM sales_ledger WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'venta no encontrada' });
  if (!String(row.pedido).startsWith('PERSONA-')) return res.status(400).json({ error: 'Solo se pueden borrar ventas en persona agregadas a mano' });
  db.prepare('DELETE FROM sales_ledger WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});
app.post('/api/cron/sales-ingest', (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret) return res.status(503).json({ ok: false, error: 'CRON_SECRET not configured' });
  const a = Buffer.from(req.get('x-cron-secret') || ''), b = Buffer.from(secret);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ ok: false, error: 'unauthorized' });
  const list = Array.isArray(req.body) ? req.body : (req.body && req.body.ventas) || [];
  let n = 0; for (const s of list) { if (upsertSale(s)) n++; }
  const total = db.prepare('SELECT COUNT(*) n FROM sales_ledger').get().n;
  res.json({ ok: true, upserted: n, total });
});
// ===== CUENTAS: foto de saldos en apps (Maria 2026-12-21) =====
// Snapshot del dinero dentro de cada plataforma (disponible / pendiente /
// total), leido en vivo de cada app y subido por push_balances.py. Se guarda
// como blob JSON en settings (key 'app_balances'), igual que el resto del
// estado respaldado a R2. El ingest REEMPLAZA la foto completa: repetir el
// mismo push deja el mismo estado (idempotente).
app.post('/api/cron/balances-ingest', (req, res) => {
  if (!cronAuthorized(req)) {
    const secret = process.env.CRON_SECRET;
    if (!secret) return res.status(503).json({ ok: false, error: 'CRON_SECRET not configured' });
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }
  const b = req.body || {};
  const appsIn = Array.isArray(b.apps) ? b.apps : [];
  const num = (v) => { const n = Number(v); return isFinite(n) ? Math.round(n * 100) / 100 : null; };
  const apps = [];
  for (const a of appsIn) {
    if (!a || !a.plataforma) continue;
    const disponible = num(a.disponible), pendiente = num(a.pendiente);
    let total = num(a.total);
    if (total === null && (disponible !== null || pendiente !== null)) total = Math.round(((disponible || 0) + (pendiente || 0)) * 100) / 100;
    apps.push({ plataforma: String(a.plataforma).slice(0, 60), disponible, pendiente, total });
  }
  const sum = (k) => Math.round(apps.reduce((acc, a) => acc + (a[k] || 0), 0) * 100) / 100;
  const totalsIn = (b.totals && typeof b.totals === 'object') ? b.totals : {};
  const snap = {
    captured_at: b.captured_at ? String(b.captured_at).slice(0, 40) : null,
    captured_label: b.captured_label ? String(b.captured_label).slice(0, 120) : null,
    apps,
    totals: {
      disponible: num(totalsIn.disponible) !== null ? num(totalsIn.disponible) : sum('disponible'),
      pendiente: num(totalsIn.pendiente) !== null ? num(totalsIn.pendiente) : sum('pendiente'),
      total: num(totalsIn.total) !== null ? num(totalsIn.total) : sum('total')
    },
    updated_at: new Date().toISOString()
  };
  db.prepare(`INSERT INTO settings (key, value) VALUES ('app_balances', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(JSON.stringify(snap));
  res.json({ ok: true, apps: apps.length, captured_at: snap.captured_at, totals: snap.totals });
});
app.get('/api/admin/balances', requireAdmin, (req, res) => {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'app_balances'").get();
  if (!row || !row.value) return res.json({ captured_at: null, captured_label: null, apps: [], totals: null });
  try { return res.json(JSON.parse(row.value)); }
  catch (e) { return res.json({ captured_at: null, captured_label: null, apps: [], totals: null }); }
});
// Pricing settings (Maria 2026-12-25): % por app (sobre el precio vivo de eBay)
// y ajuste % por marca, editables desde el panel /cuentas (pestaña Precios).
// Se guardan como blob JSON en settings (key 'pricing_settings'); las corridas
// de publicación/sincronización los leen por /api/cron/pricing-settings.
function readPricingSettings() {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'pricing_settings'").get();
  if (!row || !row.value) return { apps: null, brands: null, updated_at: null };
  try { return JSON.parse(row.value); }
  catch (e) { return { apps: null, brands: null, updated_at: null }; }
}
app.get('/api/admin/pricing-settings', requireAdmin, (req, res) => {
  return res.json(readPricingSettings());
});
app.post('/api/admin/pricing-settings', requireAdmin, (req, res) => {
  const b = req.body || {};
  const clean = (o) => {
    const out = {};
    if (o && typeof o === 'object') {
      for (const k of Object.keys(o).slice(0, 80)) {
        const v = Number(o[k]);
        if (isFinite(v) && v >= -90 && v <= 300) out[String(k).slice(0, 60)] = Math.round(v * 100) / 100;
      }
    }
    return out;
  };
  const snap = { apps: clean(b.apps), brands: clean(b.brands), updated_at: new Date().toISOString() };
  db.prepare(`INSERT INTO settings (key, value) VALUES ('pricing_settings', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(JSON.stringify(snap));
  res.json({ ok: true, updated_at: snap.updated_at });
});
app.get('/api/cron/pricing-settings', (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret) return res.status(503).json({ ok: false, error: 'CRON_SECRET not configured' });
  const a = Buffer.from(req.get('x-cron-secret') || ''), b = Buffer.from(secret);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ ok: false, error: 'unauthorized' });
  return res.json(readPricingSettings());
});
// ===== EXPANSIÓN: canal de órdenes de Maria desde la pestaña Expansión (2026-12-29) =====
// Estado compartido (estado por mercado + pasos marcados) como blob JSON en
// settings (key 'expansion_state'), respaldado a R2 como el resto del estado.
// La cola de órdenes vive en expansion_actions: Maria las crea desde el panel
// (requireAdmin, mismo token del panel); el cron de Lucas las lee y marca
// entregadas con el CRON_SECRET (requireAdminOrCron). «done» lo marca Lucas
// cuando la orden quedó completada de verdad.
db.exec(`CREATE TABLE IF NOT EXISTS expansion_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  market TEXT NOT NULL DEFAULT '',
  step TEXT,
  note TEXT,
  ts TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  delivered_at TEXT,
  done_at TEXT
)`);
function readExpansionState() {
  const s = getSetting('expansion_state', null);
  const out = { status: {}, steps: {} };
  if (s && typeof s === 'object') {
    if (s.status && typeof s.status === 'object' && !Array.isArray(s.status)) out.status = s.status;
    if (s.steps && typeof s.steps === 'object' && !Array.isArray(s.steps)) out.steps = s.steps;
  }
  return out;
}
app.get('/api/expansion/state', requireAdmin, (req, res) => {
  res.json({ ok: true, state: readExpansionState() });
});
app.post('/api/expansion/state', requireAdmin, (req, res) => {
  const b = req.body || {};
  const cur = readExpansionState();
  // Merge simple: por mercado (status) y por mercado + paso (steps).
  if (b.status && typeof b.status === 'object') {
    for (const k of Object.keys(b.status).slice(0, 60)) {
      const key = String(k).slice(0, 40);
      const v = String(b.status[k] || '').slice(0, 20);
      if (v) cur.status[key] = v; else delete cur.status[key];
    }
  }
  if (b.steps && typeof b.steps === 'object') {
    for (const mid of Object.keys(b.steps).slice(0, 60)) {
      const stepsIn = b.steps[mid];
      if (!stepsIn || typeof stepsIn !== 'object') continue;
      const key = String(mid).slice(0, 40);
      cur.steps[key] = cur.steps[key] || {};
      for (const idx of Object.keys(stepsIn).slice(0, 60)) {
        const ikey = String(idx).slice(0, 8);
        if (stepsIn[idx]) cur.steps[key][ikey] = true; else delete cur.steps[key][ikey];
      }
      if (!Object.keys(cur.steps[key]).length) delete cur.steps[key];
    }
  }
  setSetting('expansion_state', cur);
  res.json({ ok: true, state: cur });
});
app.post('/api/expansion/action', requireAdmin, (req, res) => {
  const b = req.body || {};
  const market = String(b.market || '').slice(0, 80).trim();
  const step = b.step == null ? null : (String(b.step).slice(0, 300).trim() || null);
  const note = b.note == null ? null : (String(b.note).slice(0, 1000).trim() || null);
  if (!market && !note) return res.status(400).json({ error: 'Falta el mercado o la nota' });
  const ts = b.ts ? String(b.ts).slice(0, 40) : new Date().toISOString();
  const r = db.prepare('INSERT INTO expansion_actions (market, step, note, ts) VALUES (?, ?, ?, ?)')
    .run(market, step, note, ts);
  res.json({ ok: true, id: Number(r.lastInsertRowid) });
});
const expansionActionOut = (r) => r && ({
  id: r.id, market: r.market, step: r.step, note: r.note, ts: r.ts,
  status: r.status, created_at: r.created_at, delivered_at: r.delivered_at, done_at: r.done_at
});
function requireAdminOrCron(req, res, next) {
  if (cronAuthorized(req)) return next();
  return requireAdmin(req, res, next);
}
app.get('/api/expansion/actions', requireAdminOrCron, (req, res) => {
  const st = String(req.query.status || 'pending').slice(0, 20);
  const rows = st === 'all'
    ? db.prepare('SELECT * FROM expansion_actions ORDER BY id ASC LIMIT 500').all()
    : db.prepare('SELECT * FROM expansion_actions WHERE status = ? ORDER BY id ASC LIMIT 500').all(st);
  res.json({ ok: true, actions: rows.map(expansionActionOut) });
});
app.post('/api/expansion/actions/:id/delivered', requireAdminOrCron, (req, res) => {
  const row = db.prepare('SELECT * FROM expansion_actions WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'orden no encontrada' });
  if (row.status === 'pending') {
    db.prepare("UPDATE expansion_actions SET status = 'delivered', delivered_at = datetime('now') WHERE id = ?").run(req.params.id);
  }
  res.json({ ok: true, action: expansionActionOut(db.prepare('SELECT * FROM expansion_actions WHERE id = ?').get(req.params.id)) });
});
app.post('/api/expansion/actions/:id/done', requireAdminOrCron, (req, res) => {
  const row = db.prepare('SELECT * FROM expansion_actions WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'orden no encontrada' });
  db.prepare("UPDATE expansion_actions SET status = 'done', done_at = datetime('now') WHERE id = ?").run(req.params.id);
  res.json({ ok: true, action: expansionActionOut(db.prepare('SELECT * FROM expansion_actions WHERE id = ?').get(req.params.id)) });
});
// Backfill for an order whose row was lost (Order #1, 2026-12-17: inserted and
// notified, then lost around the 00:13 redeploy). Cron-secret guarded like
// sales-ingest; INSERT OR IGNORE by stripe_session, never overwrites a row.
app.post('/api/cron/orders-import', (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret) return res.status(503).json({ ok: false, error: 'CRON_SECRET not configured' });
  const a = Buffer.from(req.get('x-cron-secret') || ''), b = Buffer.from(secret);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ ok: false, error: 'unauthorized' });
  const list = (req.body && req.body.orders) || [];
  let n = 0;
  const ins = db.prepare(`INSERT OR IGNORE INTO orders
    (stripe_session, email, items, amount_total, ship_to, status, fulfillment, ship_charged_cents,
     gift_wrap, gift_message, tracking_number, label_url, notified, shipped_notified, created_at)
    VALUES (?, ?, ?, ?, ?, 'paid', ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))`);
  for (const o of list) {
    if (!o || !o.stripe_session || !Array.isArray(o.items)) continue;
    const r = ins.run(String(o.stripe_session), String(o.email || ''),
      JSON.stringify(o.items), Number(o.amount_total) || 0,
      JSON.stringify(o.ship_to || {}), String(o.fulfillment || 'shipping'),
      Number(o.ship_charged_cents) || 0, o.gift_wrap ? 1 : 0, String(o.gift_message || ''),
      String(o.tracking_number || ''), String(o.label_url || ''),
      o.notified ? 1 : 0, o.shipped_notified ? 1 : 0, o.created_at || null);
    n += r.changes;
  }
  res.json({ ok: true, inserted: n });
});
app.post('/api/cron/sales-delete', (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret) return res.status(503).json({ ok: false, error: 'CRON_SECRET not configured' });
  const a = Buffer.from(req.get('x-cron-secret') || ''), b = Buffer.from(secret);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ ok: false, error: 'unauthorized' });
  const list = (req.body && req.body.pedidos) || [];
  let n = 0;
  const del = db.prepare('DELETE FROM sales_ledger WHERE pedido = ?');
  for (const p of list) { n += del.run(String(p)).changes; }
  const total = db.prepare('SELECT COUNT(*) n FROM sales_ledger').get().n;
  res.json({ ok: true, deleted: n, total });
});
app.get('/api/cron/sales-summary', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret) return res.status(503).json({ ok: false, error: 'CRON_SECRET not configured' });
  const a = Buffer.from(req.get('x-cron-secret') || ''), b = Buffer.from(secret);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ ok: false, error: 'unauthorized' });
  await syncStoreOrders();
  const by = db.prepare("SELECT plataforma, COUNT(*) n, COALESCE(SUM(neto_antes_costo),0) neto, COALESCE(SUM(CASE WHEN costo_par IS NULL THEN 1 ELSE 0 END),0) sin_costo, COALESCE(SUM(COALESCE(bruto, COALESCE(precio,0) - COALESCE(descuento,0) + COALESCE(envio_cobrado,0) + COALESCE(impuesto,0))),0) recogido FROM sales_ledger GROUP BY plataforma ORDER BY n DESC").all();
  res.json({ ok: true, by });
});
app.get('/api/cron/sales-rows', (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret) return res.status(503).json({ ok: false, error: 'CRON_SECRET not configured' });
  const a = Buffer.from(req.get('x-cron-secret') || ''), b = Buffer.from(secret);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ ok: false, error: 'unauthorized' });
  const plataforma = String(req.query.plataforma || '').slice(0, 80);
  const rows = plataforma
    ? db.prepare('SELECT id,pedido,fecha,plataforma,articulo,talla,precio,bruto,neto_antes_costo,costo_par,nota,updated_at FROM sales_ledger WHERE plataforma = ? ORDER BY fecha, id').all(plataforma)
    : db.prepare('SELECT id,pedido,fecha,plataforma,articulo,talla,precio,bruto,neto_antes_costo,costo_par,nota,updated_at FROM sales_ledger ORDER BY fecha, id LIMIT 600').all();
  res.json({ ok: true, rows });
});
// Maria 2026-12-14: costo promedio $25 a TODO. Lista las ventas sin costo y,
// con {fix:true}, les pone costo_par=25 (y neto estimado = precio si falta).
app.post('/api/cron/sales-sin-costo', (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret) return res.status(503).json({ ok: false, error: 'CRON_SECRET not configured' });
  const a = Buffer.from(req.get('x-cron-secret') || ''), b = Buffer.from(secret);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ ok: false, error: 'unauthorized' });
  const rows = db.prepare('SELECT id,pedido,fecha,plataforma,articulo,talla,precio,neto_antes_costo,costo_par,nota FROM sales_ledger WHERE costo_par IS NULL ORDER BY fecha, id').all();
  let fixed = 0;
  if (req.body && req.body.fix) {
    const upd = db.prepare("UPDATE sales_ledger SET costo_par = 25, neto_antes_costo = COALESCE(neto_antes_costo, precio), updated_at = datetime('now') WHERE costo_par IS NULL");
    fixed = upd.run().changes;
  }
  const sin = db.prepare('SELECT COUNT(*) n FROM sales_ledger WHERE costo_par IS NULL').get().n;
  const tot = db.prepare("SELECT COUNT(*) n, COALESCE(SUM(neto_antes_costo),0) neto, COALESCE(SUM(neto_antes_costo - costo_par),0) ganancia FROM sales_ledger").get();
  const mes = db.prepare("SELECT COUNT(*) n, COALESCE(SUM(neto_antes_costo),0) neto, COALESCE(SUM(neto_antes_costo - costo_par),0) ganancia FROM sales_ledger WHERE substr(fecha,1,7) = strftime('%Y-%m','now','localtime')").get();
  res.json({ ok: true, rows, fixed, sin_costo: sin, total: tot, mes });
});

app.get('/api/admin/product-likes', requireAdmin, (req, res) => {
  const byId = {};
  try { for (const p of CATALOG) byId[String(p.id || p.itemId)] = p; } catch (e) {}
  const rows = db.prepare(`SELECT product_id, count AS likes FROM likes
    ORDER BY count DESC LIMIT 60`).all()
    .filter(r => byId[String(r.product_id)] && Number(r.likes) > 0).slice(0, 20);
  res.json(rows.map(r => {
    const p = byId[String(r.product_id)] || {};
    return { id: r.product_id, likes: r.likes, title: p.title || p.name || r.product_id,
             price: p.price_direct || null, image: p.image || null };
  }));
});
app.get('/api/admin/product-views', requireAdmin, (req, res) => {
  const byId = {};
  try { for (const p of CATALOG) byId[String(p.id || p.itemId)] = p; } catch (e) {}
  // Only real catalog products (ignores stray/test ids).
  const rows = db.prepare(`SELECT product_id, SUM(views) AS views FROM product_views
    GROUP BY product_id ORDER BY views DESC LIMIT 60`).all()
    .filter(r => byId[String(r.product_id)]).slice(0, 20);
  res.json(rows.map(r => {
    const p = byId[String(r.product_id)] || {};
    return { id: r.product_id, views: r.views, title: p.title || p.name || r.product_id,
             price: p.price_direct || null, image: p.image || null };
  }));
});
app.get('/api/admin/visits', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT day, COUNT(*) AS visitors FROM visits GROUP BY day ORDER BY day DESC LIMIT 30').all();
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
  const sum = (list) => list.reduce((a, r) => a + r.visitors, 0);
  res.json({
    today: (rows.find(r => r.day === today) || { visitors: 0 }).visitors,
    last7: sum(rows.slice(0, 7)),
    last30: sum(rows),
    total: sum(db.prepare('SELECT COUNT(*) AS visitors FROM visits GROUP BY day').all().map(v => ({ visitors: v.visitors }))),
    byDay: rows.slice(0, 14),
  });
});

// Admin: recent visit activity grouped per visitor per Chicago day — who
// entered (subscriber name/email when signed in), device, approximate city,
// where they came from and which products they viewed (Maria 2026-11-24).
app.get('/api/admin/visit-events', requireAdmin, (req, res) => {
  try {
    const todayChicago = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
    const rows = db.prepare('SELECT * FROM visit_events WHERE day = ? ORDER BY id DESC LIMIT 5000').all(todayChicago);
    const fmt = new Intl.DateTimeFormat('es-MX', { timeZone: 'America/Chicago', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true });
    const fmtTime = new Intl.DateTimeFormat('es-MX', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit', hour12: true });
    const toLocal = (ts, f) => { try { return f.format(new Date(String(ts).replace(' ', 'T') + 'Z')); } catch (e) { return ''; } };
    const groups = new Map();
    for (const r of rows) {
      const key = r.day + '|' + r.visitor;
      let g = groups.get(key);
      if (!g) {
        g = { day: r.day, lastTs: r.ts, firstTs: r.ts, email: null, name: null,
              device: r.device || '', browser: r.browser || '',
              city: r.city || '', region: r.region || '', country: r.country || '',
              referrer: '', products: [], entries: 0, hosting: 0, isp: '', interacted: 0 };
        groups.set(key, g);
      }
      g.firstTs = r.ts;
      g.entries += 1;
      if (r.user_email && !g.email) { g.email = r.user_email; g.name = r.user_name || ''; }
      if (r.referrer && !g.referrer) g.referrer = r.referrer;
      if (!g.city && r.city) { g.city = r.city; g.region = r.region || ''; g.country = r.country || ''; }
      if (r.kind === 'product' && r.product_title && !g.products.includes(r.product_title)) g.products.push(r.product_title);
      if (r.hosting) g.hosting = 1;
      if (r.kind === 'interact') g.interacted = 1;
      if (r.isp && !g.isp) g.isp = r.isp;
    }
    const DC_CITIES = ['clonee','prineville','boardman','ashburn','council bluffs','papillion','altoona','forest city','the dalles','hillsboro','quincy','new albany','socorro','mesa'];
    const DC_ISP = /facebook|meta|amazon|google|microsoft|ovh|digitalocean|linode|vultr|hetzner|cloudflare|leaseweb|contabo|data ?center|hosting/i;
    const isMachine = (g) => !!(g.hosting || DC_ISP.test(g.isp || '') ||
      (DC_CITIES.includes(String(g.city || '').toLowerCase()) && g.referrer === 'facebook.com' && g.products.length === 0));
    const out = [...groups.values()].slice(0, 300).map(g => ({
      day: g.day,
      when: toLocal(g.lastTs, fmt),
      from: toLocal(g.firstTs, fmtTime),
      to: toLocal(g.lastTs, fmtTime),
      email: g.email, name: g.name,
      device: g.device, browser: g.browser,
      city: g.city, region: g.region, country: g.country,
      referrer: g.referrer,
      machine: isMachine(g), isp: g.isp || '',
      secondsInside: Math.max(0, Math.round((new Date(String(g.lastTs).replace(' ', 'T') + 'Z') - new Date(String(g.firstTs).replace(' ', 'T') + 'Z')) / 1000) || 0),
      interacted: !!g.interacted,
      verdict: isMachine(g) ? 'machine' : ((g.products.length > 0 || g.interacted) ? 'person' : 'unknown'),
      products: g.products.slice(0, 8),
      entries: g.entries,
    }));
    res.json({ events: out });
  } catch (e) { res.json({ events: [] }); }
});

app.get('/api/admin/users', requireAdmin, (req, res) => {
  // House accounts (the owner's own emails) are not customers: excluded from
  // both the count and the list the panel shows (Maria, 2026-10-15).
  const rows = db.prepare(`SELECT id, email, name, created_at FROM users ORDER BY id DESC`).all()
    .filter(u => !isHouseEmail(u.email));
  const withOrders = db.prepare(`SELECT lower(email) AS e, COUNT(*) AS n FROM orders GROUP BY lower(email)`).all();
  const orderCount = Object.fromEntries(withOrders.map(r => [r.e, r.n]));
  res.json({ count: rows.length, users: rows.map(u => ({ ...u, orders: orderCount[u.email.toLowerCase()] || 0 })) });
});
app.get('/api/products/lite', (req, res) => {
  res.json(CATALOG.map(p => ({ id: String(p.id || p.itemId), title: p.title || p.name || '', price: storePriceOf(p) })));
});

// Admin inventory totals (Maria, 2026-11-03): pairs in the catalog and
// their total value in dollars, shown in /admin.
app.get('/api/admin/inventory', requireAdmin, (req, res) => {
  const qtyOf = (p) => {
    const q = Number(p?.qty);
    if (Number.isFinite(q) && q >= 0) return q;
    if (Array.isArray(p?.variants)) return p.variants.reduce((a, v) => a + (Number(v?.qty) || 0), 0);
    return 1;
  };
  const ebayOf = (p) => Number(String(p?.price ?? '').replace(/[^0-9.]/g, '')) || 0;
  let pairs = 0, value_store = 0, value_ebay = 0;
  for (const p of CATALOG) {
    const q = qtyOf(p);
    pairs += q;
    value_store += storePriceOf(p) * q;
    value_ebay += ebayOf(p) * q;
  }
  res.json({
    products: CATALOG.length,
    pairs,
    value_store: Math.round(value_store * 100) / 100,
    value_ebay: Math.round(value_ebay * 100) / 100,
  });
});
// ---------- Store config Maria edits from /admin (featured picks + overrides) ----------
// Public read so the storefront can render her Top sellers / New arrivals /
// Top picks and apply her per-product price/hide overrides without a rebuild.
app.get('/api/store-config', (req, res) => {
  res.json({ featured: getFeatured(), overrides: getOverrides() });
});
app.get('/api/admin/featured', requireAdmin, (req, res) => {
  res.json(getFeatured());
});
app.put('/api/admin/featured', requireAdmin, (req, res) => {
  try {
    const body = req.body || {};
    setSetting('featured', {
      top_sellers: cleanIdList(body.top_sellers),
      new_arrivals: cleanIdList(body.new_arrivals),
      top_picks: cleanIdList(body.top_picks),
    });
    res.json({ ok: true });
  } catch (e) {
    console.error('featured save error:', e.message);
    res.status(500).json({ ok: false, error: 'Could not save featured picks' });
  }
});
app.get('/api/admin/overrides', requireAdmin, (req, res) => {
  res.json(getOverrides());
});
app.put('/api/admin/overrides', requireAdmin, (req, res) => {
  try {
    const body = req.body || {};
    const id = String(body.id || '');
    if (!byId.has(id)) return res.status(400).json({ ok: false, error: 'Unknown product' });
    const overrides = getOverrides();
    const entry = overrides[id] && typeof overrides[id] === 'object' ? { ...overrides[id] } : {};
    // price_direct: a number > 0 sets the store price; null / "" / 0 clears it.
    if (Object.prototype.hasOwnProperty.call(body, 'price_direct')) {
      const n = Number(body.price_direct);
      if (Number.isFinite(n) && n > 0) entry.price_direct = n;
      else delete entry.price_direct;
    }
    // hidden: only booleans count — true hides the product, false un-hides it.
    if (typeof body.hidden === 'boolean') {
      if (body.hidden) entry.hidden = true;
      else delete entry.hidden;
    }
    if (Object.keys(entry).length) overrides[id] = entry;
    else delete overrides[id];
    setSetting('overrides', overrides);
    res.json({ ok: true, overrides });
  } catch (e) {
    console.error('overrides save error:', e.message);
    res.status(500).json({ ok: false, error: 'Could not save override' });
  }
});
// Migration: customer profile + verification fields (Maria, 2026-11-27) —
// editable account panel: phone (optional, code-verified when an SMS
// provider is configured), saved shipping address, email change confirmed
// by a 6-digit code, and previous emails so order history survives an
// email change. Safe to run on every boot.
try {
  const cols = db.prepare('PRAGMA table_info(users)').all().map(c => c.name);
  const add = (name, ddl) => { if (!cols.includes(name)) { db.exec(ddl); console.log('migration: users.' + name + ' added'); } };
  add('phone', "ALTER TABLE users ADD COLUMN phone TEXT NOT NULL DEFAULT ''");
  add('phone_verified', "ALTER TABLE users ADD COLUMN phone_verified INTEGER NOT NULL DEFAULT 0");
  add('phone_code', "ALTER TABLE users ADD COLUMN phone_code TEXT");
  add('phone_code_expires', "ALTER TABLE users ADD COLUMN phone_code_expires TEXT");
  add('phone_code_sent_at', "ALTER TABLE users ADD COLUMN phone_code_sent_at TEXT");
  add('addr_line1', "ALTER TABLE users ADD COLUMN addr_line1 TEXT NOT NULL DEFAULT ''");
  add('addr_line2', "ALTER TABLE users ADD COLUMN addr_line2 TEXT NOT NULL DEFAULT ''");
  add('addr_city', "ALTER TABLE users ADD COLUMN addr_city TEXT NOT NULL DEFAULT ''");
  add('addr_state', "ALTER TABLE users ADD COLUMN addr_state TEXT NOT NULL DEFAULT ''");
  add('addr_zip', "ALTER TABLE users ADD COLUMN addr_zip TEXT NOT NULL DEFAULT ''");
  add('pending_email', "ALTER TABLE users ADD COLUMN pending_email TEXT");
  add('email_code', "ALTER TABLE users ADD COLUMN email_code TEXT");
  add('email_code_expires', "ALTER TABLE users ADD COLUMN email_code_expires TEXT");
  add('email_code_sent_at', "ALTER TABLE users ADD COLUMN email_code_sent_at TEXT");
  add('prev_emails', "ALTER TABLE users ADD COLUMN prev_emails TEXT NOT NULL DEFAULT ''");
} catch (e) { console.warn('migration users profile skipped:', e.message); }

// ---------- Customer accounts ----------
const newSessionToken = () => crypto.randomBytes(32).toString('hex');
function accountUser(req) {
  const h = req.get('authorization') || '';
  const m = h.match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  const row = db.prepare("SELECT s.user_id, s.expires_at, u.id, u.email, u.name, u.created_at, u.favorite_brand, u.favorite_size, u.phone, u.phone_verified, u.addr_line1, u.addr_line2, u.addr_city, u.addr_state, u.addr_zip, u.prev_emails FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?").get(m[1]);
  if (!row) return null;
  if (new Date(row.expires_at) < new Date()) { db.prepare('DELETE FROM sessions WHERE token = ?').run(m[1]); return null; }
  return { id: row.id, email: row.email, name: row.name, created_at: row.created_at,
           favorite_brand: row.favorite_brand || '', favorite_size: row.favorite_size || '',
           favoriteBrand: row.favorite_brand || '', favoriteSize: row.favorite_size || '',
           phone: row.phone || '', phoneVerified: !!row.phone_verified,
           address: { line1: row.addr_line1 || '', line2: row.addr_line2 || '', city: row.addr_city || '', state: row.addr_state || '', zip: row.addr_zip || '' },
           prevEmails: String(row.prev_emails || '').split(',').map(s => s.trim()).filter(Boolean) };
}
function requireAccount(req, res, next) {
  const u = accountUser(req);
  if (!u) return res.status(401).json({ error: 'login required' });
  req.account = u; next();
}
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
app.post('/api/account/register', async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const name = String(req.body.name || '').trim().slice(0, 80);
    const favoriteBrand = String(req.body.favoriteBrand || '').trim().slice(0, 60);
    const favoriteSize = String(req.body.favoriteSize || '').trim().slice(0, 20);
    if (req.body.agree !== true && req.body.acceptedTerms !== true)
      return res.status(400).json({ ok: false, error: 'You must agree to the Terms & Conditions' });
    if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'invalid email' });
    if (password.length < 8) return res.status(400).json({ error: 'password too short (min 8)' });
    if (db.prepare('SELECT id FROM users WHERE email = ?').get(email))
      return res.status(409).json({ error: 'email already registered' });
    const hash = await bcrypt.hash(password, 10);
    const vtoken = crypto.randomBytes(32).toString('hex');
    const vexp = new Date(Date.now() + 48*3600*1000).toISOString();
    const r = db.prepare('INSERT INTO users (email, password_hash, name, terms_accepted_at, terms_version, favorite_brand, favorite_size, email_verified, verify_token, verify_expires) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)')
      .run(email, hash, name, new Date().toISOString(), TERMS_VERSION, favoriteBrand, favoriteSize, vtoken, vexp);
    // No session yet — the account activates when the user confirms their
    // email (Maria, 2026-10-10). The welcome email goes out after verification.
    sendVerificationEmail(email, name, vtoken).catch(e => console.error('verification email failed:', e.message));
    res.json({ ok: true, verifySent: true, email });
  } catch (e) { res.status(500).json({ error: 'registration failed' }); }
});
app.post('/api/account/login', async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const u = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!u || !(await bcrypt.compare(password, u.password_hash)))
      return res.status(401).json({ error: 'invalid credentials' });
    if (!u.email_verified)
      return res.status(403).json({ error: 'email_not_verified', message: 'Please confirm your email first — we sent you a confirmation link.' });
    // "Keep me signed in" (remember me): checked (default) keeps the 30-day
    // persistent session; unchecked gives a short 12-hour server session and
    // a browser-session cookie (no Max-Age, dies with the browser). The
    // storefront mirrors this by keeping the token in localStorage only when
    // remember is on, and in sessionStorage when it is off.
    const remember = req.body.remember !== false;
    const token = newSessionToken();
    const ttlMs = remember ? 30*24*3600*1000 : 12*3600*1000;
    const exp = new Date(Date.now() + ttlMs).toISOString();
    db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(token, u.id, exp);
    res.set('Set-Cookie', 'ass_session=' + encodeURIComponent(token) + '; Path=/; HttpOnly; Secure; SameSite=Lax' + (remember ? '; Max-Age=' + String(30*24*3600) : ''));
    res.json({ token, remember, expiresAt: exp, user: { email: u.email, name: u.name, favoriteBrand: u.favorite_brand || '', favoriteSize: u.favorite_size || '' } });
  } catch (e) { res.status(500).json({ error: 'login failed' }); }
});
// Email confirmation link: verifies the account, sends the welcome email,
// then lands the customer on the store with a success banner.
app.get('/api/account/verify', (req, res) => {
  try {
    const token = String(req.query.token || '').trim();
    const u = token ? db.prepare('SELECT id, email, name, verify_expires FROM users WHERE verify_token = ?').get(token) : null;
    if (!u) return res.redirect('https://andysshoesupply.com/#verify-failed');
    if (u.verify_expires && new Date(u.verify_expires) < new Date())
      return res.redirect('https://andysshoesupply.com/#verify-expired');
    db.prepare('UPDATE users SET email_verified = 1, verify_token = NULL, verify_expires = NULL WHERE id = ?').run(u.id);
    sendWelcomeEmail(u.email, u.name).catch(e => console.error('welcome email failed:', e.message));
    // The email travels in the URL fragment (#...) so the store can show it;
    // fragments are never sent to any server.
    return res.redirect('https://andysshoesupply.com/#verified=' + encodeURIComponent(u.email));
  } catch (e) { return res.redirect('https://andysshoesupply.com/#verify-failed'); }
});
// Resend the confirmation email (always answers ok to avoid email enumeration).
app.post('/api/account/resend-verification', async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const u = email ? db.prepare('SELECT id, email, name, email_verified FROM users WHERE email = ?').get(email) : null;
    if (u && !u.email_verified) {
      const vtoken = crypto.randomBytes(32).toString('hex');
      const vexp = new Date(Date.now() + 48*3600*1000).toISOString();
      db.prepare('UPDATE users SET verify_token = ?, verify_expires = ? WHERE id = ?').run(vtoken, vexp, u.id);
      await sendVerificationEmail(u.email, u.name, vtoken).catch(e => console.error('verify resend failed:', e.message));
    }
    res.json({ ok: true });
  } catch (e) { res.json({ ok: true }); }
});
app.post('/api/account/logout', (req, res) => {  const h = req.get('authorization') || '';
  const m = h.match(/^Bearer\s+(.+)$/i);
  if (m) db.prepare('DELETE FROM sessions WHERE token = ?').run(m[1]);
  res.json({ ok: true });
});
app.get('/api/account/me', requireAccount, (req, res) => {
  const myEmails = [req.account.email, ...(req.account.prevEmails || [])];
  const ph = myEmails.map(() => '?').join(',');
  const orders = db.prepare(`SELECT id, items, amount_total, tracking_number, label_url, status, fulfillment, shipped_notified, delivered_notified, created_at
    FROM orders WHERE lower(email) IN (${ph}) ORDER BY id DESC LIMIT 20`).all(...myEmails.map(e => e.toLowerCase()));
  // Light delivery check (fire-and-forget): a shipped order the carrier
  // already delivered flips to 'delivered' + thank-you/review email, and the
  // customer sees the fresh status on their next visit.
  orders.filter(o => o.tracking_number && !o.delivered_notified).slice(0, 5)
    .forEach(o => { refreshOrderDelivery(o); });
  res.json({ user: req.account, orders: orders.map(o => ({ ...o, items: JSON.parse(o.items || '[]') })) });
});

// Update optional shopping preferences (favorite brand/size) — used for
// personalized "new arrivals" digest emails. Both optional, never required.
app.put('/api/account/preferences', requireAccount, (req, res) => {
  try {
    const favoriteBrand = String(req.body.favoriteBrand || '').trim().slice(0, 60);
    const favoriteSize = String(req.body.favoriteSize || '').trim().slice(0, 20);
    db.prepare('UPDATE users SET favorite_brand = ?, favorite_size = ? WHERE id = ?')
      .run(favoriteBrand, favoriteSize, req.account.id);
    res.json({ ok: true, favoriteBrand, favoriteSize });
  } catch (e) { res.status(500).json({ error: 'preferences update failed' }); }
});

// ---------- Account panel: profile, email/phone verification, password ----------
// SMS delivery for phone codes: active only when Twilio env vars exist.
// Without them the code flow still works end-to-end except the text itself
// is not sent; the storefront tells the customer honestly and the number
// is saved as unverified.
const SMS_READY = () => !!(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM_NUMBER);
async function sendSmsCode(phone, code) {
  const sid = process.env.TWILIO_ACCOUNT_SID, tok = process.env.TWILIO_AUTH_TOKEN, from = process.env.TWILIO_FROM_NUMBER;
  const body = new URLSearchParams({ To: phone, From: from, Body: `Andy's Shoe Supply: your verification code is ${code}. It expires in 10 minutes.` });
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: 'POST',
    headers: { 'Authorization': 'Basic ' + Buffer.from(sid + ':' + tok).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
    body
  });
  if (!r.ok) throw new Error('sms send failed ' + r.status);
}
const sixDigitCode = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0');
const codeRecentlySent = (sentAt) => sentAt && (Date.now() - new Date(sentAt).getTime()) < 60 * 1000;

// Save the editable profile (name, phone, shipping address). Changing the
// phone number resets its verified flag — the new number must be verified.
app.put('/api/account/profile', requireAccount, (req, res) => {
  try {
    const b = req.body || {};
    const clean = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
    const name = clean(b.name, 80);
    const phone = clean(b.phone, 24).replace(/[^\d+]/g, '');
    const line1 = clean(b.address && b.address.line1, 120);
    const line2 = clean(b.address && b.address.line2, 120);
    const city = clean(b.address && b.address.city, 60);
    const state = clean(b.address && b.address.state, 40);
    const zip = clean(b.address && b.address.zip, 20);
    const cur = db.prepare('SELECT phone FROM users WHERE id = ?').get(req.account.id);
    const phoneChanged = (cur.phone || '') !== phone;
    db.prepare(`UPDATE users SET name = ?, phone = ?, phone_verified = CASE WHEN ? THEN 0 ELSE phone_verified END,
      phone_code = CASE WHEN ? THEN NULL ELSE phone_code END,
      addr_line1 = ?, addr_line2 = ?, addr_city = ?, addr_state = ?, addr_zip = ? WHERE id = ?`)
      .run(name, phone, phoneChanged ? 1 : 0, phoneChanged ? 1 : 0, line1, line2, city, state, zip, req.account.id);
    res.json({ ok: true, user: accountUser(req) });
  } catch (e) { res.status(500).json({ ok: false, error: 'profile update failed' }); }
});

// Change password: current password required; other sessions are signed out.
app.post('/api/account/change-password', requireAccount, async (req, res) => {
  try {
    const current = String((req.body || {}).currentPassword || '');
    const next = String((req.body || {}).newPassword || '');
    if (next.length < 8) return res.status(400).json({ ok: false, error: 'password_too_short', message: 'New password must be at least 8 characters.' });
    const u = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.account.id);
    if (!u || !(await bcrypt.compare(current, u.password_hash)))
      return res.status(403).json({ ok: false, error: 'wrong_password', message: 'Current password is incorrect.' });
    const hash = await bcrypt.hash(next, 10);
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, req.account.id);
    const h = req.get('authorization') || '';
    const m = h.match(/^Bearer\s+(.+)$/i);
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND token != ?').run(req.account.id, m ? m[1] : '');
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: 'password change failed' }); }
});

// Email change, step 1: send a 6-digit code to the NEW address.
app.post('/api/account/email/request-change', requireAccount, async (req, res) => {
  try {
    const newEmail = String((req.body || {}).newEmail || '').trim().toLowerCase();
    if (!EMAIL_RE.test(newEmail)) return res.status(400).json({ ok: false, error: 'invalid_email', message: 'That email does not look right.' });
    if (newEmail === req.account.email) return res.status(400).json({ ok: false, error: 'same_email', message: 'That is already your email.' });
    const taken = db.prepare('SELECT id FROM users WHERE lower(email) = ? AND id != ?').get(newEmail, req.account.id);
    if (taken) return res.status(409).json({ ok: false, error: 'email_taken', message: 'Another account already uses that email.' });
    const row = db.prepare('SELECT email_code_sent_at FROM users WHERE id = ?').get(req.account.id);
    if (codeRecentlySent(row && row.email_code_sent_at))
      return res.status(429).json({ ok: false, error: 'code_recently_sent', message: 'We just sent a code — wait a minute and try again.' });
    const code = sixDigitCode();
    const exp = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    db.prepare('UPDATE users SET pending_email = ?, email_code = ?, email_code_expires = ?, email_code_sent_at = ? WHERE id = ?')
      .run(newEmail, code, exp, new Date().toISOString(), req.account.id);
    await sendEmail({
      to: newEmail,
      subject: "Your email change code — Andy's Shoe Supply",
      text: `Hi! You asked to change the email on your Andy's Shoe Supply account to this address.\n\nYour verification code is: ${code}\n\nIt expires in 10 minutes. If you didn't ask for this, ignore this email — your account email won't change.\n\nAndy's Shoe Supply · Hereford, TX`,
      html: `<div style="font-family:Arial,Helvetica,sans-serif;max-width:520px;margin:0 auto;padding:24px"><h2 style="margin:0 0 12px">Confirm your new email</h2><p>You asked to change the email on your Andy's Shoe Supply account to this address. Enter this code on the account page:</p><p style="font-size:32px;font-weight:800;letter-spacing:6px;margin:18px 0">${code}</p><p style="color:#666">It expires in 10 minutes. If you didn't ask for this, ignore this email — your account email won't change.</p><p style="color:#666">Andy's Shoe Supply · Hereford, TX</p></div>`
    });
    res.json({ ok: true, sentTo: newEmail });
  } catch (e) { res.status(500).json({ ok: false, error: 'could not send the code' }); }
});

// Email change, step 2: confirm the code; the old address is kept on the
// account so past orders still show under My Account.
app.post('/api/account/email/confirm-change', requireAccount, (req, res) => {
  try {
    const code = String((req.body || {}).code || '').trim();
    const u = db.prepare('SELECT pending_email, email_code, email_code_expires, prev_emails FROM users WHERE id = ?').get(req.account.id);
    if (!u || !u.pending_email || !u.email_code)
      return res.status(400).json({ ok: false, error: 'no_pending_change', message: 'No email change is waiting — request a code first.' });
    if (new Date(u.email_code_expires) < new Date())
      return res.status(400).json({ ok: false, error: 'code_expired', message: 'That code expired — request a new one.' });
    if (code !== u.email_code)
      return res.status(400).json({ ok: false, error: 'wrong_code', message: 'That code is not right — check the email and try again.' });
    const prev = String(u.prev_emails || '').split(',').map(s => s.trim()).filter(Boolean);
    if (!prev.includes(req.account.email)) prev.push(req.account.email);
    db.prepare('UPDATE users SET email = ?, email_verified = 1, prev_emails = ?, pending_email = NULL, email_code = NULL, email_code_expires = NULL, email_code_sent_at = NULL WHERE id = ?')
      .run(u.pending_email, prev.join(','), req.account.id);
    db.prepare('UPDATE carts SET email = ? WHERE lower(email) = lower(?)').run(u.pending_email, req.account.email);
    res.json({ ok: true, email: u.pending_email, user: accountUser(req) });
  } catch (e) { res.status(500).json({ ok: false, error: 'could not confirm the change' }); }
});

// Phone verification, step 1: text a 6-digit code to the number on file
// (or to the number in the request, which is saved first).
app.post('/api/account/phone/request-code', requireAccount, async (req, res) => {
  try {
    let phone = String((req.body || {}).phone || '').trim().replace(/[^\d+]/g, '');
    const u = db.prepare('SELECT phone, phone_code_sent_at FROM users WHERE id = ?').get(req.account.id);
    if (!phone) phone = u.phone || '';
    const digits = phone.replace(/\D/g, '');
    if (digits.length < 10) return res.status(400).json({ ok: false, error: 'invalid_phone', message: 'Please enter a valid phone number.' });
    if (codeRecentlySent(u.phone_code_sent_at))
      return res.status(429).json({ ok: false, error: 'code_recently_sent', message: 'We just sent a code — wait a minute and try again.' });
    const code = sixDigitCode();
    const exp = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    const changed = (u.phone || '') !== phone;
    db.prepare(`UPDATE users SET phone = ?, phone_verified = CASE WHEN ? THEN 0 ELSE phone_verified END,
      phone_code = ?, phone_code_expires = ?, phone_code_sent_at = ? WHERE id = ?`)
      .run(phone, changed ? 1 : 0, code, exp, new Date().toISOString(), req.account.id);
    if (!SMS_READY()) return res.json({ ok: true, sms: false });
    const to = digits.length === 10 ? '+1' + digits : (phone.startsWith('+') ? phone : '+' + digits);
    await sendSmsCode(to, code);
    res.json({ ok: true, sms: true });
  } catch (e) { res.status(500).json({ ok: false, error: 'could not send the code' }); }
});

// Phone verification, step 2: confirm the code.
app.post('/api/account/phone/confirm', requireAccount, (req, res) => {
  try {
    const code = String((req.body || {}).code || '').trim();
    const u = db.prepare('SELECT phone_code, phone_code_expires FROM users WHERE id = ?').get(req.account.id);
    if (!u || !u.phone_code)
      return res.status(400).json({ ok: false, error: 'no_pending_code', message: 'No code is waiting — request one first.' });
    if (new Date(u.phone_code_expires) < new Date())
      return res.status(400).json({ ok: false, error: 'code_expired', message: 'That code expired — request a new one.' });
    if (code !== u.phone_code)
      return res.status(400).json({ ok: false, error: 'wrong_code', message: 'That code is not right — check the text and try again.' });
    db.prepare('UPDATE users SET phone_verified = 1, phone_code = NULL, phone_code_expires = NULL, phone_code_sent_at = NULL WHERE id = ?').run(req.account.id);
    res.json({ ok: true, user: accountUser(req) });
  } catch (e) { res.status(500).json({ ok: false, error: 'could not confirm the code' }); }
});

// Admin: delete a customer account (sessions + user row; orders stay as
// the sales record). House accounts are protected. Used to remove test
// accounts and at a customer's request from the admin side.
app.delete('/api/admin/users/:id', requireAdmin, (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const u = db.prepare('SELECT id, email FROM users WHERE id = ?').get(id);
    if (!u) return res.status(404).json({ ok: false, error: 'user not found' });
    if (isHouseEmail(u.email)) return res.status(403).json({ ok: false, error: 'house_account' });
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
    db.prepare('DELETE FROM users WHERE id = ?').run(id);
    res.json({ ok: true, deleted: u.email });
  } catch (e) { res.status(500).json({ ok: false, error: 'delete failed' }); }
});

// Self-service account deletion (Maria, 2026-10-16): a signed-in customer can
// permanently delete their own account from My Account. The current password
// is required so an unlocked phone can't erase an account. Sessions and the
// customer's mirrored cart rows go with it; favorites are device-based (not
// tied to accounts), and past orders stay untouched in `orders` — that table
// is the store's sales record, keyed by email with no user foreign key.
// House accounts can never be deleted through this route.
app.delete('/api/account', requireAccount, async (req, res) => {
  try {
    if (isHouseEmail(req.account.email))
      return res.status(403).json({ ok: false, error: 'house_account', message: 'This account cannot be deleted.' });
    const password = String((req.body && req.body.password) || '');
    const u = db.prepare('SELECT id, password_hash FROM users WHERE id = ?').get(req.account.id);
    if (!u) return res.status(404).json({ ok: false, error: 'account not found' });
    if (!(await bcrypt.compare(password, u.password_hash)))
      return res.status(403).json({ ok: false, error: 'wrong_password', message: 'Incorrect password — your account was not deleted.' });
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
    db.prepare('DELETE FROM carts WHERE lower(email) = lower(?)').run(req.account.email);
    db.prepare('DELETE FROM users WHERE id = ?').run(u.id);
    res.set('Set-Cookie', 'ass_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0');
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: 'account deletion failed' }); }
});

app.get('/api/health', (req, res) => res.json({
  ok: true,
  catalog: CATALOG.length,
  stripe: !!process.env.STRIPE_WEBHOOK_SECRET, // checkout uses Payment Links + webhook; no secret key needed
  checkout: !!process.env.STRIPE_SECRET_KEY, // dynamic checkout (calculated shipping) needs the secret key
  usps: !!(process.env.USPS_CLIENT_ID && process.env.USPS_CLIENT_SECRET),
  shipping: process.env.EASYPOST_API_KEY ? 'easypost' : (process.env.SHIPPO_TOKEN ? 'shippo' : 'none'),
  email: !!RESEND_API_KEY, // Resend wired for welcome / order / promo emails
  sms: SMS_READY(), // Twilio wired for phone verification codes
  promoProducts: true, // send-promo accepts productIds and renders shoe cards (2026-11-22)
  r2: r2Enabled(),
}));

app.listen(PORT, () => console.log(`Andy's store backend on :${PORT}`));
