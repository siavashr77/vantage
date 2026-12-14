import crypto from 'crypto'
import express from 'express'
import cors from 'cors'
import helmet from 'helmet'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import fetch from 'node-fetch'
import nodemailer from 'nodemailer'
import { readFileSync } from 'fs'
import { isIP } from 'net'
import pg from 'pg'
import { computeSuggestedBuy, confidenceFrom, accidentDeduction, needsNeighbourComps, yearStepFrom, adjustNeighbourComps } from './shared/suggestedBuy.js'

const app = express()
// Railway (and most hosts) inject PORT; fall back to 3001 for local dev.
const PORT = process.env.PORT || 3001

// Behind Railway's proxy — needed so express-rate-limit sees real client IPs
// (via X-Forwarded-For) instead of the proxy's IP.
app.set('trust proxy', 1)

// The visitor's own address. Railway's edge puts it in X-Real-IP. req.ip alone
// is NOT enough here: behind Railway it resolves to an internal hop shared by
// every visitor, which made the per-visitor caps and rate limits count the
// whole site as one person (a RAV4 seller got no price on Dec 14 because of
// it). Falls back to req.ip when the header is missing or not an address.
function clientIp(req) {
  const real = String(req.headers['x-real-ip'] || '').trim()
  return isIP(real) ? real : (req.ip || '')
}
const visitorKey = req => ipKeyGenerator(clientIp(req))

// ── Security headers (helmet) ────────────────────────────────────────
// Sensible defaults. CSP is left off here because the API serves JSON, not
// HTML; the frontend (Netlify) sets its own headers via public/_headers.
app.use(helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: 'cross-origin' } }))

// ── CORS ─────────────────────────────────────────────────────────────
// Restrict to your frontend origin(s) in production by setting ALLOWED_ORIGIN
// (comma-separated list, e.g. "https://your-site.netlify.app,https://app.yourdomain.com").
// If unset, allow all (local dev only — ALWAYS set this in production).
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || ''
// First-party sites are always allowed. These are our own front-ends; leaving
// them to env config alone meant TradeLane's lead POSTs were silently blocked by
// CORS the moment it moved to its own domain (the browser rejects the preflight,
// so the lead never reaches the server and the visitor sees nothing).
const FIRST_PARTY_ORIGINS = [
  'https://tradelane.ca',
  'https://www.tradelane.ca',
  'https://ornate-marshmallow-236af3.netlify.app',
]
const allowedOrigins = [
  ...ALLOWED_ORIGIN.split(',').map(s => s.trim()).filter(Boolean),
  ...FIRST_PARTY_ORIGINS,
].filter((v, i, arr) => arr.indexOf(v) === i)
app.use(cors(allowedOrigins.length ? {
  origin(origin, cb) {
    // Allow same-origin / server-to-server (no Origin header) and whitelisted origins.
    if (!origin || allowedOrigins.includes(origin)) return cb(null, true)
    return cb(new Error('Not allowed by CORS'))
  },
} : {}))
app.use(express.json({ limit: '12mb' }))

// ── Rate limiting ────────────────────────────────────────────────────
// Two tiers. The general limiter covers everything; the strict limiter guards
// the expensive/public endpoints (each call can trigger a PAID VinAudit lookup
// and/or an Anthropic call) so the public can't drain the API budget or flood us.
const generalLimiter = rateLimit({
  windowMs: 60 * 1000, max: 120,            // 120 req/min/IP across the API
  standardHeaders: true, legacyHeaders: false, keyGenerator: visitorKey,
  message: { error: 'Too many requests — please slow down.' },
})
const strictLimiter = rateLimit({
  windowMs: 60 * 1000, max: 15,             // 15 req/min/IP on costly/public routes
  standardHeaders: true, legacyHeaders: false, keyGenerator: visitorKey,
  message: { error: 'Too many requests — please try again in a minute.' },
})
// Lead submission is public by necessity and can't sit behind auth. Someone
// scripting it could bury real customers in noise and drain the MarketCheck
// quota, since every submission triggers a market lookup. A person completes
// this form once; five an hour is generous for a household behind one IP.
const leadSubmitLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, max: 5,
  standardHeaders: true, legacyHeaders: false, keyGenerator: visitorKey,
  message: { error: 'Too many estimate requests from this connection. Please try again later, or call us.' },
})
app.use('/api/', generalLimiter)

// ── Input validation helpers ─────────────────────────────────────────
const isVin = v => typeof v === 'string' && /^[A-HJ-NPR-Z0-9]{17}$/i.test(v)
const cleanStr = (v, max = 200) => (v == null ? null : String(v).trim().slice(0, max) || null)
const isPostal = v => typeof v === 'string' && /^[A-Za-z]\d[A-Za-z]/.test(v.trim())

// ── Team auth gate ───────────────────────────────────────────────────
// Private endpoints (reading/managing the customer-lead database) require a
// shared secret that only the Vantage frontend knows, sent as x-vantage-key.
// The PUBLIC widget endpoints (lead submission, offer prefetch, VIN decode,
// market) do NOT use this — customers must be able to call them anonymously.
//
// NOTE (handover): this is a shared-secret gate, not real per-user auth. It
// stops the public + other sites from reading your lead database and is a solid
// interim control, but a secret shipped to the browser can ultimately be
// extracted. Real auth (server-enforced, per-user sessions) is the backend-phase
// replacement. If TEAM_API_KEY is unset, the gate is OPEN (logs a warning) so
// local dev and the current setup don't break — SET IT IN PRODUCTION.
const TEAM_API_KEY = process.env.TEAM_API_KEY || ''
// Clerk verifies who is signed in. Unset → falls back to the team key.
const CLERK_SECRET_KEY = process.env.CLERK_SECRET_KEY || ''
// Verify a Clerk session token. The token is short-lived and signed by Clerk,
// so unlike the team key it can't simply be lifted out of the frontend bundle
// and reused — and it identifies WHO is acting, which the shared key never did.
async function verifyClerkSession(req) {
  if (!CLERK_SECRET_KEY) return null
  const auth = req.get('authorization') || ''
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
  if (!token) return null
  try {
    const { verifyToken } = await import('@clerk/backend')
    const claims = await verifyToken(token, { secretKey: CLERK_SECRET_KEY })
    return claims && claims.sub ? claims : null
  } catch (e) {
    return null   // expired, tampered with, or issued by a different instance
  }
}

const clerkEmailCache = new Map()
async function clerkEmailFor(userId) {
  if (!userId) return ''
  if (clerkEmailCache.has(userId)) return clerkEmailCache.get(userId)
  try {
    const { createClerkClient } = await import('@clerk/backend')
    const clerk = createClerkClient({ secretKey: CLERK_SECRET_KEY })
    const u = await clerk.users.getUser(userId)
    const email = u?.primaryEmailAddress?.emailAddress
      || u?.emailAddresses?.[0]?.emailAddress
      || [u?.firstName, u?.lastName].filter(Boolean).join(' ')
      || userId
    clerkEmailCache.set(userId, email)
    return email
  } catch {
    return userId   // an unresolvable id still beats no record at all
  }
}

async function requireTeamKey(req, res, next) {
  // Prefer a signed-in user when Clerk is configured.
  if (CLERK_SECRET_KEY) {
    const claims = await verifyClerkSession(req)
    if (claims) {
      req.clerkUserId = claims.sub
      // Session tokens don't carry an email by default, and a raw user id in an
      // audit log is unreadable exactly when you need to read it. Resolve it
      // once per user and keep it in memory — a lookup on every request would
      // be a Clerk API call per page load.
      req.clerkEmail = claims.email || await clerkEmailFor(claims.sub)
      return next()
    }
  }
  // The team key remains accepted so the two can run side by side during the
  // switchover — a phone holding an older bundle keeps working rather than
  // locking someone out mid-appraisal. Retire it once everyone has signed in.
  if (TEAM_API_KEY) {
    const key = (req.get('x-vantage-key') || '').trim()
    if (key && key === TEAM_API_KEY.trim()) return next()
  }
  // Neither configured → open (dev/legacy); the boot log warns about it.
  if (!CLERK_SECRET_KEY && !TEAM_API_KEY) return next()
  return res.status(401).json({ error: 'Unauthorized' })
}

// Short, non-reversible fingerprint of the team key so the frontend and backend
// can be compared without either side ever revealing the secret.
function keyFingerprint(v) {
  const t = (v || '').trim()
  if (!t) return null
  return crypto.createHash('sha256').update(t).digest('hex').slice(0, 8)
}

// ── Postgres dealer-fee ledger ───────────────────────────────────────
// Railway injects DATABASE_URL when a Postgres service is attached.
// Internal Railway connections (*.railway.internal) don't use SSL; public do.
const { Pool } = pg
const DATABASE_URL = process.env.DATABASE_URL || ''
let pool = null
if (DATABASE_URL) {
  const useSSL = !/railway\.internal/.test(DATABASE_URL)
  pool = new Pool({ connectionString: DATABASE_URL, ssl: useSSL ? { rejectUnauthorized: false } : false })
  pool.query(`CREATE TABLE IF NOT EXISTS dealer_fees (
    id SERIAL PRIMARY KEY,
    dealer_key TEXT NOT NULL,
    dealer_name TEXT,
    source TEXT,
    fee_total INTEGER,
    fee_detail JSONB,
    vin TEXT,
    url TEXT,
    checked_by TEXT,
    checked_at TIMESTAMPTZ DEFAULT now()
  )`).then(() => console.log('   Dealer-fee ledger: Postgres ready ✅'))
    .catch(e => console.error('DB init error:', e.message))

  // Customer trade-in leads from the embeddable widget land here as PENDING
  // appraisals. Vantage reads these and an appraiser works them on the lot.
  pool.query(`CREATE TABLE IF NOT EXISTS pending_leads (
    id SERIAL PRIMARY KEY,
    dealer_key TEXT,
    vin TEXT,
    year TEXT, make TEXT, model TEXT, trim TEXT,
    odometer INTEGER,
    postal TEXT,
    accident BOOLEAN DEFAULT false,
    accident_amount INTEGER,
    customer_name TEXT NOT NULL,
    customer_email TEXT,
    customer_phone TEXT,
    offer_amount INTEGER,
    base_offer INTEGER,
    accident_deduction INTEGER DEFAULT 0,
    offer_breakdown JSONB,
    market_mid INTEGER,
    confidence TEXT,
    thin_market BOOLEAN DEFAULT false,
    status TEXT DEFAULT 'pending',
    source TEXT DEFAULT 'widget',
    created_at TIMESTAMPTZ DEFAULT now()
  )`).then(() => console.log('   Customer leads: Postgres ready ✅'))
    .catch(e => console.error('Leads table init error:', e.message))

  // Add columns that may not exist on an already-created table (safe, idempotent).
  pool.query(`ALTER TABLE pending_leads ADD COLUMN IF NOT EXISTS thin_market BOOLEAN DEFAULT false`)
    .catch(e => console.error('Leads alter error:', e.message))
  // Soft delete, matching appraisals and vehicles. Leads are customer records,
  // so removing one hides it rather than destroying it — a lead deleted by
  // mistake is recoverable by clearing this column.
  pool.query(`ALTER TABLE pending_leads ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ`)
    .catch(e => console.error('Leads alter error:', e.message))
  // Customer-reported detail (appraiser context only — does NOT affect the offer).
  pool.query(`ALTER TABLE pending_leads
      ADD COLUMN IF NOT EXISTS condition_opinion TEXT,
      ADD COLUMN IF NOT EXISTS known_issues TEXT,
      ADD COLUMN IF NOT EXISTS tire_condition TEXT,
      ADD COLUMN IF NOT EXISTS brake_condition TEXT,
      ADD COLUMN IF NOT EXISTS ownership TEXT,
      ADD COLUMN IF NOT EXISTS lien_holder TEXT,
      ADD COLUMN IF NOT EXISTS lien_balance INTEGER,
      ADD COLUMN IF NOT EXISTS photos JSONB`)
    .catch(e => console.error('Leads detail-cols alter error:', e.message))
  // Correction resubmissions update the row in place; track when and how often.
  pool.query(`ALTER TABLE pending_leads
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS resubmit_count INTEGER DEFAULT 0,
      ADD COLUMN IF NOT EXISTS market_payload JSONB`)
    .catch(e => console.error('Leads resubmit-cols alter error:', e.message))
  // Abuse guard: which vehicles each IP has priced in the last day. Rows are
  // tiny and pruned opportunistically on read.
  pool.query(`CREATE TABLE IF NOT EXISTS lead_vehicle_lookups (
    ip TEXT NOT NULL,
    vehicle_key TEXT NOT NULL,
    created_at TIMESTAMPTZ DEFAULT now()
  )`).then(() => pool.query(`CREATE INDEX IF NOT EXISTS lvl_ip_idx ON lead_vehicle_lookups (ip, created_at DESC)`))
    .catch(e => console.error('Lookup table init error:', e.message))
  // Half-finished estimate forms. The widget saves what a visitor has entered
  // (vehicle, area, step reached and, once typed, contact details) under a
  // per-visit id, so a seller who quits before "Get my offer" isn't lost.
  // completed_at is set when the same visit submits the full lead.
  pool.query(`CREATE TABLE IF NOT EXISTS partial_leads (
    sid TEXT PRIMARY KEY,
    dealer_key TEXT,
    vin TEXT, year TEXT, make TEXT, model TEXT, trim TEXT,
    postal TEXT, odometer INTEGER,
    customer_name TEXT, customer_email TEXT, customer_phone TEXT,
    step TEXT, source TEXT,
    created_at TIMESTAMPTZ DEFAULT now(),
    updated_at TIMESTAMPTZ DEFAULT now(),
    completed_at TIMESTAMPTZ,
    alerted_at TIMESTAMPTZ
  )`).catch(e => console.error('Partial leads init error:', e.message))
  // Budget guard: MarketCheck calls this calendar month, one row per month.
  pool.query(`CREATE TABLE IF NOT EXISTS mc_call_log (
    month TEXT PRIMARY KEY,
    calls INTEGER NOT NULL DEFAULT 0
  )`).catch(e => console.error('Call log init error:', e.message))

  // 24h market cache — keyed by VIN-or-spec + FSA. Lets the widget return an
  // instant offer (and the prefetch warm it) without re-paginating VinAudit.
  // ── Appraisals and inventory ───────────────────────────────────────
  // Previously these lived in the browser's localStorage, which meant one
  // device could see them, they vanished if the browser was cleared, and two
  // appraisers couldn't share a store.
  //
  // dealer_key scopes every row to a dealership. There's only one today, but
  // adding it later — once Vantage is sold to a second dealer and real customer
  // data is in the system — means revisiting every query with live rows in
  // place. It costs nothing now.
  //
  // The JSON columns hold structures the app already nests (market results,
  // photos, the action log). Normalising them properly is a separate job; doing
  // it in the same change as the move to a database would be two problems at
  // once.
  pool.query(`CREATE TABLE IF NOT EXISTS appraisals (
    id TEXT PRIMARY KEY,
    dealer_key TEXT NOT NULL DEFAULT 'default',
    vin TEXT,
    year TEXT, make TEXT, model TEXT, series TEXT,
    odometer INTEGER,
    status TEXT DEFAULT 'in_progress',
    appraised_value INTEGER,
    suggested_buy INTEGER,
    first_name TEXT, last_name TEXT, email TEXT, phone TEXT,
    -- The full record. Columns above are promoted copies for querying.
    data JSONB NOT NULL DEFAULT '{}'::jsonb,
    finalized_at TIMESTAMPTZ,
    finalized_by TEXT,
    deleted_at TIMESTAMPTZ,
    created_by TEXT, updated_by TEXT,
    created_at TIMESTAMPTZ DEFAULT now(),
    updated_at TIMESTAMPTZ DEFAULT now()
  )`).then(() => pool.query(
      `CREATE INDEX IF NOT EXISTS appraisals_dealer_idx ON appraisals (dealer_key, updated_at DESC)`))
    .then(() => console.log('   Appraisals: Postgres ready ✅'))
    .catch(e => console.error('Appraisals table init error:', e.message))

  pool.query(`CREATE TABLE IF NOT EXISTS vehicles (
    id TEXT PRIMARY KEY,
    dealer_key TEXT NOT NULL DEFAULT 'default',
    vin TEXT,
    stock_number TEXT,
    year TEXT, make TEXT, model TEXT, series TEXT,
    odometer INTEGER,
    status TEXT DEFAULT 'available',
    cost INTEGER, price INTEGER,
    data JSONB NOT NULL DEFAULT '{}'::jsonb,
    deleted_at TIMESTAMPTZ,
    created_by TEXT, updated_by TEXT,
    created_at TIMESTAMPTZ DEFAULT now(),
    updated_at TIMESTAMPTZ DEFAULT now()
  )`).then(() => pool.query(
      `CREATE INDEX IF NOT EXISTS vehicles_dealer_idx ON vehicles (dealer_key, updated_at DESC)`))
    .then(() => console.log('   Inventory: Postgres ready ✅'))
    .catch(e => console.error('Vehicles table init error:', e.message))

  // One settings row per dealership, holding the store details, staff list and
  // the pricing strategy that drives every suggested-buy number.
  pool.query(`CREATE TABLE IF NOT EXISTS dealer_settings (
    dealer_key TEXT PRIMARY KEY,
    settings JSONB NOT NULL,
    updated_by TEXT,
    updated_at TIMESTAMPTZ DEFAULT now()
  )`).then(() => console.log('   Dealer settings: Postgres ready ✅'))
    .catch(e => console.error('Dealer settings init error:', e.message))

  pool.query(`CREATE TABLE IF NOT EXISTS market_cache (
    cache_key TEXT PRIMARY KEY,
    market JSONB NOT NULL,
    cached_at TIMESTAMPTZ DEFAULT now()
  )`).then(() => console.log('   Market cache: Postgres ready ✅'))
    .catch(e => console.error('Market cache init error:', e.message))
  // A VIN's decode never changes, so we cache NeoVIN results permanently (one
  // paid decode per unique vehicle, ever). Every later appraisal of the same VIN
  // reads from here — no repeat NeoVIN call, no repeat cost.
  // Every appraisal where a human commits a number is a labelled example: two
  // methods made a prediction, and the appraiser decided what the car was worth.
  // Recording all three lets us measure which method is closer, in which
  // segments, and whether either carries a consistent bias worth correcting.
  pool.query(`CREATE TABLE IF NOT EXISTS appraisal_calibration (
    id SERIAL PRIMARY KEY,
    appraisal_id TEXT,
    vin TEXT,
    year TEXT, make TEXT, model TEXT, trim TEXT,
    odometer INTEGER,
    market_mid INTEGER,
    comp_count INTEGER,
    match_mode TEXT,
    formula_buy INTEGER,
    ai_buy INTEGER,
    final_value INTEGER NOT NULL,
    appraiser TEXT,
    created_at TIMESTAMPTZ DEFAULT now(),
    UNIQUE (appraisal_id)
  )`).then(() => console.log('   Calibration log: Postgres ready ✅'))
    .catch(e => console.error('Calibration init error:', e.message))

  // Marks leads whose personal fields have been cleared by the retention sweep,
  // so the sweep doesn't reconsider them and we can tell "never had contact
  // details" apart from "had them, and they were removed on schedule".
  pool.query(`ALTER TABLE pending_leads ADD COLUMN IF NOT EXISTS anonymised_at TIMESTAMPTZ`)
    .catch(e => console.error('retention column:', e.message))

  // Who looked at whose personal details, and when. Needed if there's ever a
  // privacy complaint or a dispute about who saw what — and it can't be added
  // after the fact, because you can't reconstruct history you never recorded.
  pool.query(`CREATE TABLE IF NOT EXISTS access_log (
    id BIGSERIAL PRIMARY KEY,
    dealer_key TEXT NOT NULL DEFAULT 'default',
    actor TEXT,
    actor_id TEXT,
    action TEXT NOT NULL,
    subject TEXT,
    subject_id TEXT,
    detail JSONB,
    ip TEXT,
    created_at TIMESTAMPTZ DEFAULT now()
  )`).then(() => pool.query(
      `CREATE INDEX IF NOT EXISTS access_log_time_idx ON access_log (dealer_key, created_at DESC)`))
    .then(() => console.log('   Access log: Postgres ready ✅'))
    .catch(e => console.error('Access log init error:', e.message))

  pool.query(`CREATE TABLE IF NOT EXISTS vin_decode_cache (
    vin TEXT PRIMARY KEY,
    decoded JSONB NOT NULL,
    source TEXT,
    cached_at TIMESTAMPTZ DEFAULT now()
  )`).then(() => console.log('   VIN decode cache: Postgres ready ✅'))
    .catch(e => console.error('VIN decode cache init error:', e.message))
} else {
  console.log('   Dealer-fee ledger: no DATABASE_URL — fee history disabled')
}
// True if the leads table is usable (DATABASE_URL present). Reported in /api/health.
const LEADS_DB = !!DATABASE_URL

// Normalize a dealer name into a stable key for matching across listings.
function dealerKey(name) {
  return (name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

// Record a positive fee check so this dealer can be flagged in future.
async function recordFee({ dealer, source, feeTotal, feeDetail, vin, url, user }) {
  if (!pool) return
  try {
    await pool.query(
      `INSERT INTO dealer_fees(dealer_key,dealer_name,source,fee_total,fee_detail,vin,url,checked_by)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [dealerKey(dealer), dealer || '', source || '', feeTotal || 0,
       JSON.stringify(feeDetail || []), vin || '', url || '', user || '']
    )
  } catch (e) { console.error('recordFee error:', e.message) }
}

// Build a map of dealers we've previously caught charging fees.
async function getKnownFeeDealers() {
  if (!pool) return {}
  try {
    const r = await pool.query(
      `SELECT dealer_key, max(dealer_name) AS dealer_name, round(avg(fee_total))::int AS avg_fee,
              max(fee_total) AS max_fee, count(*)::int AS n, max(checked_at) AS last_seen
       FROM dealer_fees WHERE fee_total > 0 GROUP BY dealer_key`
    )
    const map = {}
    for (const row of r.rows) {
      map[row.dealer_key] = { name: row.dealer_name, avgFee: row.avg_fee, maxFee: row.max_fee, count: row.n }
    }
    return map
  } catch (e) { console.error('getKnownFeeDealers error:', e.message); return {} }
}

// API key: prefer environment variable (set this in Railway), fall back to
// config.json for local development. Never commit a real key to git.
let ANTHROPIC_KEY = process.env.ANTHROPIC_KEY || ''
if (!ANTHROPIC_KEY) {
  try {
    const cfg = JSON.parse(readFileSync('./config.json', 'utf8'))
    ANTHROPIC_KEY = cfg.anthropicKey || ''
  } catch {}
}

// VinAudit Market Listings key (set VINAUDIT_KEY in Railway). config.json fallback for local.
let VINAUDIT_KEY = process.env.VINAUDIT_KEY || ''
if (!VINAUDIT_KEY) {
  try {
    const cfg = JSON.parse(readFileSync('./config.json', 'utf8'))
    VINAUDIT_KEY = cfg.vinauditKey || ''
  } catch {}
}

// ── VIN DECODE via NHTSA (free, no key needed) ──────────────────────
// GET /api/trims?year=&make=&model= — the trims that ACTUALLY exist in the
// Canadian market for this year/make/model. Used to populate the trim picker
// so the value selected always matches what the comp search expects
// (e.g. "Sport with EyeSight", not "Sport").
//
// The store is PERMANENT. A trim ladder for a past model year is a historical
// fact — a 2018 Q3 will never gain or lose a trim — so re-buying it every 30
// days was pure waste. Once a model is learned it is free forever.
//
// A live MarketCheck facet call happens ONLY when ?fetch=1 is passed, i.e. a
// human explicitly asked to learn a model we don't have yet. Normal page loads
// read the store and never spend a call.
app.get('/api/trims', strictLimiter, async (req, res) => {
  const year = (req.query.year || '').toString().trim()
  const make = (req.query.make || '').toString().trim()
  const model = (req.query.model || '').toString().trim()
  if (!make || !model) return res.status(400).json({ error: 'make and model required' })
  if (!MARKETCHECK_API_KEY) return res.json({ success: true, trims: [] })
  try {
    // A live lookup is spent only on a model MarketCheck actually lists for
    // this year+make (or when a dealer explicitly asks with ?fetch=1), so
    // made-up model names can't each cost a call.
    let allowLive = req.query.fetch === '1'
    if (!allowLive && /^\d{4}$/.test(year)) {
      const models = await mcModelsFor(year, make)
      allowLive = !!(models && (mcBodyFamily(models, model).length ||
        models.some(m => m.name.toLowerCase().replace(/[^a-z0-9]/g, '') === model.toLowerCase().replace(/[^a-z0-9]/g, ''))))
    }
    const trims = await mcTrimsFor(year, make, model, { allowLive })
    res.json({ success: true, trims: trims || [], known: trims !== null })
  } catch (err) {
    console.error('trims error:', err.message)
    res.json({ success: true, trims: [] })   // never block the form
  }
})

// GET /api/models?year=&make= — the model names MarketCheck lists for this
// year and make, so the picker's choice is exactly what the price search
// expects. Empty list → the client falls back to NHTSA's names.
app.get('/api/models', strictLimiter, async (req, res) => {
  const year = (req.query.year || '').toString().trim()
  const make = (req.query.make || '').toString().trim()
  if (!/^\d{4}$/.test(year) || !make || make.length > 40) return res.status(400).json({ error: 'year and make required' })
  try {
    const models = await mcModelsFor(year, make)
    if (!models) return res.json({ success: true, models: [], known: false })
    // Hide a bare base name ("Civic") when its body styles are listed
    // separately; the body-style names are what sellers recognise.
    const names = models.map(m => m.name)
    const shown = names.filter(n => !names.some(o => o !== n && mcBodyFamily([{ name: o }], n).length))
    shown.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    res.json({ success: true, models: shown, known: true })
  } catch (err) {
    console.error('models error:', err.message)
    res.json({ success: true, models: [], known: false })
  }
})

app.get('/api/vin/:vin', strictLimiter, async (req, res) => {
  const vin = req.params.vin.toUpperCase().trim()

  if (vin.length !== 17) {
    return res.status(400).json({ error: 'VIN must be 17 characters' })
  }

  try {
    const url = `https://vpic.nhtsa.dot.gov/api/vehicles/decodevinvalues/${vin}?format=json`
    const response = await fetch(url)
    const data = await response.json()
    const r = data.Results?.[0]

    if (!r || r.ErrorCode === '8') {
      return res.status(404).json({ error: 'VIN not found' })
    }

    // Map NHTSA fields to Vantage fields
    const engineParts = [
      r.DisplacementL ? `${parseFloat(r.DisplacementL).toFixed(1)}L` : '',
      r.EngineCylinders ? `${r.EngineCylinders}-Cylinder` : '',
      r.EngineConfiguration || '',
      r.FuelTypePrimary && r.FuelTypePrimary !== 'Gasoline' ? r.FuelTypePrimary : '',
    ].filter(Boolean)

    const decoded = {
      year:         r.ModelYear || '',
      make:         r.Make ? r.Make.charAt(0) + r.Make.slice(1).toLowerCase() : '',
      model:        r.Model || '',
      series:       r.Series || r.Trim || '',
      bodyType:     r.BodyClass || '',
      engine:       engineParts.join(' '),
      transmission: r.TransmissionStyle || '',
      drivetrain:   r.DriveType || '',
      doors:        r.Doors || '',
      extColour:    '',
      intColour:    '',
      // Extra data for logging
      _plant:       r.PlantCountry || '',
      _vin:         vin,
    }

    // ── Enrich with NeoVIN (cached, one paid decode per VIN ever) ──
    // NHTSA is weak on trim — often blank for Japanese/Korean makes. NeoVIN
    // returns the confirmed trim ("Sport with EyeSight"), drivetrain, engine and
    // colour, which is what the appraisal form actually needs. Only fills gaps /
    // upgrades weak values; never blanks out something NHTSA got right.
    try {
      const neo = await decodeVinRich(vin)
      if (neo) {
        if (neo.trim) decoded.series = neo.trim          // the big one
        if (neo.drivetrain) decoded.drivetrain = neo.drivetrain
        if (neo.engine) decoded.engine = neo.engine
        if (neo.transmission) decoded.transmission = neo.transmission
        if (neo.bodyType) decoded.bodyType = neo.bodyType
        // NOTE: colour is deliberately NOT auto-filled. Paint colour is not
        // encoded in the VIN for most makes, so NeoVIN infers it from a matched
        // build/listing record and is frequently WRONG (e.g. reports "Midnight
        // Black" for a white Sienna). A wrong colour propagates into the window
        // sticker and the ad, so the appraiser enters it from the actual car.
        // The decoder's guess is returned as a hint only.
        if (neo.extColour) decoded._extColourGuess = neo.extColour
        if (neo.intColour) decoded._intColourGuess = neo.intColour
        if (neo.year && !decoded.year) decoded.year = String(neo.year)
        if (neo.make && !decoded.make) decoded.make = neo.make
        if (neo.model && !decoded.model) decoded.model = neo.model
        decoded._decodeSource = 'neovin'
        if (neo.version) decoded._version = neo.version
        if (neo.msrp) decoded._msrp = neo.msrp
      }
    } catch (e) { /* NeoVIN optional — NHTSA result still returned */ }

    // Show MarketCheck's name for the model ("Civic Sedan", not "Civic") so
    // the trim list and the comp search line up with what the form shows.
    try {
      const rm = await resolveMcModel(decoded.year, decoded.make, decoded.model, decoded.bodyType)
      if (rm.display && rm.display !== decoded.model) {
        decoded._nhtsaModel = decoded.model
        decoded.model = rm.display
      }
    } catch { /* keep NHTSA's name */ }

    res.json({ success: true, data: decoded })
  } catch (err) {
    console.error('VIN decode error:', err.message)
    res.status(500).json({ error: 'VIN decode failed: ' + err.message })
  }
})

// ── CLAUDE AI — descriptions only ───────────────────────────────────
app.post('/api/claude', strictLimiter, async (req, res) => {
  const key = ANTHROPIC_KEY || req.headers['x-api-key'] || ''
  if (!key || key === 'YOUR_ANTHROPIC_API_KEY_HERE') {
    return res.status(400).json({
      error: 'Anthropic API key not configured. Open config.json and add your key to enable AI descriptions.'
    })
  }
  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(req.body),
    })
    const data = await response.json()
    res.json(data)
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// ── APPRAISALS & INVENTORY ───────────────────────────────────────────
// Records are stored as the whole object in a `data` column, with the fields we
// actually query promoted to real columns. The appraisal object has ~50 fields
// and grows as features are added; mapping each one by hand would mean a schema
// change every time, and any field I forgot would be silently dropped on save —
// exactly the quiet failure that's hardest to notice.

const DEALER_KEY = process.env.DEALER_KEY || 'default'

function rowToRecord(r) {
  // The stored object is the source of truth; the columns are for querying.
  const d = r.data || {}
  return { ...d, id: r.id, updatedAt: r.updated_at, createdAt: r.created_at,
           _updatedBy: r.updated_by || '', _createdBy: r.created_by || '' }
}

function makeCrud(table, promote) {
  return {
    async list() {
      const r = await pool.query(
        `SELECT * FROM ${table} WHERE dealer_key=$1 AND deleted_at IS NULL
         ORDER BY updated_at DESC LIMIT 2000`, [DEALER_KEY])
      return r.rows.map(rowToRecord)
    },
    async upsert(rec, user) {
      const cols = promote(rec)
      const names = Object.keys(cols)
      const setList = names.map(n => `${n}=EXCLUDED.${n}`).join(', ')
      const placeholders = names.map((_, i) => `$${i + 5}`).join(', ')
      await pool.query(
        `INSERT INTO ${table} (id, dealer_key, data, updated_by, ${names.join(', ')})
         VALUES ($1,$2,$3,$4,${placeholders})
         ON CONFLICT (id) DO UPDATE SET
           data=EXCLUDED.data, updated_by=EXCLUDED.updated_by,
           updated_at=now(), ${setList}`,
        [rec.id, DEALER_KEY, JSON.stringify(rec), user || '', ...names.map(n => cols[n])])
    },
    async remove(id) {
      // Soft delete: on a shared dataset one person shouldn't be able to
      // destroy another's work with a mis-tap.
      await pool.query(
        `UPDATE ${table} SET deleted_at=now() WHERE id=$1 AND dealer_key=$2`, [id, DEALER_KEY])
    },
  }
}

const num = v => { const n = Number(v); return Number.isFinite(n) ? Math.round(n) : null }

const appraisalsRepo = makeCrud('appraisals', a => ({
  vin: a.vin || '', year: a.year || '', make: a.make || '', model: a.model || '',
  series: a.series || '', odometer: num(a.odometer), status: a.status || 'in_progress',
  appraised_value: num(a.appraisedValue), suggested_buy: num(a.suggestedBuy),
  first_name: a.firstName || '', last_name: a.lastName || '',
  phone: a.phone || '', email: a.email || '',
  finalized_at: a.finalizedAt || null, finalized_by: a.finalizedBy || null,
}))

const vehiclesRepo = makeCrud('vehicles', v => ({
  vin: v.vin || '', year: v.year || '', make: v.make || '', model: v.model || '',
  series: v.series || '', odometer: num(v.odometer), status: v.status || 'available',
  stock_number: v.stockNumber || '', cost: num(v.cost), price: num(v.price),
}))

function mountCrud(path, repo) {
  app.get(`/api/${path}`, requireTeamKey, async (req, res) => {
    if (!pool) return res.json({ success: true, items: [], dbConnected: false })
    try { res.json({ success: true, dbConnected: true, items: await repo.list() }) }
    catch (e) { console.error(`GET ${path}:`, e.message); res.status(500).json({ error: 'Could not load' }) }
  })
  app.put(`/api/${path}/:id`, requireTeamKey, async (req, res) => {
    if (!pool) return res.status(503).json({ error: 'No database' })
    const rec = req.body && req.body.record
    if (!rec || !rec.id) return res.status(400).json({ error: 'record with id required' })
    if (rec.id !== req.params.id) return res.status(400).json({ error: 'id mismatch' })
    try {
      await repo.upsert(rec, (req.body.user || '').toString().slice(0, 80))
      res.json({ success: true })
    } catch (e) { console.error(`PUT ${path}:`, e.message); res.status(500).json({ error: 'Could not save' }) }
  })
  app.delete(`/api/${path}/:id`, requireTeamKey, async (req, res) => {
    if (!pool) return res.status(503).json({ error: 'No database' })
    try { await repo.remove(req.params.id); res.json({ success: true }) }
    catch (e) { console.error(`DELETE ${path}:`, e.message); res.status(500).json({ error: 'Could not delete' }) }
  })
}

mountCrud('appraisals', appraisalsRepo)
mountCrud('vehicles', vehiclesRepo)

// Record an access to personal data. Fire-and-forget: an audit write must
// never fail the request it's describing, or the log becomes a reason for the
// app to break.
function logAccess(req, action, { subject, subjectId, detail } = {}) {
  if (!pool) return
  const actor = req.clerkEmail || req.clerkUserId || 'team-key'
  pool.query(
    `INSERT INTO access_log(dealer_key, actor, actor_id, action, subject, subject_id, detail, ip)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [DEALER_KEY, actor, req.clerkUserId || '', action, subject || '', String(subjectId || ''),
     detail ? JSON.stringify(detail) : null, clientIp(req).slice(0, 45)]
  ).catch(e => console.error('access log:', e.message))
}

// ── Data retention ───────────────────────────────────────────────────
// An unconverted lead from two years ago is liability, not asset: it's personal
// data being held for no purpose, which PIPEDA asks us not to do. Rather than
// deleting the row and losing the ability to say how many enquiries we handled,
// the identifying fields are cleared and the rest kept. Runs daily; the window
// is configurable so it can be shortened without a deploy.
const RETENTION_DAYS = Number(process.env.LEAD_RETENTION_DAYS || 730)

async function anonymiseOldLeads() {
  if (!pool || !RETENTION_DAYS) return
  try {
    const r = await pool.query(
      `UPDATE pending_leads
          SET customer_name = NULL, customer_email = NULL, customer_phone = NULL,
              photos = NULL, anonymised_at = now()
        WHERE created_at < now() - ($1 || ' days')::interval
          AND anonymised_at IS NULL
          AND (customer_name IS NOT NULL OR customer_email IS NOT NULL OR customer_phone IS NOT NULL)`,
      [String(RETENTION_DAYS)]
    )
    if (r.rowCount) console.log(`   Retention: anonymised ${r.rowCount} lead(s) older than ${RETENTION_DAYS} days`)
  } catch (e) {
    console.error('retention sweep:', e.message)
  }
}

// ── Backup export ────────────────────────────────────────────────────
// Railway's managed backups need their Pro plan, so until that's on there is
// exactly one copy of this data. This produces a single file holding everything
// — appraisals, inventory, leads, settings, calibration history — that can be
// downloaded and kept somewhere else. Restoring is a manual job, but having the
// records at all is the part that matters.
app.get('/api/export', requireTeamKey, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' })
  // Every customer record leaving the system in one file — the most significant
  // disclosure available, so it's always recorded.
  logAccess(req, 'data.export', { subject: 'all' })
  try {
    const tables = ['appraisals', 'vehicles', 'pending_leads', 'dealer_settings',
                    'appraisal_calibration', 'dealer_fees', 'access_log']
    const out = {
      exportedAt: new Date().toISOString(),
      dealerKey: DEALER_KEY,
      note: 'Vantage backup. Keep somewhere other than the server this came from.',
      tables: {},
    }
    for (const t of tables) {
      try {
        const r = await pool.query(`SELECT * FROM ${t}`)
        out.tables[t] = r.rows
      } catch (e) {
        // A missing table shouldn't cost you the rest of the backup.
        out.tables[t] = { error: e.message }
      }
    }
    const stamp = new Date().toISOString().slice(0, 10)
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Content-Disposition', `attachment; filename="vantage-backup-${stamp}.json"`)
    res.send(JSON.stringify(out, null, 2))
  } catch (e) {
    console.error('export error:', e.message)
    res.status(500).json({ error: 'Could not build the export' })
  }
})

// Dealer settings — one row per dealership.
app.get('/api/dealer', requireTeamKey, async (req, res) => {
  if (!pool) return res.json({ success: true, settings: null })
  try {
    const r = await pool.query('SELECT settings FROM dealer_settings WHERE dealer_key=$1', [DEALER_KEY])
    res.json({ success: true, settings: r.rows[0]?.settings || null })
  } catch (e) { console.error('GET dealer:', e.message); res.status(500).json({ error: 'Could not load settings' }) }
})

app.put('/api/dealer', requireTeamKey, async (req, res) => {
  if (!pool) return res.status(503).json({ error: 'No database' })
  const settings = req.body && req.body.settings
  if (!settings || typeof settings !== 'object') return res.status(400).json({ error: 'settings required' })
  try {
    await pool.query(
      `INSERT INTO dealer_settings (dealer_key, settings, updated_by)
       VALUES ($1,$2,$3)
       ON CONFLICT (dealer_key) DO UPDATE SET settings=$2, updated_by=$3, updated_at=now()`,
      [DEALER_KEY, JSON.stringify(settings), (req.body.user || '').toString().slice(0, 80)])
    res.json({ success: true })
  } catch (e) { console.error('PUT dealer:', e.message); res.status(500).json({ error: 'Could not save settings' }) }
})

// ── CALIBRATION ──────────────────────────────────────────────────────
// Record what the appraiser actually committed to, alongside what each method
// predicted. Upserted on appraisal_id so revising an offer replaces the row
// rather than logging the same car twice.
app.post('/api/calibration', async (req, res) => {
  if (!pool) return res.json({ success: true, stored: false })
  const b = req.body || {}
  const final = Number(b.finalValue)
  if (!Number.isFinite(final) || final <= 0) return res.status(400).json({ error: 'finalValue required' })
  try {
    await pool.query(
      `INSERT INTO appraisal_calibration
        (appraisal_id, vin, year, make, model, trim, odometer, market_mid, comp_count,
         match_mode, formula_buy, ai_buy, final_value, appraiser)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       ON CONFLICT (appraisal_id) DO UPDATE SET
         final_value=$13, formula_buy=$11, ai_buy=$12, market_mid=$8,
         comp_count=$9, match_mode=$10, odometer=$7, created_at=now()`,
      [b.appraisalId || null, (b.vin || '').toUpperCase(), b.year || '', b.make || '', b.model || '',
       b.trim || '', Number(b.odometer) || null, Number(b.marketMid) || null,
       Number(b.compCount) || null, b.matchMode || '', Number(b.formulaBuy) || null,
       Number(b.aiBuy) || null, Math.round(final), b.appraiser || '']
    )
    res.json({ success: true, stored: true })
  } catch (e) {
    console.error('calibration write:', e.message)
    res.json({ success: true, stored: false })
  }
})

// How well each method tracks the appraiser's decision.
app.get('/api/calibration/summary', requireTeamKey, async (req, res) => {
  if (!pool) return res.json({ success: true, n: 0 })
  try {
    const r = await pool.query(
      `SELECT * FROM appraisal_calibration WHERE final_value > 0 ORDER BY created_at DESC LIMIT 1000`)
    const rows = r.rows
    const stat = key => {
      const xs = rows.filter(x => Number(x[key]) > 0)
      if (!xs.length) return null
      // Signed error shows bias (is the method habitually high or low);
      // absolute error shows accuracy regardless of direction.
      const errs = xs.map(x => (Number(x[key]) - Number(x.final_value)) / Number(x.final_value) * 100)
      const mean = errs.reduce((t, v) => t + v, 0) / errs.length
      const absMean = errs.reduce((t, v) => t + Math.abs(v), 0) / errs.length
      const sorted = [...errs].sort((a, b) => a - b)
      return {
        n: xs.length,
        bias: Math.round(mean * 10) / 10,          // + = predicts above what we pay
        avgError: Math.round(absMean * 10) / 10,   // typical distance either way
        median: Math.round(sorted[Math.floor(sorted.length / 2)] * 10) / 10,
        within5: Math.round(errs.filter(v => Math.abs(v) <= 5).length / errs.length * 100),
      }
    }
    res.json({ success: true, n: rows.length, formula: stat('formula_buy'), ai: stat('ai_buy'),
      recent: rows.slice(0, 25).map(x => ({
        vin: x.vin, vehicle: [x.year, x.make, x.model, x.trim].filter(Boolean).join(' '),
        odometer: x.odometer, formulaBuy: x.formula_buy, aiBuy: x.ai_buy,
        finalValue: x.final_value, createdAt: x.created_at })) })
  } catch (e) {
    console.error('calibration summary:', e.message)
    res.status(500).json({ error: 'Could not load calibration' })
  }
})

// ── AI APPRAISAL ─────────────────────────────────────────────────────
// Claude writes the appraised number and the reasoning behind it, grounded in
// the actual comparable listings we just pulled. Two deliberate guardrails:
//   1. It only ever sees real comps — it is never asked to recall market prices
//      from memory, which is where a language model would invent numbers.
//   2. Its number is sanity-checked against the comp range. If it lands outside,
//      we return it flagged rather than silently trusting it.
app.post('/api/appraise', strictLimiter, async (req, res) => {
  const key = ANTHROPIC_KEY || ''
  if (!key || key === 'YOUR_ANTHROPIC_API_KEY_HERE') {
    return res.status(400).json({ error: 'Anthropic API key not configured.' })
  }
  const b = req.body || {}
  const v = b.vehicle || {}
  const m = b.market || {}
  const comps = Array.isArray(m.comps) ? m.comps.slice(0, 25) : []
  if (!comps.length) return res.status(400).json({ error: 'No comparable listings to appraise against.' })

  // Market-wide repricing signal. One dealer cutting is noise; most of the
  // market cutting means asking prices are ahead of what buyers will pay, and a
  // valuation built on today's asks will be too high.
  const repriced = comps.filter(c => Number.isFinite(c.priceChangePct) && c.priceChangePct !== 0)
  const cut = repriced.filter(c => c.priceChangePct < 0)
  const cutShare = comps.length ? Math.round((cut.length / comps.length) * 100) : 0
  const avgCut = cut.length
    ? Math.round(cut.reduce((t, c) => t + Math.abs(c.priceChangePct), 0) / cut.length * 10) / 10
    : 0
  const priceTrendLine = repriced.length
    ? `${cut.length} of ${comps.length} comparables have CUT their asking price (${cutShare}% of the set), averaging ${avgCut}% off. ${repriced.length - cut.length} raised.`
    : 'No comparables show a price change on record.'

  const compLines = comps.map(c =>
    `- ${c.year || ''} ${c.make || ''} ${c.model || ''} ${c.trim || ''} | ${
      Number.isFinite(c.mileage) ? c.mileage.toLocaleString('en-CA') + ' km' : 'km n/a'} | $${
      Number.isFinite(c.price) ? c.price.toLocaleString('en-CA') : '?'}${
      c.daysListed != null ? ` | ${c.daysListed}d listed` : ''}${c.certified ? ' | certified' : ''}${
      Number.isFinite(c.priceChangePct) && c.priceChangePct !== 0
        ? ` | repriced ${c.priceChangePct > 0 ? '+' : ''}${c.priceChangePct}%${c.prevPrice ? ` from $${Number(c.prevPrice).toLocaleString('en-CA')}` : ''}`
        : ''}`
  ).join('\n')

  const prompt = `You are appraising a used vehicle for a Canadian dealership that will BUY it and resell it.

SUBJECT VEHICLE
${v.year || ''} ${v.make || ''} ${v.model || ''} ${v.trim || ''}
Odometer: ${v.odometer ? Number(v.odometer).toLocaleString('en-CA') + ' km' : 'not provided'}
${v.condition ? `Condition noted: ${v.condition}` : ''}${v.accident ? `\nAccident history: ${v.accident}` : ''}${v.notes ? `\nAppraiser notes: ${v.notes}` : ''}

LIVE COMPARABLE LISTINGS (active retail asking prices, same market, pulled just now)
${compLines}

PRICE MOVEMENT
${priceTrendLine}

MARKET SUMMARY
Retail asking band: low $${m.marketLow || '?'} / mid $${m.marketMid || '?'} / high $${m.marketHigh || '?'}
Comps used: ${m.count || comps.length}${m.medianCompMileage ? ` | median comp odometer: ${Number(m.medianCompMileage).toLocaleString('en-CA')} km` : ''}${m.medianDaysListed ? ` | median days listed: ${m.medianDaysListed}` : ''}

TASK
Work only from the listings above — do not use remembered prices. Reason about how the
subject's odometer compares to the comps, how quickly this segment is moving, and any
condition or accident disclosure.

Weigh the price movement carefully. Asking prices are what sellers WANT, not what buyers
pay. If a large share of the set has cut prices, the asks are ahead of the market and the
band above overstates real value — price the buy number accordingly and say so plainly in
your reasoning. If prices are steady or rising, the band is trustworthy.

Then give:
  retail — what this vehicle realistically RETAILS for here
  buy — the maximum the dealer should PAY, leaving normal recon and margin
  reasoning — 2-4 sentences a manager can read and act on, in plain language
  confidence — "High", "Medium" or "Low" based on how many comps and how well they match

Respond with ONLY raw JSON, no markdown fences:
{"retail": 12345, "buy": 12345, "reasoning": "...", "confidence": "Medium"}`

  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 900,
        messages: [{ role: 'user', content: prompt }],
      }),
    })
    const data = await r.json()
    if (data.error) return res.status(502).json({ error: data.error.message || 'AI request failed' })
    const text = (data.content || []).filter(x => x.type === 'text').map(x => x.text).join('').trim()
    let out
    try { out = JSON.parse(text.replace(/```json|```/g, '').trim()) }
    catch { return res.status(502).json({ error: 'AI returned an unreadable response.' }) }

    const retail = Number(out.retail), buy = Number(out.buy)
    if (!Number.isFinite(retail) || !Number.isFinite(buy)) {
      return res.status(502).json({ error: 'AI did not return usable numbers.' })
    }
    // Sanity check against the real comps — a value far outside the observed
    // range is reported as suspect rather than presented as fact.
    const prices = comps.map(c => c.price).filter(Number.isFinite)
    const lo = Math.min(...prices), hi = Math.max(...prices)
    const outOfBand = prices.length ? (retail < lo * 0.6 || retail > hi * 1.25 || buy > retail) : false

    res.json({
      success: true,
      retail: Math.round(retail),
      buy: Math.round(buy),
      reasoning: String(out.reasoning || '').slice(0, 1200),
      confidence: ['High', 'Medium', 'Low'].includes(out.confidence) ? out.confidence : 'Medium',
      outOfBand,
      compsUsed: comps.length,
      generatedAt: new Date().toISOString(),
    })
  } catch (err) {
    console.error('appraise error:', err.message)
    res.status(500).json({ error: 'Appraisal failed.' })
  }
})

// ── VINAUDIT MARKET LISTINGS — Canadian comps, active + dropped blend ──
// Helpers (pure, testable)
function percentile(sorted, p) {
  if (sorted.length === 0) return null
  if (sorted.length === 1) return sorted[0]
  const idx = (sorted.length - 1) * p
  const lo = Math.floor(idx), hi = Math.ceil(idx)
  if (lo === hi) return sorted[lo]
  return Math.round(sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo))
}

// Compute the market band from MAPPED comp objects (price/mileage/days) — i.e.
// the exact comps shown to the user, so the numbers always match the table.
// Normalize a drivetrain string to a canonical bucket: 'awd', '2wd', or null.
// The meaningful price split is AWD/4WD vs everything else (FWD/RWD/2WD).
// NHTSA reports "4x2" (two-wheel) and "4x4" (four-wheel); dealers write
// FWD/AWD/etc. We bucket to awd vs 2wd so a FWD subject excludes AWD comps.
function normalizeDrive(s) {
  const t = (s || '').toString().toLowerCase()
  if (!t) return null
  if (/\b(awd|all.?wheel|4wd|4x4|four.?wheel|quattro|4motion|xdrive|4matic|sh.?awd)\b/.test(t)) return 'awd'
  if (/\b(fwd|front.?wheel|rwd|rear.?wheel|2wd|4x2|front|rear)\b/.test(t)) return '2wd'
  return null
}
// Detect drivetrain from a comp's free-text title/trim.
function detectDrive(text) {
  return normalizeDrive(text)
}

// Reduce a trim string to a clean token set for matching, dropping drivetrain
// and package noise so "LE FWD" and "LE w/Tech" both reduce to "le".
function normalizeTrim(s) {
  let t = (s || '').toString().toLowerCase()
  if (!t) return ''
  t = t
    // Drivetrain isn't trim — handled by its own filter.
    .replace(/\b(awd|fwd|rwd|4wd|2wd|4x4|4x2|all.?wheel|front.?wheel|rear.?wheel)\b/g, ' ')
    // Driver-assist / option packages that ride along with EVERY trim of a model
    // (Subaru EyeSight, Honda Sensing, Toyota Safety Sense...). Left in, they
    // become shared tokens that make unlike trims look alike.
    .replace(/\b(with|w)\s*\/?\s*(eyesight|sensing|safety\s*sense|technology|tech)\b.*$/g, ' ')
    .replace(/\bw\/.*$/g, ' ')
    // Body/transmission/market noise only. NOTE: do NOT strip words that are
    // real trim names on some makes — 'Convenience', 'Premium', 'Plus' and
    // 'Touring' are Subaru/Honda trims, and removing them collapsed distinct
    // trims into the same token set (a Convenience matched every EyeSight car).
    .replace(/\b(package|pkg|cvt|automatic|sedan|hatchback|coupe|wagon|us|canada|source)\b/g, ' ')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return t
}
// True if the comp's normalized trim contains the subject trim token (whole-word).
function trimContains(compTrim, subjectTrim) {
  if (!subjectTrim) return true
  const tokens = compTrim.split(' ').filter(Boolean)
  const want = subjectTrim.split(' ').filter(Boolean)
  // require every subject token to appear in the comp trim tokens
  return want.every(w => tokens.includes(w))
}

// Remove price outliers so a few loaded/new high-trim units (or a stray cheap
// salvage) don't distort the band. Uses median ± k·MAD (median absolute
// deviation), which is robust to skew unlike mean/stddev. Only applied when we
// have enough comps to make a stable median (>= 8); below that every comp counts.
// Returns the kept comps (always >= 3 so we never wipe the set on a tight match).
function filterPriceOutliers(comps) {
  const priced = comps.filter(c => Number.isFinite(c.price) && c.price >= 1000)
  if (priced.length < 8) return comps
  const prices = priced.map(c => c.price).sort((a, b) => a - b)
  const median = percentile(prices, 0.50)
  const absDevs = prices.map(p => Math.abs(p - median)).sort((a, b) => a - b)
  let mad = percentile(absDevs, 0.50)
  // Guard: if MAD is tiny (very tight cluster), fall back to a % band so we
  // don't over-trim a legitimately consistent market.
  const floor = median * 0.18
  if (!mad || mad < floor) mad = floor
  const k = 3.0   // keep within 3 MADs of the median (~robust 99% band)
  const lo = median - k * mad
  const hi = median + k * mad
  const kept = comps.filter(c => !Number.isFinite(c.price) || (c.price >= lo && c.price <= hi))
  // Safety: never trim below 3 comps or below ~60% of the set.
  const keptPriced = kept.filter(c => Number.isFinite(c.price) && c.price >= 1000)
  if (keptPriced.length < Math.max(3, Math.floor(priced.length * 0.5))) return comps
  return kept
}

function computeMarketFromComps(comps) {
  const priced = comps.filter(c => Number.isFinite(c.price) && c.price >= 1000)
  if (priced.length === 0) return null
  const prices = priced.map(c => c.price).sort((a, b) => a - b)
  const miles = priced.map(c => c.mileage).filter(Number.isFinite).sort((a, b) => a - b)
  const daysArr = priced.map(c => c.days).filter(Number.isFinite).sort((a, b) => a - b)
  return {
    comps: priced.length,
    // Use the interquartile core (25th/50th/75th) so the headline band reflects
    // the bulk of the market rather than the extreme tails — after outlier
    // removal this keeps Low/Mid/High consistent with the comps actually shown.
    low: percentile(prices, 0.25),
    mid: percentile(prices, 0.50),
    high: percentile(prices, 0.75),
    avg: Math.round(prices.reduce((s, p) => s + p, 0) / prices.length),
    medianCompMileage: miles.length ? percentile(miles, 0.50) : null,
    medianDaysSeen: daysArr.length ? percentile(daysArr, 0.50) : null,
    certifiedShare: Math.round(priced.filter(c => c.certified).length / priced.length * 100),
  }
}

function computeSoldStatsFromComps(comps) {
  const priced = comps.filter(c => Number.isFinite(c.price) && c.price >= 1000)
  if (priced.length === 0) return { count: 0, avgPrice: null, medianPrice: null, avgDts: null, avgOdo: null }
  const prices = priced.map(c => c.price).sort((a, b) => a - b)
  const dts = priced.map(c => c.days).filter(Number.isFinite)
  const odos = priced.map(c => c.mileage).filter(Number.isFinite)
  const avg = a => a.length ? Math.round(a.reduce((s, n) => s + n, 0) / a.length) : null
  return {
    count: priced.length,
    avgPrice: avg(prices),
    medianPrice: percentile(prices, 0.50),
    avgDts: avg(dts),
    avgOdo: avg(odos),
  }
}

function computeMarket(listings) {
  const priced = listings
    .map(l => ({
      price: Number(l.listing_price),
      mileage: Number(l.listing_mileage) || null,
      days: Number(l.days_seen) || null,
      cert: !!l.certified_flag,
    }))
    .filter(l => l.price >= 1000 && Number.isFinite(l.price))
  if (priced.length === 0) return null
  const prices = priced.map(l => l.price).sort((a, b) => a - b)
  const miles = priced.map(l => l.mileage).filter(Number.isFinite).sort((a, b) => a - b)
  const daysArr = priced.map(l => l.days).filter(Number.isFinite).sort((a, b) => a - b)
  return {
    comps: priced.length,
    low: percentile(prices, 0.10),
    mid: percentile(prices, 0.50),
    high: percentile(prices, 0.90),
    avg: Math.round(prices.reduce((s, p) => s + p, 0) / prices.length),
    medianCompMileage: miles.length ? percentile(miles, 0.50) : null,
    medianDaysSeen: daysArr.length ? percentile(daysArr, 0.50) : null,
    certifiedShare: Math.round(priced.filter(l => l.cert).length / priced.length * 100),
  }
}

// Stats for SOLD (dropped) listings, kept SEPARATE from the active market math.
// Sold cars must never feed Low/Mid/High or the active median — they're shown
// in their own panel (avg sold price, avg days-to-sell, avg odometer) the way
// Sold listings are segregated from active ones.
function computeSoldStats(listings) {
  const rows = listings
    .map(l => ({
      price: Number(l.listing_price),
      mileage: Number(l.listing_mileage) || null,
      dts: Number(l.days_seen) || null,   // days the car was listed before dropping = days-to-sell proxy
    }))
    .filter(l => l.price >= 1000 && Number.isFinite(l.price))
  if (rows.length === 0) return { count: 0, avgPrice: null, avgDts: null, avgOdo: null, medianPrice: null }
  const avg = arr => arr.length ? Math.round(arr.reduce((s, n) => s + n, 0) / arr.length) : null
  const prices = rows.map(r => r.price).sort((a, b) => a - b)
  const miles = rows.map(r => r.mileage).filter(Number.isFinite)
  const dtsArr = rows.map(r => r.dts).filter(Number.isFinite)
  return {
    count: rows.length,
    avgPrice: avg(prices),
    medianPrice: percentile(prices, 0.50),
    avgDts: avg(dtsArr),
    avgOdo: avg(miles),
  }
}

// Market Day Supply: how many days the local market would take to
// sell through current ACTIVE comparable inventory at the recent rate of sale.
//   MDS = (active comparable listings ÷ sold in the window) × window_days
// Lower = sells fast / liquid; higher = slow mover. Returns null if we can't
// measure a sales rate (no sold comps in the window).
function marketDaySupply(activeCount, soldInWindow, windowDays = 45) {
  if (!soldInWindow || soldInWindow <= 0) return null
  return Math.round((activeCount / soldInWindow) * windowDays)
}

// ── MARKET DATA PROVIDER ─────────────────────────────────────────────
// Switchable data source. VinAudit is left dormant (set MARKET_PROVIDER=vinaudit
// to revert). MarketCheck is the active provider. Both fetch functions return
// listings in the SAME field shape (VinAudit's), so mapComp() and all downstream
// logic (dedup, filtering, stats, MDS) work unchanged regardless of provider.
const MARKET_PROVIDER = (process.env.MARKET_PROVIDER || 'marketcheck').toLowerCase()
const MARKETCHECK_API_KEY = process.env.MARKETCHECK_API_KEY || ''
// Google Apps Script web-app URL that emails the team when a lead arrives.
// Unset = no notifications, everything else unaffected.
const LEAD_WEBHOOK_URL = process.env.LEAD_WEBHOOK_URL || ''

// Lead alerts by email through Zoho (sell@tradelane.ca). Until SMTP_USER and
// SMTP_PASS are both set, alerts keep going through LEAD_WEBHOOK_URL as before.
// Zoho's Canadian data centre is smtp.zohocloud.ca; set SMTP_HOST if needed.
const SMTP_HOST = process.env.SMTP_HOST || 'smtp.zoho.com'
const SMTP_PORT = Number(process.env.SMTP_PORT || 465)
const SMTP_USER = process.env.SMTP_USER || ''
const SMTP_PASS = process.env.SMTP_PASS || ''
const LEAD_ALERT_TO = process.env.LEAD_ALERT_TO || 'sell@tradelane.ca'
const leadMailer = SMTP_USER && SMTP_PASS
  ? nodemailer.createTransport({
      host: SMTP_HOST, port: SMTP_PORT, secure: SMTP_PORT === 465,
      auth: { user: SMTP_USER, pass: SMTP_PASS },
    })
  : null

function leadEmailText(s) {
  const money = n => (n || n === 0) ? '$' + Number(n).toLocaleString('en-CA') : ''
  const lines = [
    s.updated ? 'UPDATED LEAD (customer corrected details)' : 'New trade-in lead',
    s.updated && s.changes ? 'Changes: ' + s.changes : '',
    '',
    'Vehicle: ' + (s.vehicle || ''),
    s.vin ? 'VIN: ' + s.vin : '',
    s.odometer ? 'Odometer: ' + s.odometer : '',
    '',
    'Name: ' + (s.customerName || ''),
    'Phone: ' + (s.customerPhone || ''),
    'Email: ' + (s.customerEmail || ''),
    s.postal ? 'Postal code: ' + s.postal : '',
    '',
    'Customer was shown: ' + (s.customerShown || ''),
    s.withheld ? 'Offer withheld (specialist follow-up)' : (s.offer ? 'Offer: ' + money(s.offer) : ''),
    s.marketMid ? 'Market mid (context only): ' + money(s.marketMid) : '',
    s.confidence ? 'Confidence: ' + s.confidence + (s.thinMarket ? ' (thin market)' : '') : '',
    '',
    s.source ? 'Source: ' + s.source : '',
    s.leadId ? 'Lead ID: ' + s.leadId : '',
    'Submitted: ' + (s.submittedAt || ''),
  ]
  return lines.filter((l, i) => l !== '' || (i > 0 && lines[i - 1] !== '')).join('\n')
}

function photoAttachments(photos) {
  return (photos || []).map((p, i) => {
    const m = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(String(p || ''))
    if (!m) return null
    const ext = (m[1].split('/')[1] || 'jpg').replace('jpeg', 'jpg').replace(/[^a-z0-9]/gi, '')
    return { filename: `photo-${i + 1}.${ext}`, content: Buffer.from(m[2], 'base64'), contentType: m[1] }
  }).filter(Boolean)
}
// Instant acknowledgement to the seller. Makes no promise about how fast an
// offer comes and says nothing the team hasn't confirmed: free, no obligation,
// we'll be in touch, reply if anything changed.
const looksLikeEmail = v => typeof v === 'string' && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(v)
function sellerAutoReplyText(s) {
  const money = n => (n || n === 0) ? '$' + Number(n).toLocaleString('en-CA') : ''
  const first = String(s.customerName || '').trim().split(/\s+/)[0] || 'there'
  const car = s.vehicle ? `your ${s.vehicle}` : 'your car'
  const lines = [
    `Hi ${first},`,
    '',
    `Thanks for asking TradeLane about ${car}. We've received your details.`,
    '',
    s.withheld
      ? 'Your car needs a closer look before we put a number on it, so someone from our team will contact you to go over it.'
      : s.offerRange
        ? `Your estimate was ${money(s.offerRange.low)} to ${money(s.offerRange.high)}. ${money(s.offerRange.low)} is our starting offer, and it can go up after a quick inspection and a call with us. It's based on similar cars listed near you.`
        : `The estimate on your screen was ${money(s.offer)}. It's based on similar cars listed near you, and we confirm the final number after a quick look at the car.`,
    '',
    "Next, we'll contact you to confirm a few details and arrange a quick inspection. Pickup is free anywhere in the GTA, and we pay by cheque the same day. The estimate is free and there's no obligation to sell.",
    '',
    "If anything has changed, like the mileage, damage or a loan on the car, just reply to this email.",
    '',
    'TradeLane',
    'sell@tradelane.ca',
    'https://tradelane.ca',
  ]
  return lines.join('\n')
}

function partialLeadText(r) {
  const vehicle = [r.year, r.make, r.model, r.trim].filter(Boolean).join(' ')
  const stepName = { vehicle: 'Vehicle', details: 'Condition', contact: 'Contact details' }[r.step] || r.step || ''
  return [
    'Unfinished estimate: the visitor left before tapping "Get my offer".',
    '',
    'Vehicle: ' + (vehicle || 'not entered'),
    r.vin ? 'VIN: ' + r.vin : '',
    r.odometer ? 'Odometer: ' + Number(r.odometer).toLocaleString('en-CA') + ' km' : '',
    r.postal ? 'Area: ' + r.postal : '',
    '',
    'Name: ' + (r.customer_name || ''),
    'Phone: ' + (r.customer_phone || ''),
    'Email: ' + (r.customer_email || ''),
    '',
    'Last step reached: ' + stepName,
    r.source ? 'Source: ' + r.source : '',
    'Last activity: ' + new Date(r.updated_at).toLocaleString('en-CA', { timeZone: 'America/Toronto' }),
    '',
    'No offer was calculated. Price it in Vantage before calling.',
  ].filter((l, i, a) => l !== '' || (i > 0 && a[i - 1] !== '')).join('\n')
}

const MC_HOST = 'https://api.marketcheck.com/v2'
// ── MarketCheck call accounting ──────────────────────────────────────
// Every HTTP request to MarketCheck draws from the same monthly quota (500 on
// the free tier), so every call site goes through this wrapper. The counter
// lives in Postgres because Railway restarts would wipe an in-memory one.
function bumpMcCalls() {
  if (!pool) return
  const month = new Date().toISOString().slice(0, 7)   // '2026-08'
  pool.query(
    `INSERT INTO mc_call_log (month, calls) VALUES ($1, 1)
     ON CONFLICT (month) DO UPDATE SET calls = mc_call_log.calls + 1`,
    [month]
  ).catch(() => {})
}
async function mcCallsThisMonth() {
  if (!pool) return 0
  try {
    const r = await pool.query(`SELECT calls FROM mc_call_log WHERE month = $1`, [new Date().toISOString().slice(0, 7)])
    return Number(r.rows[0]?.calls) || 0
  } catch { return 0 }
}
function mcFetch(url) { bumpMcCalls(); return fetch(url) }

// MarketCheck returns 429 for TWO different conditions and only the response
// body distinguishes them: a per-second rate limit (wait ~1s and retry) versus
// the monthly quota being exhausted (nothing works until the 1st of the month).
// Throwing a bare "HTTP 429" made these indistinguishable and surfaced to the
// appraiser as "Server error 500", which says nothing actionable.
async function mcErrorMessage(r) {
  let detail = ''
  try {
    const body = await r.clone().json()
    detail = (body && (body.message || body.error || body.Message)) || ''
  } catch { /* non-JSON error body */ }
  if (r.status === 429) {
    const quota = /quota|monthly|exhaust/i.test(detail)
    return quota
      ? 'MARKETCHECK_QUOTA_EXHAUSTED: monthly API quota is used up; resets on the 1st'
      : 'MARKETCHECK_RATE_LIMITED: too many requests per second; retry shortly'
  }
  if (r.status === 401 || r.status === 403) return 'MARKETCHECK_AUTH: API key rejected'
  return `MarketCheck HTTP ${r.status}${detail ? ` — ${detail}` : ''}`
}

// ── MarketCheck's own model and trim names ───────────────────────────
// NHTSA calls a 2019 Civic "Civic". MarketCheck lists the same car as
// "Civic Sedan", "Civic Hatchback" or "Civic Coupe", and its model filter is an
// exact match: searching "Civic" near Toronto found 1 car where 167 were
// listed, so the TradeLane estimate was withheld. The fix is to use
// MarketCheck's names everywhere: the model picker shows them, the VIN decode
// maps to them, and the price search sends them.
//
// The names are learned with one facet call per year+make (models) and one per
// year+make+model (trims), and kept for good: a past model year's lineup and
// trim ladder never change. An empty answer is retried after a day. Live
// lookups stop at the same 80% budget line as leads, and at a daily cap, so a
// script hammering the public endpoints can't drain the quota.
const MC_BODY_SUFFIX = /^(sedan|hatchback|hatch|coupe|convertible|cabriolet|wagon|sportback|roadster|[2-5][- ]?door)$/i
const FACET_EMPTY_RETRY_HOURS = 24
const FACET_DAILY_CAP = Number(process.env.FACET_DAILY_CAP || 40)
const facetDay = { day: '', count: 0 }
const facetInflight = new Map()

async function readFacetCache(key) {
  if (!pool) return null
  try {
    const r = await pool.query(`SELECT market, cached_at FROM market_cache WHERE cache_key=$1`, [key])
    const row = r.rows[0]
    if (!row) return null
    const m = row.market || {}
    if (m.empty && Date.now() - new Date(row.cached_at).getTime() > FACET_EMPTY_RETRY_HOURS * 3600e3) return null
    return m
  } catch { return null }
}
async function writeFacetCache(key, value) {
  if (!pool) return
  try {
    await pool.query(
      `INSERT INTO market_cache(cache_key, market, cached_at) VALUES($1,$2,now())
       ON CONFLICT (cache_key) DO UPDATE SET market=$2, cached_at=now()`,
      [key, JSON.stringify(value)]
    )
  } catch {}
}
// May this request spend a live facet call? Same reserve as the lead path,
// plus a per-day ceiling (each distinct year+make or model costs one call
// once, so 40 a day is far more than real traffic needs).
async function facetCallAllowed() {
  const today = new Date().toISOString().slice(0, 10)
  if (facetDay.day !== today) { facetDay.day = today; facetDay.count = 0 }
  if (facetDay.count >= FACET_DAILY_CAP) {
    console.warn(`facet lookup GATED (daily cap ${FACET_DAILY_CAP})`)
    return false
  }
  const used = await mcCallsThisMonth()
  if (used >= Math.floor(MC_MONTHLY_BUDGET * MC_LEAD_CUTOFF_PCT)) {
    console.warn(`facet lookup GATED (budget): ${used}/${MC_MONTHLY_BUDGET}`)
    return false
  }
  facetDay.count++
  return true
}
// Two visitors picking the same make at once share one call.
function facetOnce(key, fn) {
  if (facetInflight.has(key)) return facetInflight.get(key)
  const p = fn().finally(() => facetInflight.delete(key))
  facetInflight.set(key, p)
  return p
}
async function mcFacet(params, facet) {
  const q = new URLSearchParams({
    api_key: MARKETCHECK_API_KEY, country: 'CA', car_type: 'used', rows: '1',
    facets: `${facet}|0|100|1`, ...params,
  })
  const r = await mcFetch(`${MC_HOST}/search/car/active?${q.toString()}`)
  if (!r.ok) throw new Error(await mcErrorMessage(r))
  const d = await r.json()
  return ((d.facets && d.facets[facet]) || [])
    .filter(f => f && f.item)
    .map(f => ({ name: String(f.item), count: Number(f.count) || 0 }))
}

// [{ name, count }] most-listed first, or null when it can't be learned now.
async function mcModelsFor(year, make) {
  const y = String(year || '').trim()
  const mk = String(make || '').trim()
  if (!/^\d{4}$/.test(y) || !mk || mk.length > 40 || !MARKETCHECK_API_KEY) return null
  const key = `models|${y}|${mk}`.toLowerCase()
  const hit = await readFacetCache(key)
  if (hit) return hit.models || []
  return facetOnce(key, async () => {
    if (!(await facetCallAllowed())) return null
    try {
      const models = await mcFacet({ year: y, make: mk }, 'model')
      await writeFacetCache(key, models.length ? { models } : { models: [], empty: true })
      return models
    } catch (e) { console.error('models facet error:', e.message); return null }
  })
}

// The MarketCheck models that are this model in another body style:
// "Civic" → Civic Sedan, Civic Hatchback, Civic Coupe (and plain Civic).
// Only body-style suffixes count, so "Santa Fe" never pulls in "Santa Fe Sport"
// and "Range Rover" never pulls in "Range Rover Velar".
function mcBodyFamily(models, model) {
  const m = String(model || '').toLowerCase().trim()
  if (!m) return []
  return (models || []).filter(x => {
    const n = x.name.toLowerCase()
    if (n === m) return true
    if (!n.startsWith(m + ' ')) return false
    return MC_BODY_SUFFIX.test(n.slice(m.length + 1).trim())
  })
}
function bodyPattern(bodyType) {
  const b = String(bodyType || '').toLowerCase()
  if (/hatch|liftback/.test(b)) return /hatch/
  if (/sedan|saloon/.test(b)) return /sedan/
  if (/coupe/.test(b)) return /coupe/
  if (/convertible|cabrio/.test(b)) return /convertible|cabriolet/
  if (/wagon/.test(b)) return /wagon/
  return null
}
// Pure: { search, display }. `search` may join several names with commas,
// which MarketCheck's model filter accepts; `display` is one name for a form.
function pickMcModel(models, model, bodyType) {
  const raw = String(model || '').trim()
  const same = { search: raw, display: raw }
  if (!raw || raw.includes(',') || !models || !models.length) return same
  const fam = mcBodyFamily(models, raw)
  if (!fam.length) {
    // Case or spacing differs ("CR-V" vs "CR V") but it's the same name.
    const norm = s => s.toLowerCase().replace(/[^a-z0-9]/g, '')
    const loose = models.find(x => norm(x.name) === norm(raw))
    return loose ? { search: loose.name, display: loose.name } : same
  }
  if (fam.length === 1) return { search: fam[0].name, display: fam[0].name }
  const re = bodyPattern(bodyType)
  if (re) {
    const hit = fam
      .filter(x => re.test(x.name.toLowerCase().slice(raw.length)))
      .sort((a, b) => b.count - a.count)[0]
    if (hit) return { search: hit.name, display: hit.name }
  }
  // Body style unknown: search the whole family so nothing is missed. The
  // form keeps the name it was given, since no one name is right.
  return { search: fam.map(x => x.name).join(','), display: raw }
}
async function resolveMcModel(year, make, model, bodyType) {
  const raw = String(model || '').trim()
  if (!raw || raw.includes(',')) return { search: raw, display: raw }
  const models = await mcModelsFor(year, make)
  return pickMcModel(models, raw, bodyType)
}

// [trim names] most-listed first, or null when it can't be learned now.
// `allowLive` is false when the caller hasn't shown this is a real model.
async function mcTrimsFor(year, make, model, { allowLive = true } = {}) {
  const y = String(year || '').trim()
  const mk = String(make || '').trim()
  const md = String(model || '').trim()
  if (!mk || !md || !MARKETCHECK_API_KEY) return null
  const key = `trims|${y}|${mk}|${md}`.toLowerCase()
  const hit = await readFacetCache(key)
  if (hit) return hit.trims || []
  if (!allowLive) return null
  return facetOnce(key, async () => {
    const { search } = await resolveMcModel(y, mk, md, '')
    if (!(await facetCallAllowed())) return null
    try {
      const params = { make: mk, model: search || md }
      if (/^\d{4}$/.test(y)) params.year = y
      const trims = (await mcFacet(params, 'trim')).map(t => t.name)
      await writeFacetCache(key, trims.length ? { trims } : { trims: [], empty: true })
      return trims
    } catch (e) { console.error('trims facet error:', e.message); return null }
  })
}

// Minimal FSA→lat/long resolver. MarketCheck searches by lat/long + radius; the
// customer's FSA (first 3 of postal) is enough to anchor the local market.
// A few high-value GTA FSAs are pinned precisely; else a province-letter bucket;
// else central Toronto.
const FSA_POINTS = {
  M: [43.6532, -79.3832], L: [43.70, -79.50], K: [45.40, -75.70], N: [43.00, -81.20],
  P: [46.50, -80.90],
}
function fsaToPoint(postal) {
  const fsa = (postal || '').trim().toUpperCase().slice(0, 3)
  const precise = {
    'M6H': [43.6690, -79.4300], 'M5V': [43.6426, -79.3986], 'M4C': [43.6890, -79.3120],
    'L4C': [43.8830, -79.4400], 'L5B': [43.5890, -79.6440], 'L6T': [43.7160, -79.6900],
  }
  if (precise[fsa]) return precise[fsa]
  return FSA_POINTS[fsa[0]] || [43.6532, -79.3832]
}

// Fetch from MarketCheck and normalize each listing into VinAudit's field shape
// so the rest of the pipeline is provider-agnostic. Filters to USED inventory
// (excludes new-car MSRP listings, which would inflate the market mid).
// NeoVIN toggle. Default ON for best accuracy (confirmed trim/drivetrain →
// tightest comps). Set USE_NEOVIN=false to run decode-free (pure NHTSA YMMT) —
// useful for conserving free-tier calls during testing.
// Bump to retire decodes captured under older, buggier parsing.
const DECODE_VERSION = 2
const USE_NEOVIN = (process.env.USE_NEOVIN || 'true').toLowerCase() !== 'false'

// ── VIN DECODE (NeoVIN-first, cached, with NHTSA fallback) ──────────
// Returns { year, make, model, trim, drivetrain, source }. Strategy:
//   1. Postgres cache (a VIN's decode never changes — free forever after first)
//   2. NeoVIN via MarketCheck ($0.08/call, but cached so paid once per VIN)
//   3. NHTSA YMMT (free floor — weak/blank trim, but always available)
// NeoVIN gives confirmed trim + drivetrain, which we feed into the MarketCheck
// search for a tight, correct comp set instead of an all-YMMT pull.
async function decodeVinNHTSA(vin) {
  try {
    const r = await fetch(`https://vpic.nhtsa.dot.gov/api/vehicles/decodevinvalues/${vin}?format=json`)
    const d = await r.json()
    const v = d.Results && d.Results[0]
    if (!v) return null
    const dr = (v.DriveType || '').toLowerCase()
    let drivetrain = ''
    if (/awd|all.?wheel/.test(dr)) drivetrain = 'AWD'
    else if (/4wd|4x4|four.?wheel/.test(dr)) drivetrain = '4WD'
    else if (/fwd|front/.test(dr)) drivetrain = 'FWD'
    else if (/rwd|rear/.test(dr)) drivetrain = 'RWD'
    return {
      year: v.ModelYear || '',
      make: v.Make ? (v.Make.charAt(0) + v.Make.slice(1).toLowerCase()) : '',
      model: v.Model || '',
      trim: v.Trim || v.Series || '',
      drivetrain,
      bodyType: v.BodyClass || '',
      source: 'nhtsa',
      v: DECODE_VERSION,
    }
  } catch { return null }
}

// NeoVIN returns its answer at the top level when it has history for the VIN,
// and under data.generic[].<COUNTRY>[] when it doesn't ("NO HISTORY FOUND").
// Reading only the top level meant those VINs looked like decode failures and
// silently fell back to NHTSA — which supplies a body class where the trim
// should be, so a Tucson Plug-In Hybrid Ultimate came through as "Wagon Body
// Style" and matched nothing.
function neovinCore(payload) {
  const d = payload && (payload.data || payload)
  if (!d) return null
  if (d.trim || d.model) return d
  const generic = Array.isArray(d.generic) ? d.generic : []
  for (const entry of generic) {
    for (const country of ['CA', 'US']) {
      const arr = entry && entry[country]
      if (Array.isArray(arr) && arr.length && (arr[0].trim || arr[0].model)) return arr[0]
    }
  }
  return null
}

// Full NeoVIN field set for the appraisal form (cached alongside the search
// decode — same Postgres row, so still one paid decode per VIN ever).
// vPIC (NHTSA) is free and unlimited. It reliably returns year/make/model and
// often the trim/series; manufacturers submit that field inconsistently, so it
// is blank often enough that it can't be the only source. Trying it FIRST means
// a VIN car costs 2 MarketCheck calls (listings only) instead of 3 whenever the
// free decode is good enough — on a 500-call quota that is ~250 cars/month
// instead of ~167.
async function decodeVinVpic(vin) {
  const V = vin.toUpperCase().trim()
  try {
    const r = await fetch(`https://vpic.nhtsa.dot.gov/api/vehicles/decodevinvalues/${V}?format=json`)
    if (!r.ok) return null
    const d = await r.json()
    const x = d.Results && d.Results[0]
    if (!x || !x.Make) return null
    // vPIC's Series and Trim are both used for trim depending on the maker.
    const trim = (x.Trim || x.Series || '').toString().trim()
    return {
      year: (x.ModelYear || '').toString(), make: (x.Make || '').toString(),
      model: (x.Model || '').toString(), trim,
      version: '',
      drivetrain: normalizeDriveLabel(x.DriveType || '', null),
      engine: [x.DisplacementL ? `${Number(x.DisplacementL).toFixed(1)}L` : '', x.EngineCylinders ? `${x.EngineCylinders}cyl` : ''].filter(Boolean).join(' '),
      transmission: (x.TransmissionStyle || '').toString(),
      bodyType: (x.BodyClass || '').toString(),
      extColour: '', intColour: '', msrp: null,
      powertrain: (x.ElectrificationLevel || '').toString(),
      fuelType: (x.FuelTypePrimary || '').toString(),
      source: 'vpic',
      v: DECODE_VERSION,
    }
  } catch { return null }
}

// A vPIC decode is only "good enough" if it carries the fields the comp search
// actually depends on. Trim drives which listings we compare against, so a
// blank trim must fall through to NeoVIN rather than quietly producing a
// wider, weaker comp set that looks identical to a good one.
function vpicSufficient(d) {
  return !!(d && d.make && d.model && d.year && d.trim && d.trim.length > 1)
}

async function decodeVinRich(vin) {
  if (!vin || vin.length !== 17) return null
  const V = vin.toUpperCase().trim()
  if (pool) {
    try {
      const r = await pool.query('SELECT decoded FROM vin_decode_cache WHERE vin=$1', [V])
      const hit = r.rows[0] && r.rows[0].decoded
      // Decodes captured while NeoVIN's generic fallback was being misparsed are
      // wrong and would be served forever, so anything without the current
      // version stamp is re-decoded.
      if (hit && hit.v === DECODE_VERSION && hit.trim !== undefined) return hit
    } catch {}
  }
  // Free decode first.
  const vp = await decodeVinVpic(V)
  if (vpicSufficient(vp)) {
    if (pool) {
      try {
        await pool.query(
          `INSERT INTO vin_decode_cache(vin, decoded) VALUES($1,$2)
           ON CONFLICT (vin) DO UPDATE SET decoded=$2, cached_at=now()`,
          [V, JSON.stringify(vp)])
      } catch {}
    }
    return vp
  }
  if (!USE_NEOVIN || !MARKETCHECK_API_KEY) return vp   // vPIC's partial answer beats nothing
  try {
    const url = `${MC_HOST}/decode/car/neovin/${V}/specs?api_key=${encodeURIComponent(MARKETCHECK_API_KEY)}`
    const r = await mcFetch(url)
    if (!r.ok) return null
    const d = await r.json()
    const v = neovinCore(d)
    if (!v || !v.make) return null
    const out = {
      year: v.year || '', make: v.make || '', model: v.model || '',
      trim: v.trim || '',
      version: v.version || '',
      drivetrain: normalizeDriveLabel(v.drivetrain, v.installed_equipment),
      engine: v.engine || '',
      transmission: v.transmission || '',
      bodyType: v.body_type || '',
      extColour: (v.exterior_color && v.exterior_color.name) || '',
      intColour: (v.interior_color && v.interior_color.name) || '',
      msrp: v.msrp || null,
      // A PHEV and a gas car of the same trim are different markets entirely,
      // so this has to reach the comp search.
      powertrain: v.powertrain_type || '',
      fuelType: v.fuel_type || '',
      source: 'neovin',
      v: DECODE_VERSION,
    }
    if (pool) {
      try {
        await pool.query(
          `INSERT INTO vin_decode_cache(vin, decoded, source) VALUES($1,$2,'neovin')
           ON CONFLICT (vin) DO UPDATE SET decoded=$2, source='neovin', cached_at=now()`,
          [V, JSON.stringify(out)]
        )
      } catch {}
    }
    return out
  } catch { return null }
}

// NeoVIN's `drivetrain` is unreliable for AWD crossovers — it reports "4WD" for
// cars the market lists as "AWD" (e.g. Subaru Crosstrek). Prefer the
// North-America 4WD type in installed_equipment when present.
function normalizeDriveLabel(dt, equipment) {
  let out = (dt || '').toUpperCase()
  try {
    const std = equipment && equipment.STANDARD
    if (Array.isArray(std)) {
      const na = std.find(e => e && /North America 4WD type/i.test(e.attribute || ''))
      if (na && na.value) out = String(na.value).toUpperCase()
    }
  } catch {}
  if (/ALL/.test(out)) return 'AWD'
  if (/FRONT/.test(out)) return 'FWD'
  if (/REAR/.test(out)) return 'RWD'
  if (/FOUR|4X4/.test(out)) return '4WD'
  return out
}

async function decodeVinNeoVIN(vin) {
  if (!MARKETCHECK_API_KEY) return null
  try {
    const url = `${MC_HOST}/decode/car/neovin/${vin}/specs?api_key=${encodeURIComponent(MARKETCHECK_API_KEY)}`
    const r = await mcFetch(url)
    if (!r.ok) return null
    const d = await r.json()
    const v = neovinCore(d)
    if (!v || !v.make || !v.model) return null
    // Normalize drivetrain (NeoVIN gives e.g. "4WD","AWD","FWD","RWD").
    let dt = (v.drivetrain || '').toUpperCase()
    if (/ALL/.test(dt)) dt = 'AWD'
    else if (/FOUR|4X4/.test(dt)) dt = '4WD'
    else if (/FRONT/.test(dt)) dt = 'FWD'
    else if (/REAR/.test(dt)) dt = 'RWD'
    return {
      year: v.year || '',
      make: v.make || '',
      model: v.model || '',
      trim: v.trim || '',
      drivetrain: dt || '',
      powertrain: v.powertrain_type || '',
      bodyType: v.body_type || '',
      source: 'neovin',
      v: DECODE_VERSION,
    }
  } catch { return null }
}

async function decodeVinCached(vin) {
  if (!vin || vin.length !== 17) return null
  const V = vin.toUpperCase().trim()
  // 1. Cache hit → return immediately (no call, no cost).
  if (pool) {
    try {
      const r = await pool.query('SELECT decoded FROM vin_decode_cache WHERE vin=$1', [V])
      const hit = r.rows[0] && r.rows[0].decoded
      if (hit && hit.v === DECODE_VERSION) return hit
    } catch (e) { console.error('vin cache read:', e.message) }
  }
  // 2. NeoVIN (best) if enabled, else 3. NHTSA (free floor).
  let decoded = null
  if (USE_NEOVIN) decoded = await decodeVinNeoVIN(vin)
  if (!decoded) decoded = await decodeVinNHTSA(vin)
  if (!decoded) return null
  // Persist so this VIN is never decoded (or paid for) again.
  if (pool) {
    try {
      await pool.query(
        `INSERT INTO vin_decode_cache(vin, decoded, source) VALUES($1,$2,$3)
         ON CONFLICT (vin) DO UPDATE SET decoded=$2, source=$3, cached_at=now()`,
        [V, JSON.stringify(decoded), decoded.source || '']
      )
    } catch (e) { console.error('vin cache write:', e.message) }
  }
  return decoded
}

// Back-compat shim: the MarketCheck fetch used decodeVinYMMT for YMMT only.
async function decodeVinYMMT(vin) { return decodeVinCached(vin) }

async function fetchListingsMarketCheck({ vin, specId, match, status, postal, radius, callerTrim, callerDrive, callerModel, yearRange, kmRange, noRetry }) {
  let specModelFallback = ''
  if (!MARKETCHECK_API_KEY) throw new Error('MARKETCHECK_API_KEY not set')
  const isSold = status === 'dropped'
  // Sold/expired listings come from a separate endpoint (note the plural path).
  // They power Market Day Supply and, more importantly, let us tell whether the
  // car we're appraising has recently been through the market.
  const [lat, lon] = fsaToPoint(postal)
  // The app works in kilometres; MarketCheck's radius is in miles. Passing the
  // km figure straight through searched a far wider area than intended — a
  // 250km setting became 250mi before clamping — which is how Winnipeg dealers
  // turned up in a Toronto comp set. Free tier caps at 100mi (~160km).
  const radKm = Number(radius) || 160
  const radMiles = Math.min(100, Math.max(10, Math.round(radKm / 1.609344)))
  const base = isSold ? `${MC_HOST}/search/car/recents` : `${MC_HOST}/search/car/active`
  const params = isSold
    ? new URLSearchParams({
        api_key: MARKETCHECK_API_KEY,
        country: 'CA',
        latitude: String(lat),
        longitude: String(lon),
        radius: String(radMiles),
        rows: '50',
      })
    : new URLSearchParams({
        api_key: MARKETCHECK_API_KEY,
        country: 'CA',
        car_type: 'used',
        latitude: String(lat),
        longitude: String(lon),
        radius: String(radMiles),
        rows: '50',
        stats: 'price,miles',
      })
  // Search by SPEC (similar cars), not the exact VIN (MarketCheck's vin param
  // means the EXACT car → ~0 comps). Decode gives year+make+model always, plus
  // confirmed trim+drivetrain from NeoVIN. On a STRICT ('trim') match we add
  // trim+drivetrain to the search for a tight comp set; on a WIDENED ('model')
  // match we drop them to recover volume. Downstream filters still apply either
  // way, so trim in the query only tightens — it can't wrongly exclude.
  if (vin) {
    const dec = await decodeVinYMMT(vin)   // cached NeoVIN-first decode
    if (dec && dec.make && dec.model) {
      if (dec.year) params.set('year', String(dec.year))
      params.set('make', dec.make)
      const rm = await resolveMcModel(dec.year, dec.make, dec.model, dec.bodyType)
      params.set('model', rm.search || dec.model)
      if (match === 'trim') {
        // Trim: prefer caller-supplied (frontend decode) else NeoVIN's.
        const trim = (callerTrim || dec.trim || '').trim()
        if (trim) params.set('trim', trim)
        // Powertrain is not a trim level but it separates markets just as hard:
        // a Tucson Plug-In Hybrid Ultimate and a gas Ultimate are different cars
        // at different money. Without this the comp set mixes them and the mid
        // lands between two markets, describing neither.
        const pt = (dec.powertrain || '').toUpperCase()
        if (pt === 'PHEV') params.set('fuel_type', 'PHEV')
        else if (pt === 'HEV') params.set('fuel_type', 'Hybrid')
        else if (pt === 'BEV' || pt === 'EV') params.set('fuel_type', 'Electric')
        // NOTE: we deliberately do NOT send drivetrain to MarketCheck. Decoder
        // and marketplace labels disagree (NeoVIN says "4WD" for a Subaru
        // Crosstrek the market lists as "AWD"), which silently returns ZERO
        // results and forces an unnecessary widen. The downstream matchesDrive
        // filter handles drivetrain correctly on the returned comps instead.
      }
    } else {
      params.set('vin', vin)   // decode failed → exact VIN beats nothing
    }
  } else if (specId) {
    // Spec search (no VIN): "2014_hyundai_santa fe sport" → year/make/model,
    // with the trim as a fourth part when we have one. Without this branch the
    // request carried no vehicle filter at all and MarketCheck returned any
    // used car in the country — which is why two different Hyundais came back
    // with identical comps, including dealers far outside the search radius.
    const parts = String(specId).split('_')
    const [yr, mk, ...rest] = parts
    // The spec id slugs spaces to hyphens, which is lossy: "Santa Fe Sport" and
    // "CR-V" both arrive hyphenated, and no rule can tell a real hyphen from a
    // former space. Searching one form finds nothing for the other — a CR-V
    // looked up as "Cr V" returned zero comps despite 110 being listed.
    // MarketCheck is forgiving about case and spacing but not about a wrong
    // character, so both forms are tried and whichever returns listings wins.
    const cap = w => w.replace(/\b[a-z]/g, c => c.toUpperCase())
    const deSlug = w => cap(w.replace(/-+/g, ' '))
    if (/^\d{4}$/.test(yr)) params.set('year', yr)
    if (mk) params.set('make', deSlug(mk))
    if (rest.length) {
      const trimPart = (callerTrim || '').trim()
      const rawModel = (callerModel || '').trim()

      if (rawModel) {
        // Caller gave us the real model string — no reconstruction needed,
        // apart from mapping an NHTSA name to MarketCheck's ("Civic" → the
        // Civic body styles).
        const rm = await resolveMcModel(yr, deSlug(mk), rawModel, '')
        params.set('model', rm.search || rawModel)
        specModelFallback = ''
      } else {
        // buildSpecId appends the trim as a further segment, so a Range Rover
        // HSE Westminster arrives as four parts and treating them all as the
        // model searched for "Range Rover Hse Westminster" — a model that
        // doesn't exist, hence zero comps. The model is the FIRST segment after
        // the make; anything beyond it is trim. That's right for multi-word
        // models too, because the fallback below tries the longer reading when
        // the short one finds nothing.
        const rm = await resolveMcModel(yr, deSlug(mk), deSlug(rest[0]), '')
        params.set('model', rm.search || deSlug(rest[0]))
        specModelFallback = rest.length > 1 ? deSlug(rest.join(' ')) : ''
        // A trim encoded in the spec still narrows the search when we want it.
        if (!trimPart && rest.length > 1 && match === 'trim') {
          params.set('trim', deSlug(rest.slice(1).join(' ')))
        }
      }
      if (trimPart && match === 'trim') params.set('trim', trimPart)
    }
    const drive = (callerDrive || '').trim()
    if (drive && match === 'trim') params.set('drivetrain', drive)
  } else {
    // Neither a VIN nor a spec: refuse rather than return every used car in
    // Canada, which is what an unfiltered search does.
    throw new Error('No vehicle specified for market search')
  }
  // Neighbour-year lookups (getNeighbourComps): a span of model years, limited
  // to a km window, in one call. MarketCheck's odometer filter is in miles.
  if (Array.isArray(yearRange) && yearRange.length === 2) {
    params.delete('year')
    params.set('year_range', `${yearRange[0]}-${yearRange[1]}`)
  }
  if (Array.isArray(kmRange) && kmRange.length === 2) {
    params.set('miles_range', `${Math.max(0, Math.round(kmRange[0] / 1.609344))}-${Math.round(kmRange[1] / 1.609344)}`)
  }
  const url = `${base}?${params.toString()}`
  const r = await mcFetch(url)
  if (!r.ok) {
    // The sold feed is supplementary: it powers Market Day Supply and the
    // "already on the market" check. If it fails, the appraisal should still
    // price off active listings rather than erroring out entirely.
    if (isSold) {
      console.error(`MarketCheck recents HTTP ${r.status} — continuing without sold data`)
      return []
    }
    throw new Error(await mcErrorMessage(r))
  }
  let data = await r.json()
  let listings = Array.isArray(data.listings) ? data.listings : []

  // Hyphenated model names are ambiguous once slugged (see deSlug above), so a
  // zero-result spec search retries with the other reading before giving up.
  if (!listings.length && specId && !noRetry) {
    // Retry in order of decreasing specificity. A spec id can't tell us where
    // the model ends and the trim begins, so rather than guess once and return
    // nothing, try each reading and take the first that finds real listings.
    const attempts = []
    if (specModelFallback) attempts.push({ model: specModelFallback, dropTrim: false })
    if (params.get('trim')) attempts.push({ model: params.get('model'), dropTrim: true })
    if (specModelFallback && params.get('trim')) attempts.push({ model: specModelFallback, dropTrim: true })

    for (const attempt of attempts) {
      try {
        const p2 = new URLSearchParams(params)
        p2.set('model', attempt.model)
        if (attempt.dropTrim) p2.delete('trim')
        const r2 = await mcFetch(`${base}?${p2.toString()}`)
        if (!r2.ok) continue
        const d2 = await r2.json()
        if (Array.isArray(d2.listings) && d2.listings.length) {
          data = d2; listings = d2.listings
          break
        }
      } catch { /* try the next reading */ }
    }
  }
  return listings.map(l => {
    const b = l.build || {}
    return {
      id: l.id,
      vin: l.vin || '',
      listing_price: l.price,
      // MarketCheck normalises odometers to MILES, including on Canadian
      // listings. Verified against source: a Q5 the dealer advertises at
      // 132,000 km comes back as miles: 82020 (132000 * 0.621371 = 82021).
      // Canada runs on kilometres, so convert — leaving it raw understated
      // every comparable by ~1.61x and skewed the mileage adjustment.
      listing_mileage: Number.isFinite(Number(l.miles)) ? Math.round(Number(l.miles) * 1.609344) : null,
      days_seen: l.dom_active ?? l.dom,
      // Price history: ref_price is the previous asking price, so a listing that
      // has been cut tells us the seller isn't getting takers at the old number.
      ref_price: l.ref_price ?? null,
      price_change_percent: l.price_change_percent ?? null,
      certified_flag: l.is_certified === 1 || l.is_certified === true,
      listing_status: isSold ? 'dropped' : 'active',
      listing_drop_date: l.last_seen_at_date || '',
      name: (l.dealer && l.dealer.name) || l.source || 'Dealer',
      seller_type: l.seller_type || 'dealer',
      city: (l.dealer && l.dealer.city) || '',
      region: (l.dealer && l.dealer.state) || '',
      listing_title: l.heading || '',
      vehicle_year: b.year || '',
      vehicle_make: b.make || '',
      vehicle_model: b.model || '',
      vehicle_trim: b.trim || '',
      listing_vdp_url: l.vdp_url || '',
      listing_portal_urls: '', // MarketCheck has no aggregator links; dealer VDP is the source
    }
  })
}

// Provider dispatch.
async function fetchListings(args) {
  if (MARKET_PROVIDER === 'vinaudit') return fetchListingsVinAudit(args)
  return fetchListingsMarketCheck(args)
}

async function fetchListingsVinAudit({ vin, specId, match, status, postal, radius, historyDays }) {
  // VinAudit paginates with `page` (1-based) + `page_size` (default/typical 100).
  // The response includes `query_total` (total matches across all pages), so we
  // page until we've pulled them all. Bounded by MAX_PAGES for latency/cost.
  const PAGE_SIZE = 100
  const MAX_PAGES = 12          // up to ~1200 raw listings
  let all = []
  let queryTotal = null
  for (let page = 1; page <= MAX_PAGES; page++) {
    const params = new URLSearchParams({
      key: VINAUDIT_KEY,
      format: 'json',
      country: 'canada',
      listing_status: status,
      page_size: String(PAGE_SIZE),
      page: String(page),
      postal,
      radius: String(radius),
    })
    // Match by VIN spec (similar YMMT) or by an explicit spec_id (manual entry,
    // no VIN). spec_id takes precedence per VinAudit docs.
    if (specId) {
      params.set('spec_id', specId)
    } else {
      params.set('spec_vin', vin)
      params.set('spec_vin_match', match)   // 'trim' (strict) or 'model'
    }
    if (status === 'dropped' && historyDays) params.set('history_days', String(historyDays))
    const url = `https://marketlistings.vinaudit.com/v1/listings?${params.toString()}`
    const r = await fetch(url)
    if (!r.ok) throw new Error(`VinAudit HTTP ${r.status}`)
    const data = await r.json()
    if (data.error) throw new Error(data.error)
    const listings = Array.isArray(data.listings) ? data.listings : []
    if (queryTotal == null) queryTotal = Number(data.query_total) || null
    all = all.concat(listings)
    // Stop conditions: short page (no more data), or we've pulled query_total.
    if (listings.length < PAGE_SIZE) break
    if (queryTotal != null && all.length >= queryTotal) break
  }
  return all
}

const STALE_DAYS = Number(process.env.STALE_DAYS || 200)
const MIN_FRESH_COMPS = Number(process.env.MIN_FRESH_COMPS || 3)
const MIN_COMPS = 5  // below this, widen match strictness

// Identify where a listing lives from its URL, so the appraiser sees the
// source before clicking (and knows which comps Check Fees can likely read).
function sourceFromUrl(url) {
  if (!url) return ''
  try {
    const h = new URL(url).hostname.replace(/^www\./, '').toLowerCase()
    if (h.includes('autotrader')) return 'AutoTrader'
    if (h.includes('cargurus')) return 'CarGurus'
    if (h.includes('clutch')) return 'Clutch'
    if (h.includes('kijiji')) return 'Kijiji'
    if (h.includes('carpages')) return 'CarPages'
    if (h.includes('carfax')) return 'Carfax'
    if (h.includes('facebook')) return 'Facebook'
    return h  // dealer's own site — show the domain (e.g. rockcliffauto.ca)
  } catch (e) { return '' }
}


// Pull recognized consumer-portal links (AutoTrader, CarGurus, etc.) out of
// VinAudit's listing_portal_urls field, ranked by recognizability.
function parsePortals(raw) {
  if (!raw) return []
  const urls = Array.isArray(raw) ? raw : String(raw).split(',').join(' ').split(' ').filter(Boolean)
  const rank = { AutoTrader: 0, CarGurus: 1, CarPages: 2, Kijiji: 3, Facebook: 4 }
  const seen = new Set()
  const out = []
  for (const u of urls) {
    if (!u.toLowerCase().startsWith('http')) continue
    let host = ''
    try { host = new URL(u).hostname.toLowerCase() } catch (e) { continue }
    if (host.startsWith('www.')) host = host.slice(4)
    let name = null
    if (host.includes('autotrader')) name = 'AutoTrader'
    else if (host.includes('cargurus')) name = 'CarGurus'
    else if (host.includes('carpages')) name = 'CarPages'
    else if (host.includes('kijiji')) name = 'Kijiji'
    else if (host.includes('facebook')) name = 'Facebook'
    else continue
    if (seen.has(name)) continue
    seen.add(name)
    out.push({ name, url: u })
  }
  out.sort(function (a, b) { return (rank[a.name] === undefined ? 9 : rank[a.name]) - (rank[b.name] === undefined ? 9 : rank[b.name]) })
  return out
}

// Map a raw VinAudit listing into a clean competitive-set row for the UI.
function mapComp(l) {
  const price = Number(l.listing_price)
  return {
    id: l.id || l.listing_vdp_url || `${l.name || ''}|${l.listing_price || ''}`,
    vin: (l.vin || '').toUpperCase().trim(),
    source: sourceFromUrl(l.listing_vdp_url),
    portals: parsePortals(l.listing_portal_urls),
    price: Number.isFinite(price) ? price : null,
    mileage: Number(l.listing_mileage) || null,
    days: Number(l.days_seen) || null,
    certified: !!l.certified_flag,
    // Previous asking price and the % move, when the listing has been repriced.
    prevPrice: Number.isFinite(Number(l.ref_price)) ? Number(l.ref_price) : null,
    priceChangePct: Number.isFinite(Number(l.price_change_percent)) ? Number(l.price_change_percent) : null,
    status: l.listing_status || '',
    dropDate: l.listing_drop_date || l.date_max || '',
    dealer: l.name || 'Dealer',
    sellerType: l.seller_type || '',
    city: l.city || '',
    region: l.region || '',
    title: l.listing_title || '',
    year: l.vehicle_year || '',
    make: l.vehicle_make || '',
    model: l.vehicle_model || '',
    trim: l.vehicle_trim || '',
    url: l.listing_vdp_url || '',
  }
}

// Build a deduped, price-sorted competitive set (capped to keep payload small).
function buildComps(listings, limit = null) {
  const seen = new Set()
  const out = listings
    .filter(l => {
      const k = l.id || `${l.listing_vdp_url || ''}|${l.listing_price || ''}`
      if (seen.has(k)) return false
      seen.add(k); return true
    })
    .map(mapComp)
    // A listing with no odometer can't be compared on the thing that drives
    // used value most. It would still pull the price band around while telling
    // us nothing about why it's priced where it is, so it's dropped outright.
    .filter(c => c.price && c.price >= 1000 && Number.isFinite(c.mileage) && c.mileage > 0)
    .sort((a, b) => a.price - b.price)
  return limit ? out.slice(0, limit) : out
}

// Collapse the same physical car (same VIN) into ONE listing.
// A car cross-posted by several dealers, or relisted, should count once.
// Rule: if ANY instance is still active, the car is currently listed (not sold);
// only if every instance has dropped do we treat it as recently sold.
// Listings with no/short VIN can't be matched this way, so they pass through.
// Rank a listing's URL by how recognizable / credible its marketplace is, so
// dedup surfaces AutoTrader/CarGurus ads over an obscure dealer page for the
// same car. Higher = preferred; no listing page ranks lowest.
function portalRank(url) {
  const h = (url || '').toLowerCase()
  if (!h) return -1
  if (h.includes('autotrader')) return 3
  if (h.includes('cargurus')) return 3
  return 0
}

function dedupeByVin(listings) {
  const byVin = new Map()
  const noVin = []
  for (const l of listings) {
    const vin = (l.vin || '').toUpperCase().trim()
    if (!vin || vin.length < 11) { noVin.push(l); continue }
    const existing = byVin.get(vin)
    if (!existing) { byVin.set(vin, l); continue }
    const exActive = existing.listing_status !== 'dropped'
    const newActive = l.listing_status !== 'dropped'
    if (newActive && !exActive) { byVin.set(vin, l); continue }
    if (newActive === exActive) {
      // Same status. Prefer a recognizable portal (AutoTrader/CarGurus) so those
      // ads get surfaced; then any real listing page; then the lower price.
      const exRank = portalRank(existing.listing_vdp_url)
      const newRank = portalRank(l.listing_vdp_url)
      if (newRank > exRank) { byVin.set(vin, l); continue }
      if (newRank < exRank) continue
      if (Number(l.listing_price) < Number(existing.listing_price)) byVin.set(vin, l)
    }
  }
  return [...byVin.values(), ...noVin]
}

// Strip a listing page down to readable text for fee extraction.
function htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#\d+;/g, ' ')
    .replace(/\s+/g, ' ').trim()
}

// Focus the text on fee-relevant passages so the model sees the fine print.
function relevantText(text) {
  const head = text.slice(0, 6000)
  const kw = /(fee|admin|documentation|\bdoc\b|reconditioning|freight|pdi|etch|nitrogen|certification|surcharge|does not include|all prices|additional|plus applicable|plus hst)/gi
  const windows = []
  let m
  while ((m = kw.exec(text)) && windows.length < 12) {
    windows.push(text.slice(Math.max(0, m.index - 200), Math.min(text.length, m.index + 300)))
  }
  return (head + '\n...\n' + windows.join('\n...\n')).slice(0, 12000)
}

// Shared market-response builder: takes already-fetched active/dropped listing
// arrays plus context, runs dedup/filter/band, and sends the JSON response.
// Used by both the VIN endpoint and the manual spec_id endpoint.
async function buildMarketResponse(active, dropped, ctx, res) {
  // cacheKey is optional: only the VIN route caches (spec searches vary too much
  // to key reliably). When absent we simply don't store.
  const { req, radius, match, widened, historyWidened, historyDays, cacheKey } = ctx
    const blended = [...dropped, ...active]
    const deduped = dedupeByVin(blended)

    // DEBUG (gated by ?debug=hosts): raw pre-dedup tally, so we can see whether
    // recognizable portals (AutoTrader/CarGurus) appear before dedup, and whether
    // they are live ads (active) or archived (dropped).
    let rawHostsDebug = null
    if (req.query.debug === 'hosts') {
      const tally = {}
      let none = 0, portalActive = 0, portalDropped = 0
      const portalRe = /autotrader|cargurus/i
      for (const l of blended) {
        const u = l.listing_vdp_url || ''
        if (!u) { none++; continue }
        let h = ''
        try { h = new URL(u).hostname.replace(/^www\./, '') } catch { h = '(bad)' }
        tally[h] = (tally[h] || 0) + 1
        if (portalRe.test(h)) { (l.listing_status === 'dropped' ? portalDropped++ : portalActive++) }
      }
      rawHostsDebug = {
        rawTotal: blended.length,
        noUrl: none,
        portalsActive: portalActive,
        portalsDropped: portalDropped,
        namedMarketplaces: Object.entries(tally).filter(([h]) => /autotrader|cargurus|kijiji|carpages|clutch/i.test(h)),
        hosts: Object.entries(tally).sort((a, b) => b[1] - a[1]),
      }
    }
    const dedupActive = deduped.filter(l => l.listing_status !== 'dropped').length
    const dedupDropped = deduped.filter(l => l.listing_status === 'dropped').length

    // Build the displayed comps FIRST, then compute every number from this exact
    // same set — so Low/Mid/High always match the cars shown on screen.
    // No display cap: show the whole active market. Sold cars older than 30 days
    // are dropped entirely (only recent sold comps are relevant).
    const known = await getKnownFeeDealers()
    const SOLD_MAX_AGE_DAYS = 30
    // If the car we're appraising is itself advertised somewhere, that matters:
    // the customer may be shopping it privately, or another dealer already has
    // it listed. Flag the match and keep it out of the pricing set — a car can't
    // be its own comparable.
    const subjectVin = (req.params.vin || '').toUpperCase().trim()
    let subjectListing = null
    const allComps = buildComps(deduped).map(c => {
      const k = dealerKey(c.dealer)
      if (known[k]) c.feeWarning = { avgFee: known[k].avgFee, count: known[k].count }
      if (subjectVin && c.vin && c.vin.toUpperCase() === subjectVin) {
        c.isSubject = true
        subjectListing = {
          // 'sold' = the listing has dropped off the market (usually sold);
          // 'active' = it is advertised right now.
          status: c.status === 'dropped' ? 'sold' : 'active',
          price: c.price, mileage: c.mileage, days: c.days,
          dealer: c.dealer, sellerType: c.sellerType, url: c.url,
          city: c.city, region: c.region, dropDate: c.dropDate || '',
          prevPrice: c.prevPrice, priceChangePct: c.priceChangePct,
        }
      }
      return c
    }).filter(c => !c.isSubject)
    // Split the displayed set: active drives pricing; sold shown separately and
    // filtered to the last 30 days.
    let activeComps = allComps.filter(c => c.status !== 'dropped')
    let soldComps = allComps.filter(c => c.status === 'dropped' && (c.days == null || c.days <= SOLD_MAX_AGE_DAYS))

    // ── Drivetrain-precise trim matching ──
    // VinAudit's trim match lumps FWD and AWD of the same trim together (e.g.
    // "Corolla LE FWD" and "Corolla LE AWD"), but drivetrain is a major price
    // driver. If the caller tells us the subject's drivetrain, drop comps whose
    // drivetrain clearly differs. Detect comp drivetrain from its title/trim.
    const subjectDrive = normalizeDrive(req.query.drivetrain)
    if (subjectDrive) {
      const matchesDrive = c => {
        const cd = detectDrive(`${c.title || ''} ${c.trim || ''}`)
        // keep comps with no detectable drivetrain (benefit of the doubt) and
        // comps whose drivetrain matches the subject
        return cd === null || cd === subjectDrive
      }
      const beforeA = activeComps.length, beforeS = soldComps.length
      const fa = activeComps.filter(matchesDrive)
      const fs = soldComps.filter(matchesDrive)
      // Only apply the filter if it doesn't wipe out the set (safety: if every
      // comp got a different drivetrain tag, we likely mis-detected — keep all).
      if (fa.length >= Math.min(3, beforeA)) { activeComps = fa; soldComps = fs }
    }

    // ── Trim-level matching ──
    // If the caller specifies the subject's trim (e.g. "LE"), keep only comps
    // whose trim/title contains that trim token — so an LE subject isn't priced
    // against SE/XSE. Matching is token-based and case-insensitive, and tolerant
    // of suffixes ("LE FWD", "LE w/Tech"). Comps with no trim info are kept.
    let trimMixed = false, trimMatchCount = null
    const subjectTrim = normalizeTrim(req.query.trim)
    if (subjectTrim) {
      const matchesTrim = c => {
        const ct = normalizeTrim(`${c.trim || ''} ${c.title || ''}`)
        if (!ct) return true               // no trim info → keep
        return trimContains(ct, subjectTrim)
      }
      const beforeA = activeComps.length
      const fa = activeComps.filter(matchesTrim)
      const fs = soldComps.filter(matchesTrim)
      if (fa.length >= Math.min(3, beforeA)) { activeComps = fa; soldComps = fs }
      else {
        // Too few same-trim comps to price against. We keep the wider set so the
        // appraiser still gets a band, but flag it — silently showing other
        // trims as if they were matches is how a bad number gets trusted.
        trimMixed = true
        trimMatchCount = fa.length
      }
    }

    // ── Price-outlier trim ──
    // After trim/drivetrain matching, drop price outliers (e.g. loaded Lariat/
    // Platinum or brand-new MSRP units that slipped through an "XLT" match, or a
    // stray salvage unit) so the headline band, the displayed comps, and the
    // suggested retail are all consistent with the real used-market cluster.
    activeComps = filterPriceOutliers(activeComps)
    soldComps = filterPriceOutliers(soldComps)

    // ── Stale-listing trim ──
    // A car listed for 200+ days is usually one of two things: sold long ago and
    // never removed from the dealer's site, or priced so far off the market that
    // nobody wants it. Either way its asking price is not evidence of value, and
    // leaving it in drags the band. Dropped unless doing so leaves too little to
    // price against, in which case we keep the full set and flag it — a thin
    // stale-based estimate is better than none, provided we say so.
    let staleDropped = 0, staleFallback = false
    {
      const fresh = activeComps.filter(c => !(Number(c.days) > STALE_DAYS))
      if (fresh.length >= MIN_FRESH_COMPS) {
        staleDropped = activeComps.length - fresh.length
        activeComps = fresh
      } else if (fresh.length < activeComps.length) {
        staleFallback = true   // not enough fresh comps — keep stale, but say so
      }
    }

    const comps = [...activeComps, ...soldComps]



    // Pricing band computed on the EXACT active comps displayed (deduped, ≥$1000).
    const stats = computeMarketFromComps(activeComps)
    const soldStats = computeSoldStatsFromComps(soldComps)

    const MDS_WINDOW = 45
    const soldInWindow = soldComps.length
    const mds = marketDaySupply(activeComps.length, soldInWindow, MDS_WINDOW)

    if (!stats) {
      return res.json({
        success: true,
        found: false,
        message: 'No Canadian comparable ACTIVE listings found for this vehicle.',
        soldStats,
        meta: { matchMode: match, widened, radius, activeCount: activeComps.length, droppedCount: soldComps.length },
      })
    }

    const payload = {
      success: true,
      found: true,
      // Mapped to Vantage's market fields — ACTIVE LISTINGS ONLY.
      marketLow: stats.low,
      marketMid: stats.mid,
      marketHigh: stats.high,
      marketAvgPrice: stats.avg,
      activeComps: activeComps.length,
      // True Market Day Supply (active ÷ sales rate × 45). null if no sold comps.
      marketDaySupply: mds,
      // Median days a CURRENT listing has been on market (distinct from MDS).
      medianDaysListed: stats.medianDaysSeen,
      // Back-compat: keep the old field name pointing at median days listed so
      // existing UI doesn't break; new UI should read marketDaySupply.
      marketDaysSupply: stats.medianDaysSeen,
      medianCompMileage: stats.medianCompMileage,
      certifiedShare: stats.certifiedShare,
      // Sold/dropped summary — never mixed into the numbers above.
      soldStats,
      marketDataFetched: new Date().toISOString(),
      comps,
      meta: {
        matchMode: match,         // 'trim' = strict, 'model' = widened
        widened,                  // true if we had to loosen matching
        trimMixed,                // true = comps include OTHER trims (too few exact)
        trimMatchCount,           // how many comps actually matched the subject trim
        subjectTrim: req.query.trim || '',
        comps: stats.comps,       // ACTIVE listings the estimate rests on
        activeCount: activeComps.length,
        droppedCount: soldComps.length,
        soldInWindow,             // sold comps counted toward MDS (≤45d)
        mdsWindow: MDS_WINDOW,
        deduped: blended.length - deduped.length,  // duplicate VINs removed
        radius,
        historyDays,              // archived window actually used (60 unless widened)
        historyWidened,           // true if we reached past 60 days for more comps
        shapeVersion: MARKET_SHAPE_VERSION,  // lets clients spot data from an older comp shape
        subjectListing,           // the appraised VIN found among active or sold listings
        staleDropped,             // listings excluded for sitting past STALE_DAYS
        staleFallback,            // true = too few fresh comps, stale ones kept
        staleDays: STALE_DAYS,
        country: 'canada',
        ...(rawHostsDebug ? { rawHostsDebug } : {}),
      },
    }
    // Store so repeat lookups of the same vehicle are free for 24h — this is what
    // makes auto-fetching on the appraisal page affordable on a metered plan.
    if (cacheKey) setCachedMarket(cacheKey, payload).catch(() => {})
    res.json(payload)
}

app.get('/api/market/:vin', strictLimiter, async (req, res) => {
  const vin = req.params.vin.toUpperCase().trim()
  const postal = (req.query.postal || '').toString().trim()
  // Radius up to national coverage (Canada ~5500km wide) so rare cars can pull
  // comps from anywhere. VinAudit may still cap internally, but we don't clamp.
  const radius = Math.min(Number(req.query.radius) || 250, 6000)
  let historyDays = Number(req.query.history_days) || 60
  // Caller-supplied trim/drivetrain (from the frontend's own VIN decode). Fed
  // into the MarketCheck search on strict matches for a tight comp set; falls
  // back to NeoVIN's decode inside the fetch when absent.
  const callerTrim = (req.query.trim || '').toString().trim()
  const callerDrive = (req.query.drivetrain || '').toString().trim()

  if (vin.length !== 17) return res.status(400).json({ error: 'VIN must be 17 characters' })
  if (!postal) return res.status(400).json({ error: 'postal code required' })
  if (MARKET_PROVIDER === 'marketcheck' ? !MARKETCHECK_API_KEY : (!VINAUDIT_KEY || VINAUDIT_KEY === 'YOUR_VINAUDIT_API_KEY_HERE')) {
    return res.status(400).json({ error: 'Market data API key not configured.' })
  }

  // 24h cache. The appraisal route previously bypassed it, so every lookup was a
  // fresh paid MarketCheck call — which is why fetching was a manual button.
  // Keyed on everything that changes the answer so a trim change still refetches.
  const mktKey = `mkt|${MARKET_SHAPE_VERSION}|${vin}|${(postal||'').toUpperCase().slice(0,3)}|${radius}|${callerTrim.toLowerCase()}|${callerDrive.toLowerCase()}`
  if (!/^(1|true)$/i.test(String(req.query.refresh || ''))) {
    const cached = await getCachedMarket(mktKey)
    if (cached) return res.json({ ...cached, meta: { ...(cached.meta || {}), cached: true } })
  }

  try {
    // Try strict (trim) match first; widen to model if too few comps.
    let match = 'trim'
    let active = [], dropped = []
    try {
      ;[active, dropped] = await Promise.all([
        fetchListings({ vin, match, status: 'active', postal, radius, callerTrim, callerDrive }),
        fetchListings({ vin, match, status: 'dropped', postal, radius, historyDays, callerTrim, callerDrive }),
      ])
    } catch (e) {
      // trim match can error on sparse specs — fall through to model
      active = []; dropped = []
    }

    let widened = false
    if (active.length + dropped.length < MIN_COMPS) {
      match = 'model'
      widened = true
      ;[active, dropped] = await Promise.all([
        fetchListings({ vin, match, status: 'active', postal, radius, callerTrim, callerDrive }),
        fetchListings({ vin, match, status: 'dropped', postal, radius, historyDays, callerTrim, callerDrive }),
      ])
    }

    // History widening (fallback only): keep archived/sold comps to the last
    // 60 days when recent data is sufficient; reach further back ONLY if the set
    // is still too sparse — so we never surface year-old sales unnecessarily.
    let historyWidened = false
    for (const step of [180, 365]) {
      if (active.length + dropped.length >= MIN_COMPS) break
      if (step <= historyDays) continue
      historyDays = step
      historyWidened = true
      dropped = await fetchListings({ vin, match, status: 'dropped', postal, radius, historyDays, callerTrim, callerDrive })
    }

    // Blend: dropped (closer to transacted) + active (current asking),
    // then collapse duplicate VINs so stats and comps count UNIQUE cars.
    await buildMarketResponse(active, dropped, { req, radius, match, widened, historyWidened, historyDays, cacheKey: mktKey }, res)
  } catch (err) {
    console.error('VinAudit market error:', err.message)
    res.status(500).json({ error: 'Market data failed: ' + err.message })
  }
})

// Manual market lookup by year/make/model/trim (no VIN). The client builds a
// spec_id like "2024_toyota_corolla_le" (or partial: "2024_toyota_corolla").
app.get('/api/market-by-spec', strictLimiter, async (req, res) => {
  const specId = (req.query.spec_id || '').toString().trim().toLowerCase()
  const postal = (req.query.postal || '').toString().trim()
  const radius = Math.min(Number(req.query.radius) || 250, 6000)
  let historyDays = Number(req.query.history_days) || 60

  if (!specId) return res.status(400).json({ error: 'spec_id required (year_make_model[_trim])' })
  if (!postal) return res.status(400).json({ error: 'postal code required' })
  if (MARKET_PROVIDER === 'marketcheck' ? !MARKETCHECK_API_KEY : (!VINAUDIT_KEY || VINAUDIT_KEY === 'YOUR_VINAUDIT_API_KEY_HERE')) {
    return res.status(400).json({ error: 'Market data API key not configured.' })
  }

  const callerModel = (req.query.model || '').toString().trim()
  // Same cache as the VIN route. Without it, every open of a no-VIN appraisal
  // re-bought the same comps (2+ calls each time).
  const mktKey = `mkt|${MARKET_SHAPE_VERSION}|spec:${specId}|${callerModel.toLowerCase()}|${postal.toUpperCase().replace(/\s+/g, '').slice(0, 3)}|${radius}`
  if (!/^(1|true)$/i.test(String(req.query.refresh || ''))) {
    const cached = await getCachedMarket(mktKey)
    if (cached) return res.json({ ...cached, meta: { ...(cached.meta || {}), cached: true } })
  }

  try {
    let active = [], dropped = []
    ;[active, dropped] = await Promise.all([
      fetchListings({ specId, status: 'active', postal, radius, callerModel }),
      fetchListings({ specId, status: 'dropped', postal, radius, historyDays, callerModel }),
    ])
    // History widening if sparse. (This call used to drop callerModel, so it
    // searched a reconstructed model name and found a different car set.)
    let historyWidened = false
    for (const step of [180, 365]) {
      if (active.length + dropped.length >= MIN_COMPS) break
      if (step <= historyDays) continue
      historyDays = step; historyWidened = true
      dropped = await fetchListings({ specId, status: 'dropped', postal, radius, historyDays, callerModel })
    }
    // spec_id is already trim-precise; match label reflects whether a trim was given.
    const match = specId.split('_').length >= 4 ? 'trim' : 'model'
    await buildMarketResponse(active, dropped, { req, radius, match, widened: false, historyWidened, historyDays, cacheKey: mktKey }, res)
  } catch (err) {
    console.error('VinAudit spec market error:', err.message)
    res.status(500).json({ error: 'Market data failed: ' + err.message })
  }
})

// ── Check Fees ───────────────────────────────────────────────────────
// Fetch ONE listing page on demand, extract fees ADDED on top of the
// advertised price, and record positives so the dealer can be flagged later.
app.post('/api/fees', strictLimiter, async (req, res) => {
  const { url, dealer, vin, source, user } = req.body || {}
  if (!url) return res.status(400).json({ error: 'listing url required' })
  if (!ANTHROPIC_KEY || ANTHROPIC_KEY === 'YOUR_ANTHROPIC_API_KEY_HERE') {
    return res.status(400).json({ error: 'AI key not configured' })
  }

  // 1) Fetch the listing page (browser UA, 12s timeout via AbortController —
  //    node-fetch v3 has no timeout option). Many big portals will block us;
  //    fail soft so the UI can say "couldn't read this listing".
  let pageText = ''
  try {
    const ctrl = new AbortController()
    const t = setTimeout(() => ctrl.abort(), 12000)
    const r = await fetch(url, {
      redirect: 'follow',
      signal: ctrl.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml',
      },
    })
    clearTimeout(t)
    if (!r.ok) return res.json({ success: true, readable: false, reason: `page returned ${r.status}` })
    const html = await r.text()
    pageText = relevantText(htmlToText(html))
  } catch (e) {
    return res.json({ success: true, readable: false, reason: 'could not fetch page' })
  }
  if (!pageText || pageText.length < 40) {
    return res.json({ success: true, readable: false, reason: 'no readable text on page' })
  }

  // 2) Extract fees with the LLM (strict JSON; exclude HST & licensing).
  try {
    const prompt = `You are analyzing a Canadian used-car listing page. Extract ONLY fees or charges that are ADDED ON TOP of the advertised vehicle price and are NOT already included in it — e.g. admin fee, documentation/doc fee, dealer fee, reconditioning, freight/PDI, etching, nitrogen, certification fee, surcharges. Do NOT include HST/tax or government licensing/registration. If a fee's inclusion is ambiguous, leave it out. Respond with STRICT JSON only, no prose, no markdown: {"fees":[{"name":"...","amount":NUMBER}],"note":"short note or empty string"}. If none are clearly found, return {"fees":[],"note":"..."}.

LISTING PAGE TEXT:
${pageText}`
    const ar = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-3-5-haiku-20241022', max_tokens: 400, messages: [{ role: 'user', content: prompt }] }),
    })
    const ad = await ar.json()
    if (ad.error) return res.status(502).json({ error: 'AI error: ' + (ad.error.message || 'unknown') })
    let txt = (ad.content && ad.content[0] && ad.content[0].text) || ''
    txt = txt.replace(/```json|```/g, '').trim()
    let parsed
    try { parsed = JSON.parse(txt) } catch (e) { parsed = { fees: [], note: 'could not parse model output' } }
    const fees = Array.isArray(parsed.fees)
      ? parsed.fees.filter(f => f && Number(f.amount) > 0)
                   .map(f => ({ name: String(f.name || 'fee').slice(0, 40), amount: Math.round(Number(f.amount)) }))
      : []
    const feeTotal = fees.reduce((s, f) => s + f.amount, 0)
    if (feeTotal > 0) recordFee({ dealer, source, feeTotal, feeDetail: fees, vin, url, user })
    res.json({ success: true, readable: true, fees, feeTotal, note: parsed.note || '' })
  } catch (e) {
    res.status(500).json({ error: 'fee extraction failed: ' + e.message })
  }
})

// ── Health check ─────────────────────────────────────────────────────
// ── CUSTOMER TRADE-IN LEADS (embeddable widget → pending appraisal) ──
// The widget posts vehicle + contact info; we compute the SAME suggested-buy
// number Vantage shows the appraiser (no consumer haircut), then apply ONE
// exception: a customer-declared accident deducts per the claim-$ rule.

// Server-side money formatter (mirrors the client's fmt used in breakdown text).
function fmtMoney(n) {
  if (n == null || !Number.isFinite(Number(n))) return '$—'
  return '$' + Math.round(Number(n)).toLocaleString('en-CA')
}

// Offer math now lives in the SHARED brain (shared/suggestedBuy.js) so the widget
// and Vantage's appraisal page compute the identical number. Imported at top of
// file as computeSuggestedBuy / confidenceFrom / accidentDeduction.

// Default dealer config mirrors the client DEFAULT_DEALER pricing strategy.
// (Single-dealer for now; later this is looked up by dealer_key.)
const WIDGET_DEALER = { marketPositionPct: 97, targetGross: 2500, avgRecon: 1500 }

// Fetch market mid + MDS + comp count for a VIN or spec, reusing the same
// VinAudit path as /api/market. Returns { mid, mds, compCount } or null.

// ── 24h market cache (Postgres-backed) ──
// One fetch per vehicle per 30 days. Nothing auto-refreshes; the Refresh
// button on the appraisal/vehicle page is the only thing that spends a call.
const MARKET_CACHE_TTL_HOURS = Number(process.env.MARKET_CACHE_TTL_HOURS || 24 * 30)
// Bump when the comp object gains or changes fields, so cached payloads from an
// older shape are not served as though they were complete.
//
// MUST equal MARKET_SHAPE in src/App.jsx. The appraisal page refetches whenever
// the stamp on a payload differs from its own constant, so while this read
// 'v5-leadpath-parity' and the frontend read 'v8-specfix' the comparison could
// never come out equal: every appraisal holding comps refetched on EVERY open,
// and each fresh payload was stale the moment it arrived. Measured before the
// fix: 4 calls to open a lead-converted appraisal, 2 more to re-open the same
// car a minute later with same-day comps already on screen.
//
// Matching the frontend's value here rather than the other way round costs one
// cache generation — this string is part of the market cache key below, so
// changing it orphans every warm entry. That was the cheaper trade only because
// the appraisals and inventory those entries backed had just been cleared out.
// Records still carrying the old stamp refetch once and then settle, which is
// the self-healing this version check was designed for.
//
// Change the two constants in the same commit. Never one alone.
const MARKET_SHAPE_VERSION = 'v8-specfix'
// Build a stable cache key from VIN-or-spec + FSA (first 3 of postal). FSA-level
// keying means nearby customers share a warm entry and the comp set is the same.
function marketCacheKey({ vin, specId, postal }) {
  const fsa = (postal || '').toString().toUpperCase().replace(/\s+/g, '').slice(0, 3)
  const subject = vin && vin.length === 17 ? `vin:${vin}` : `spec:${specId || ''}`
  // Shape version in the KEY: bumping MARKET_SHAPE_VERSION now actually
  // invalidates old entries. Previously the version existed only as a comment
  // of intent — old-shape payloads kept serving for up to 24h after a bump.
  return `${MARKET_SHAPE_VERSION}|${subject}|${fsa}`
}
// A thin result (too few comps to price) is kept for a day, not 30: new
// listings arrive daily, and a customer re-checking tomorrow should get a
// fresh look instead of the same "limited market" answer for a month.
const THIN_MARKET_COMPS = 6
const THIN_MARKET_TTL_HOURS = Number(process.env.THIN_MARKET_TTL_HOURS || 24)
function marketCompCount(m) {
  if (!m) return 0
  if (m.found === false) return 0
  const n = m.compCount ?? m.activeComps ?? (m.meta && m.meta.activeCount)
  return Number(n) || 0
}
async function getCachedMarket(key) {
  if (!pool) return null
  try {
    const r = await pool.query(
      `SELECT market, cached_at FROM market_cache
       WHERE cache_key = $1 AND cached_at > now() - interval '${MARKET_CACHE_TTL_HOURS} hours'`,
      [key]
    )
    const row = r.rows[0]
    if (!row || !row.market) return null
    if (marketCompCount(row.market) < THIN_MARKET_COMPS &&
        Date.now() - new Date(row.cached_at).getTime() > THIN_MARKET_TTL_HOURS * 3600e3) return null
    return row.market
  } catch (e) { console.error('getCachedMarket error:', e.message); return null }
}
async function setCachedMarket(key, market) {
  if (!pool || !market) return
  try {
    await pool.query(
      `INSERT INTO market_cache(cache_key, market, cached_at)
       VALUES($1, $2, now())
       ON CONFLICT (cache_key) DO UPDATE SET market = $2, cached_at = now()`,
      [key, JSON.stringify(market)]
    )
  } catch (e) { console.error('setCachedMarket error:', e.message) }
}

// Cached wrapper: returns { mid, mds, compCount, _cached } or null. Hits the
// 24h cache first; on miss, runs the full (unlimited, accurate) fetch and stores.
// ── Lead-path abuse guards ───────────────────────────────────────────
// Two independent gates, checked ONLY when a lookup would cost a fresh
// MarketCheck fetch (cache hits are free and always allowed):
//
// 1. Per-IP distinct-vehicle cap: real sellers price one or two cars; someone
//    pricing their fourth different vehicle in a day is using the widget as a
//    free appraisal terminal. Repeat lookups of the SAME vehicle never count
//    against the cap (that's the correction/typo case).
// 2. Monthly budget reserve: past ~80% of the MarketCheck quota, new lead
//    lookups stop spending calls so the appraisal desk keeps working all month.
//
// Neither gate ever refuses the customer — they get the specialist message,
// the lead persists, and the team calls with a hand-worked number.
const LEAD_IP_VEHICLE_CAP = Number(process.env.LEAD_IP_VEHICLE_CAP || 3)
const MC_MONTHLY_BUDGET = Number(process.env.MC_MONTHLY_BUDGET || 500)
const MC_LEAD_CUTOFF_PCT = Number(process.env.MC_LEAD_CUTOFF_PCT || 0.8)

async function leadLookupGate({ ip, vehicleKey }) {
  // Budget first: cheapest query, protects everything downstream.
  const used = await mcCallsThisMonth()
  if (used >= Math.floor(MC_MONTHLY_BUDGET * MC_LEAD_CUTOFF_PCT)) {
    console.warn(`lead lookup GATED (budget): ${used}/${MC_MONTHLY_BUDGET} MarketCheck calls used this month`)
    return { allowed: false, reason: 'budget' }
  }
  if (pool && ip) {
    try {
      // Opportunistic prune keeps the table tiny without a scheduled job.
      pool.query(`DELETE FROM lead_vehicle_lookups WHERE created_at < now() - interval '48 hours'`).catch(() => {})
      const r = await pool.query(
        `SELECT DISTINCT vehicle_key FROM lead_vehicle_lookups
         WHERE ip = $1 AND created_at > now() - interval '24 hours'`, [ip])
      const keys = r.rows.map(x => x.vehicle_key)
      if (!keys.includes(vehicleKey) && keys.length >= LEAD_IP_VEHICLE_CAP) {
        console.warn(`lead lookup GATED (ip cap): ${ip} already priced ${keys.length} vehicles today, wanted ${vehicleKey}`)
        return { allowed: false, reason: 'ip_cap' }
      }
    } catch (e) { console.error('ip cap check:', e.message) }
  }
  return { allowed: true }
}
function recordLeadLookup(ip, vehicleKey) {
  if (!pool || !ip) return
  pool.query(`INSERT INTO lead_vehicle_lookups (ip, vehicle_key) VALUES ($1, $2)`, [ip, vehicleKey]).catch(() => {})
}

// ── Neighbour model years ─────────────────────────────────────────────
// When the appraised car's km is far from every listing (fewer than 3 within
// 25,000 km — see needsNeighbourComps), pull the model year either side,
// limited to a km window around the car, and translate them to its year. The
// year step is measured from the two sets themselves (they share the km
// window); YEAR_STEP_PCT is the fallback when one side is thin.
//
// Cost: 1 MarketCheck call (year −1 to +1 in one search), no retries. Cached like any
// market lookup (30 days, or 1 day when thin) per car, area and 10,000 km
// band, so a repeat or a small km correction is free. Refused past the same
// monthly budget line as lead lookups.
const NEIGHBOUR_KM_WINDOW = 35000
const YEAR_STEP_DEFAULT = Number(process.env.YEAR_STEP_PCT || 0.08)
async function getNeighbourComps({ year, make, model, trim = '', postal, km, allowFetch = true }) {
  const y = Number(year), k = Number(km)
  if (MARKET_PROVIDER === 'vinaudit' || !MARKETCHECK_API_KEY) return null
  if (!(y > 1980) || !make || !model || !(k > 0)) return null
  const fsa = (postal || '').toString().toUpperCase().replace(/\s+/g, '').slice(0, 3)
  const bucket = Math.round(k / 10000)
  const key = `nbr|${MARKET_SHAPE_VERSION}|${y}|${make}|${model}|${trim}|${fsa}|${bucket}`.toLowerCase()
  const cached = await getCachedMarket(key)
  if (cached) return { ...cached, _cached: true }
  if (!allowFetch) return null
  const used = await mcCallsThisMonth()
  if (used >= Math.floor(MC_MONTHLY_BUDGET * MC_LEAD_CUTOFF_PCT)) {
    console.warn(`neighbour lookup GATED (budget): ${used}/${MC_MONTHLY_BUDGET}`)
    return null
  }
  const center = bucket * 10000
  const kmRange = [Math.max(0, center - NEIGHBOUR_KM_WINDOW), center + NEIGHBOUR_KM_WINDOW]
  const subjectTrim = normalizeTrim(trim)
  let older = [], newer = []
  try {
    // One call covers both neighbour years; the subject's own year is left
    // out, since it's already in the main comp set.
    const specId = [y, make, model].map(x => String(x).toLowerCase().replace(/\s+/g, '-')).join('_')
    const raw = await fetchListingsMarketCheck({ specId, status: 'active', postal, radius: 160, callerModel: model, yearRange: [y - 1, y + 1], kmRange, noRetry: true })
    let comps = buildComps(dedupeByVin(raw)).filter(c => c.status !== 'dropped' && Number.isFinite(c.mileage))
    if (subjectTrim) {
      const same = comps.filter(c => {
        const ct = normalizeTrim(`${c.trim || ''} ${c.title || ''}`)
        return !ct || trimContains(ct, subjectTrim)
      })
      if (same.length >= 3) comps = same
    }
    const light = c => ({ price: c.price, mileage: c.mileage, trim: c.trim || '', year: Number(c.year) })
    older = filterPriceOutliers(comps.filter(c => Number(c.year) === y - 1)).map(light)
    newer = filterPriceOutliers(comps.filter(c => Number(c.year) === y + 1)).map(light)
  } catch (e) {
    console.error('neighbour comps error:', e.message)
  }
  const step = yearStepFrom(older, newer, YEAR_STEP_DEFAULT)
  const comps = adjustNeighbourComps(older, newer, step.pct)
  const out = {
    compCount: comps.length, comps,
    meta: { yearStepPct: step.pct, yearStepMeasured: step.measured, kmRange, olderCount: older.length, newerCount: newer.length, fetchedAt: new Date().toISOString() },
  }
  setCachedMarket(key, out).catch(() => {})
  return out
}

// GET /api/market-nearby?year=&make=&model=&trim=&postal=&km= — neighbour-year
// listings for the appraisal page. The page only asks when needsNeighbourComps
// says the km is far from the listings.
app.get('/api/market-nearby', strictLimiter, async (req, res) => {
  const q = k => (req.query[k] || '').toString().trim()
  const year = q('year'), make = q('make').slice(0, 40), model = q('model').slice(0, 60)
  const trim = q('trim').slice(0, 60), postal = q('postal').slice(0, 10), km = Number(q('km'))
  if (!/^\d{4}$/.test(year) || !make || !model || !(km > 0)) {
    return res.status(400).json({ error: 'year, make, model and km required' })
  }
  try {
    const r = await getNeighbourComps({ year, make, model, trim, postal, km })
    if (!r) return res.json({ success: true, comps: [], skipped: true })
    res.json({ success: true, comps: r.comps, meta: r.meta, cached: !!r._cached })
  } catch (e) {
    console.error('market-nearby error:', e.message)
    res.json({ success: true, comps: [] })   // never block the appraisal
  }
})

async function marketForLead(args) {
  const key = marketCacheKey(args)
  const hit = await getCachedMarket(key)
  if (hit) return { ...hit, _cached: true }
  const fresh = await marketForLeadRaw(args)
  if (fresh) await setCachedMarket(key, fresh)
  return fresh ? { ...fresh, _cached: false } : null
}

async function marketForLeadRaw({ vin, specId, postal, callerModel }) {
  // The free tier caps the search at 100mi regardless, so asking for 6000km was
  // misleading — it silently became ~160km. Stating the real figure keeps the
  // customer's quote and the appraiser's comps drawn from the same market.
  const radius = 160
  let historyDays = 60
  let match, active = [], dropped = []
  if (specId && !vin) {
    // NO-VIN subject → mirror /api/market-by-spec EXACTLY: a model-wide search
    // with no trim/drivetrain narrowing (the endpoint never passes `match`, so
    // the spec's trim segment is not sent to MarketCheck). The lead path used
    // to open with a strict trim match here, find *just* enough comps to skip
    // widening, and price off a thinner, different set than the appraisal page
    // saw for the same car — Low confidence and a diverging number.
    match = 'model'
    try {
      ;[active, dropped] = await Promise.all([
        fetchListings({ specId, status: 'active', postal, radius, callerModel }),
        fetchListings({ specId, status: 'dropped', postal, radius, historyDays, callerModel }),
      ])
    } catch { active = []; dropped = [] }
  } else {
    // VIN subject → mirror /api/market EXACTLY: strict trim match first,
    // widen to model when the set is too small.
    match = 'trim'
    try {
      ;[active, dropped] = await Promise.all([
        fetchListings({ vin, match, status: 'active', postal, radius }),
        fetchListings({ vin, match, status: 'dropped', postal, radius, historyDays }),
      ])
    } catch { active = []; dropped = [] }
    if (active.length + dropped.length < MIN_COMPS) {
      match = 'model'
      try {
        ;[active, dropped] = await Promise.all([
          fetchListings({ vin, match, status: 'active', postal, radius }),
          fetchListings({ vin, match, status: 'dropped', postal, radius, historyDays }),
        ])
      } catch { /* keep the strict results */ }
    }
  }
  // History widening — same 180/365 ladder as both endpoints. Reach further
  // back for sold comps ONLY while the set is still too sparse.
  for (const step of [180, 365]) {
    if (active.length + dropped.length >= MIN_COMPS) break
    if (step <= historyDays) continue
    historyDays = step
    try {
      dropped = specId && !vin
        ? await fetchListings({ specId, status: 'dropped', postal, radius, historyDays, callerModel })
        : await fetchListings({ vin, match, status: 'dropped', postal, radius, historyDays })
    } catch { /* keep what we have */ }
  }
  // Mirror the proven /api/market chain EXACTLY so the mid matches the appraisal
  // page: blend → dedupe by VIN → build comps → split active/sold → outlier filter.
  const blended = [...dropped, ...active]
  const deduped = dedupeByVin(blended)
  const allComps = buildComps(deduped)
  const SOLD_MAX_AGE_DAYS = 30
  let activeComps = allComps.filter(c => c.status !== 'dropped')
  let soldComps = allComps.filter(c => c.status === 'dropped' && (c.days == null || c.days <= SOLD_MAX_AGE_DAYS))
  activeComps = filterPriceOutliers(activeComps)
  soldComps = filterPriceOutliers(soldComps)
  const stats = computeMarketFromComps(activeComps)
  if (!stats) return null
  const mds = marketDaySupply(activeComps.length, soldComps.length, 45)
  // Return lightweight comps (price+mileage only) so the shared brain can fit
  // the price↔km curve. Recent sold listings ride along marked 'dropped': they
  // never count as active, but they nudge the price near the car's km.
  const comps = [
    ...activeComps.map(c => ({ price: c.price, mileage: c.mileage })),
    ...soldComps.map(c => ({ price: c.price, mileage: c.mileage, status: 'dropped' })),
  ]
  return { mid: stats.mid, mds, compCount: activeComps.length, comps }
}

// POST /api/leads — widget submission. Computes the offer and (if DB present)
// stores it as a pending lead. Returns the offer even with no DB so the widget
// works during setup.
app.post('/api/leads', leadSubmitLimiter, async (req, res) => {
  try {
    const b = req.body || {}
    const name = (b.customerName || '').toString().trim().slice(0, 120)
    const email = (b.customerEmail || '').toString().trim().slice(0, 200)
    const phone = (b.customerPhone || '').toString().trim().slice(0, 40)
    if (!name) return res.status(400).json({ error: 'Name is required' })
    if (!email && !phone) return res.status(400).json({ error: 'Email or phone is required' })
    // Honeypot: bots fill hidden fields. If present and non-empty, silently accept
    // (200) without persisting, so the bot thinks it succeeded.
    if (b.website || b.company || b._hp) return res.json({ ok: true })

    const vin = (b.vin || '').toString().toUpperCase().trim()
    if (vin && !isVin(vin)) return res.status(400).json({ error: 'Invalid VIN' })
    const postal = (b.postal || '').toString().trim().slice(0, 10)
    // Where the customer came from, so we can tell which channel actually
    // produces leads. Restricted to a short slug — it's shown in the inbox and
    // written to the database, so it shouldn't carry arbitrary text.
    const source = ((b.source || 'widget').toString().trim().toLowerCase()
      .replace(/[^a-z0-9_-]/g, '').slice(0, 32)) || 'widget'
    if (!postal || !isPostal(postal)) return res.status(400).json({ error: 'Valid postal code is required' })

    let year = (b.year || '').toString().trim().slice(0, 4)
    let make = (b.make || '').toString().trim().slice(0, 40)
    let model = (b.model || '').toString().trim().slice(0, 60)
    let trim = (b.trim || '').toString().trim().slice(0, 60)

    // If a VIN is given, decode YMMT from NHTSA so the lead carries clean specs.
    if (vin.length === 17) {
      try {
        const dr = await fetch(`https://vpic.nhtsa.dot.gov/api/vehicles/decodevinvalues/${vin}?format=json`)
        const dd = await dr.json()
        const r = dd.Results?.[0]
        if (r && r.ErrorCode !== '8') {
          year = year || r.ModelYear || ''
          make = make || (r.Make ? r.Make.charAt(0) + r.Make.slice(1).toLowerCase() : '')
          model = model || r.Model || ''
          trim = trim || r.Series || r.Trim || ''
        }
      } catch {}
    }

    if (!vin && !(year && make && model)) {
      return res.status(400).json({ error: 'Provide a VIN, or year + make + model' })
    }

    // Market lookup (same engine as the appraisal page). Cache hits are always
    // served; a lookup that would SPEND a MarketCheck call first passes the
    // abuse gates. A gated lead flows into the specialist path below — the
    // customer is captured, just without an instant number.
    let market = null
    let neighbourComps = null
    const specId = !vin
      ? [year, make, model, trim].filter(Boolean).map(s => s.toLowerCase().replace(/\s+/g, '-')).join('_')
      : null
    try {
      const mArgs = { vin: vin.length === 17 ? vin : undefined, specId, postal, callerModel: model }
      const vehicleKey = marketCacheKey(mArgs)
      const cachedMkt = await getCachedMarket(vehicleKey)
      if (cachedMkt) {
        market = cachedMkt
      } else {
        const gate = await leadLookupGate({ ip: clientIp(req), vehicleKey })
        if (gate.allowed) {
          market = await marketForLead(mArgs)
          recordLeadLookup(clientIp(req), vehicleKey)
        }
        // gate refused → market stays null → noMarket → specialist follow-up.
      }
      // Car's km far from every listing → neighbour model years (1 call,
      // cached). Same gates as the market lookup; the same vehicle key never
      // adds to the per-IP count.
      const odoKm = Math.round(Number(b.odometer) || 0)
      if (market && market.mid && odoKm > 0 && needsNeighbourComps(market.comps, odoKm)) {
        const g = await leadLookupGate({ ip: clientIp(req), vehicleKey })
        const nb = await getNeighbourComps({ year, make, model, trim, postal, km: odoKm, allowFetch: g.allowed })
        if (nb && Array.isArray(nb.comps) && nb.comps.length) neighbourComps = nb.comps
      }
    } catch (e) { console.error('lead market error:', e.message) }

    // If the market lookup comes back empty, we DON'T lose the lead — persist it
    // flagged for specialist follow-up (no offer). Capturing the customer is the
    // whole point; a thin VinAudit response shouldn't drop them.
    const noMarket = !market || !market.mid
    const odometer = b.odometer != null && b.odometer !== '' ? Math.round(Number(b.odometer)) : null

    // Suggested buy (only when we have market data).
    const sb = noMarket ? null : computeSuggestedBuy(
      { marketMid: market.mid, marketDaysSupply: market.mds, make, comps: market.comps, extraComps: neighbourComps, odometer },
      WIDGET_DEALER
    )

    // The ONLY consumer adjustment: declared accident.
    const accident = !!b.accident
    const accidentAmount = b.accidentAmount != null && b.accidentAmount !== '' ? Number(b.accidentAmount) : null
    const deduction = accidentDeduction(accident, accidentAmount)
    // No market → no offer (specialist lead). Otherwise compute as usual.
    const offer = sb ? Math.max(0, sb.suggested - deduction) : null
    const confidence = sb ? sb.confidence : null
    // Gates that withhold the number (lead still persists for follow-up):
    //  • No market data at all (thin VinAudit response for this postal).
    //  • Thin market: too few comps for a stable number.
    //  • Extreme mileage: subject km far outside comps.
    const MIN_OFFER_COMPS = 6
    const thinMarket = noMarket || (Number(market?.compCount) || 0) < MIN_OFFER_COMPS
    const extremeKm = sb ? sb.kmExtreme === true : false

    // ── What the customer will actually SEE ─────────────────────────────
    // Computed HERE, once, so the response, the stored lead, and the team
    // email all describe the same thing. Previously the email carried the
    // market mid labelled "offer" while the customer saw the suggested buy —
    // two different numbers for one lead, and neither matched Vantage.
    const withhold = thinMarket || extremeKm
    let customerMessage
    if (extremeKm) {
      customerMessage = "Because of your vehicle's mileage, we want a specialist to confirm an accurate offer for you. They'll contact you using the details you gave us."
    } else if (thinMarket) {
      customerMessage = "The market for your vehicle is limited right now, so we want a specialist to give you an accurate offer. They'll contact you using the details you gave us."
    }
    // Every shown offer is a RANGE that starts at our number: the low end is
    // what we'd pay, the high end leaves room (OFFER_RANGE_PCT, default 4%) to
    // give a little on the call. Sellers who like to negotiate get somewhere to
    // push; sellers who don't take the starting number. The low end never goes
    // above the computed offer.
    const OFFER_RANGE_PCT = Number(process.env.OFFER_RANGE_PCT || 0.04)
    let offerRange = null
    if (!withhold && offer > 0) {
      const low = Math.floor(offer / 100) * 100
      const high = Math.max(low + 100, Math.round((offer * (1 + OFFER_RANGE_PCT)) / 100) * 100)
      offerRange = { low, high }
    }
    // One string describing the customer's screen, for the email and the logs.
    const customerShown = withhold
      ? 'No number shown — specialist follow-up'
      : offerRange
        ? `${fmtMoney(offerRange.low)} – ${fmtMoney(offerRange.high)} (range; ${fmtMoney(offerRange.low)} is the starting offer${confidence === 'Low' ? ', low confidence' : ''})`
        : fmtMoney(offer)

    // Customer-reported detail — appraiser context only, does NOT affect the offer.
    const clean = v => (v == null ? null : String(v).trim().slice(0, 2000) || null)
    const conditionOpinion = clean(b.conditionOpinion)
    const knownIssues = clean(b.knownIssues)
    const tireCondition = clean(b.tireCondition)
    const brakeCondition = clean(b.brakeCondition)
    const ownership = clean(b.ownership)
    const lienHolder = clean(b.lienHolder)
    const lienBalance = b.lienBalance != null && b.lienBalance !== '' ? Math.round(Number(b.lienBalance)) : null
    // Photos: array of compressed data-URLs from the widget. Cap count + total size.
    let photos = Array.isArray(b.photos) ? b.photos.filter(p => typeof p === 'string' && p.startsWith('data:image')) : []
    photos = photos.slice(0, 12)
    // Guard against oversized payloads (compressed client-side, but double-check).
    const totalBytes = photos.reduce((s, p) => s + p.length, 0)
    if (totalBytes > 8 * 1024 * 1024) photos = photos.slice(0, 6) // hard cap ~8MB

    const breakdown = sb ? {
      reasons: sb.reasons,
      targetRetail: sb.targetRetail,
      gross: sb.gross,
      recon: sb.recon,
      baseOffer: sb.suggested,
      accidentDeduction: deduction,
      ...(deduction ? { accidentNote: accidentAmount ? `Declared accident claim/estimate ${fmtMoney(accidentAmount)} → −${fmtMoney(deduction)}` : `Declared accident (amount not provided) → −${fmtMoney(deduction)}` } : {}),
    } : { note: 'No market comps found for this vehicle/postal at submission — specialist follow-up.' }

    // Persist if DB available; otherwise still return the offer.
    let leadId = null
    let duplicate = false
    let corrected = false
    let changesNote = ''
    if (pool) {
      // Same customer + same vehicle within 30 minutes is either a double-tap
      // (nothing changed → suppress, as before) or a CORRECTION — they typed
      // the wrong mileage, saw a wrong number, and resubmitted. A correction
      // updates the existing row and re-notifies the team as "updated", so the
      // inbox and the Leads page never keep quoting the wrong figure while the
      // customer's screen shows the right one.
      try {
        const dupe = await pool.query(
          `SELECT id, odometer, offer_amount, accident, resubmit_count FROM pending_leads
           WHERE created_at > now() - interval '30 minutes'
             AND coalesce(customer_email,'') = $1
             AND coalesce(customer_phone,'') = $2
             AND coalesce(vin,'') = $3
             AND coalesce(year,'') = $4 AND coalesce(make,'') = $5 AND coalesce(model,'') = $6
           LIMIT 1`,
          [email, phone, vin, year, make, model]
        )
        if (dupe.rows[0]) {
          const prev = dupe.rows[0]
          leadId = prev.id
          duplicate = true
          const kmChanged = (prev.odometer ?? null) !== (odometer ?? null)
          const offerChanged = (prev.offer_amount ?? null) !== (withhold ? null : offer ?? null)
          const accidentChanged = !!prev.accident !== !!accident
          corrected = kmChanged || offerChanged || accidentChanged
          if (!corrected) {
            // True replay — same inputs, same number. Suppress as before.
            console.warn(`lead DUPLICATE suppressed (unchanged replay) → lead ${leadId}: ${year} ${make} ${model}`)
          } else {
            const fmtKm = v => v == null ? '—' : Number(v).toLocaleString('en-CA') + ' km'
            const parts = []
            if (kmChanged) parts.push(`odometer ${fmtKm(prev.odometer)} → ${fmtKm(odometer)}`)
            if (accidentChanged) parts.push(`accident ${prev.accident ? 'yes' : 'no'} → ${accident ? 'yes' : 'no'}`)
            if (offerChanged) parts.push(`offer ${prev.offer_amount != null ? fmtMoney(prev.offer_amount) : '—'} → ${withhold ? 'withheld' : fmtMoney(offer)}`)
            changesNote = parts.join('; ')
            await pool.query(
              `UPDATE pending_leads SET
                 odometer=$1, accident=$2, accident_amount=$3,
                 offer_amount=$4, base_offer=$5, accident_deduction=$6,
                 offer_breakdown=$7, market_mid=$8, confidence=$9, thin_market=$10,
                 market_payload=COALESCE($20, market_payload),
                 condition_opinion=$11, known_issues=$12, tire_condition=$13, brake_condition=$14,
                 ownership=$15, lien_holder=$16, lien_balance=$17,
                 photos = COALESCE($18, photos),
                 updated_at = now(), resubmit_count = coalesce(resubmit_count,0) + 1
               WHERE id=$19`,
              [odometer, accident, accidentAmount,
               withhold ? null : offer, sb ? sb.suggested : null, deduction,
               JSON.stringify(breakdown), market ? market.mid : null, confidence, thinMarket,
               conditionOpinion, knownIssues, tireCondition, brakeCondition,
               ownership, lienHolder, lienBalance,
               photos.length ? JSON.stringify(photos) : null,
               leadId,
               market ? JSON.stringify(market) : null]
            )
            console.warn(`lead CORRECTED → lead ${leadId} (resubmit #${(prev.resubmit_count || 0) + 1}): ${changesNote}`)
          }
        }
      } catch (e) { console.error('lead dupe check:', e.message) }
    }
    if (pool && !duplicate) {
      try {
        const ins = await pool.query(
          `INSERT INTO pending_leads
            (dealer_key,vin,year,make,model,trim,odometer,postal,accident,accident_amount,
             customer_name,customer_email,customer_phone,offer_amount,base_offer,accident_deduction,
             offer_breakdown,market_mid,confidence,thin_market,
             condition_opinion,known_issues,tire_condition,brake_condition,ownership,lien_holder,lien_balance,photos,
             market_payload,status,source)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,
             $21,$22,$23,$24,$25,$26,$27,$28,$29,'pending',$30)
           RETURNING id`,
          [(b.dealer || '').toString().trim(), vin, year, make, model, trim, odometer, postal,
           accident, accidentAmount, name, email, phone, offer, sb ? sb.suggested : null, deduction,
           JSON.stringify(breakdown), market ? market.mid : null, confidence, thinMarket,
           conditionOpinion, knownIssues, tireCondition, brakeCondition, ownership, lienHolder, lienBalance,
           photos.length ? JSON.stringify(photos) : null,
           // The FULL comp set the offer was built from. Storing only the mid
           // meant working the lead into an appraisal had to fetch the same car
           // again minutes later — a second charge for data we already had.
           market ? JSON.stringify(market) : null, source]
        )
        leadId = ins.rows[0]?.id || null
      } catch (e) { console.error('lead insert error:', e.message) }
    }

    // Notify the team. A trade-in lead is only worth what it's worth if someone
    // calls quickly, and nobody watches a dashboard all day. Fire-and-forget:
    // the customer's offer must never wait on, or fail because of, an email.
    if ((leadMailer || LEAD_WEBHOOK_URL) && (!duplicate || corrected)) {
      const summary = {
        leadId,
        // Corrections re-notify: the team must not keep working the old number.
        updated: corrected,
        ...(corrected ? { changes: changesNote } : {}),
        vehicle: [year, make, model, trim].filter(Boolean).join(' '),
        vin,
        odometer: odometer ? Number(odometer).toLocaleString('en-CA') + ' km' : '',
        customerName: name, customerEmail: email, customerPhone: phone,
        postal,
        source,
        // EXACTLY what the customer's screen said — number, range, or the
        // specialist message. This is the headline figure for the email.
        customerShown,
        offer: withhold ? null : offer,
        offerRange,
        withheld: withhold,
        // Context, clearly labelled as context — NOT the offer. (This field
        // used to be sent AS "offer", which is why the email, the widget and
        // Vantage all showed different numbers for the same car.)
        marketMid: market && market.mid ? market.mid : null,
        confidence,
        thinMarket,
        submittedAt: new Date().toLocaleString('en-CA', { timeZone: 'America/Toronto' }),
        // A few photos, not all of them: the customer may send twelve, and
        // Gmail caps attachments at 25MB. Four is enough to judge condition
        // from a phone, and the rest are waiting in the lead itself.
        photos: photos.slice(0, 4),
      }
      if (leadMailer) {
        leadMailer.sendMail({
          from: `TradeLane Leads <${SMTP_USER}>`,
          to: LEAD_ALERT_TO,
          ...(summary.customerEmail ? { replyTo: summary.customerEmail } : {}),
          subject: `${summary.updated ? 'Updated lead' : 'New lead'}: ${summary.vehicle || 'vehicle'} - ${summary.customerName || 'customer'}`,
          text: leadEmailText(summary),
          attachments: photoAttachments(summary.photos),
        }).catch(e => console.error('lead email failed:', e.message))
      } else {
        fetch(LEAD_WEBHOOK_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(summary),
        }).catch(e => console.error('lead notify failed:', e.message))
      }
    }

    // This visit finished the form, so its half-finished copy is done.
    const sid = typeof b.sid === 'string' && /^[a-z0-9-]{8,64}$/i.test(b.sid) ? b.sid : ''
    if (pool && sid) {
      pool.query(`UPDATE partial_leads SET completed_at = now() WHERE sid = $1`, [sid]).catch(() => {})
    }

    // Instant acknowledgement to the seller, first submission only (a
    // correction or a double-tap doesn't send a second one).
    if (leadMailer && !duplicate && looksLikeEmail(email)) {
      leadMailer.sendMail({
        from: `TradeLane <${SMTP_USER}>`,
        to: email,
        replyTo: LEAD_ALERT_TO,
        subject: 'We got your car details - TradeLane',
        text: sellerAutoReplyText({
          customerName: name,
          vehicle: [year, make, model].filter(Boolean).join(' '),
          customerShown, withheld: withhold,
        }),
      }).catch(e => console.error('seller auto-reply failed:', e.message))
    }

    res.json({
      success: true,
      leadId,
      persisted: !!leadId,
      thinMarket,
      extremeKm,
      withheld: withhold,
      confidence,
      // When a gate trips → no number (specialist message). Otherwise a range
      // whose low end is the starting offer (see OFFER_RANGE_PCT).
      offer: withhold ? null : (offerRange ? null : offer),
      offerRange,
      // How many similar cars for sale the number rests on, for the proof line.
      compCount: withhold ? null : (Number(market?.compCount) || null),
      radiusKm: 160,
      message: customerMessage,
      vehicle: { year, make, model, trim, vin: vin || null },
    })
  } catch (err) {
    console.error('POST /api/leads error:', err.message)
    res.status(500).json({ error: 'Could not process this request. Please try again.' })
  }
})

// POST /api/leads/partial — the widget saves a half-finished form as the
// visitor goes. No market lookup and no email here: it only stores what was
// typed. Unfinished ones with a way to reach the visitor are emailed to the
// team by sweepPartialLeads once they've gone quiet.
app.post('/api/leads/partial', strictLimiter, async (req, res) => {
  try {
    const b = req.body || {}
    if (b.website || b.company || b._hp) return res.json({ ok: true })
    const sid = typeof b.sid === 'string' && /^[a-z0-9-]{8,64}$/i.test(b.sid) ? b.sid : ''
    if (!sid) return res.status(400).json({ error: 'Bad session' })
    if (!pool) return res.json({ ok: true, persisted: false })
    const vin = (b.vin || '').toString().toUpperCase().trim()
    const step = ['vehicle', 'details', 'contact'].includes(b.step) ? b.step : 'vehicle'
    const odometer = b.odometer != null && b.odometer !== '' && Number.isFinite(Number(b.odometer))
      ? Math.max(0, Math.min(2000000, Math.round(Number(b.odometer)))) : null
    const source = ((b.source || 'widget').toString().trim().toLowerCase()
      .replace(/[^a-z0-9_-]/g, '').slice(0, 32)) || 'widget'
    const vals = [
      sid, cleanStr(b.dealer, 60), isVin(vin) ? vin : null,
      cleanStr(b.year, 4), cleanStr(b.make, 40), cleanStr(b.model, 60), cleanStr(b.trim, 60),
      cleanStr(b.postal, 10), odometer,
      cleanStr(b.customerName, 120), cleanStr(b.customerEmail, 200), cleanStr(b.customerPhone, 40),
      step, source,
    ]
    // COALESCE keeps earlier answers if a later save sends a field blank.
    await pool.query(
      `INSERT INTO partial_leads
         (sid, dealer_key, vin, year, make, model, trim, postal, odometer,
          customer_name, customer_email, customer_phone, step, source)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       ON CONFLICT (sid) DO UPDATE SET
         dealer_key = COALESCE(EXCLUDED.dealer_key, partial_leads.dealer_key),
         vin = COALESCE(EXCLUDED.vin, partial_leads.vin),
         year = COALESCE(EXCLUDED.year, partial_leads.year),
         make = COALESCE(EXCLUDED.make, partial_leads.make),
         model = COALESCE(EXCLUDED.model, partial_leads.model),
         trim = COALESCE(EXCLUDED.trim, partial_leads.trim),
         postal = COALESCE(EXCLUDED.postal, partial_leads.postal),
         odometer = COALESCE(EXCLUDED.odometer, partial_leads.odometer),
         customer_name = COALESCE(EXCLUDED.customer_name, partial_leads.customer_name),
         customer_email = COALESCE(EXCLUDED.customer_email, partial_leads.customer_email),
         customer_phone = COALESCE(EXCLUDED.customer_phone, partial_leads.customer_phone),
         step = EXCLUDED.step,
         updated_at = now()
       WHERE partial_leads.completed_at IS NULL`,
      vals
    )
    res.json({ ok: true, persisted: true })
  } catch (e) {
    console.error('POST /api/leads/partial error:', e.message)
    res.status(500).json({ error: 'Could not save progress' })
  }
})

// GET /api/leads/partial — unfinished forms for the team, newest first.
app.get('/api/leads/partial', requireTeamKey, async (req, res) => {
  if (!pool) return res.json({ success: true, data: [] })
  try {
    const r = await pool.query(
      `SELECT * FROM partial_leads WHERE completed_at IS NULL ORDER BY updated_at DESC LIMIT 500`)
    res.json({ success: true, data: r.rows })
  } catch (e) {
    console.error('GET /api/leads/partial error:', e.message)
    res.status(500).json({ error: 'Could not load unfinished leads' })
  }
})

// Email the team about forms that stopped 20+ minutes ago with a name and a way
// to reach the visitor. Each is sent once. Rows older than 90 days are deleted:
// an unfinished form is worth a call this week, not a record to keep.
const PARTIAL_IDLE_MINUTES = Number(process.env.PARTIAL_IDLE_MINUTES || 20)
async function sweepPartialLeads() {
  if (!pool) return
  try {
    await pool.query(`DELETE FROM partial_leads WHERE created_at < now() - interval '90 days'`)
    if (!leadMailer) return
    const r = await pool.query(
      `UPDATE partial_leads SET alerted_at = now()
        WHERE sid IN (
          SELECT sid FROM partial_leads
           WHERE completed_at IS NULL AND alerted_at IS NULL
             AND (coalesce(customer_email,'') <> '' OR coalesce(customer_phone,'') <> '')
             AND updated_at < now() - make_interval(mins => $1)
             AND created_at > now() - interval '2 days'
           LIMIT 20)
        RETURNING *`, [PARTIAL_IDLE_MINUTES])
    for (const row of r.rows) {
      const vehicle = [row.year, row.make, row.model].filter(Boolean).join(' ')
      leadMailer.sendMail({
        from: `TradeLane Leads <${SMTP_USER}>`,
        to: LEAD_ALERT_TO,
        ...(looksLikeEmail(row.customer_email) ? { replyTo: row.customer_email } : {}),
        subject: `Unfinished lead: ${vehicle || 'vehicle'} - ${row.customer_name || row.customer_phone || row.customer_email}`,
        text: partialLeadText(row),
      }).catch(e => console.error('partial lead email failed:', e.message))
    }
  } catch (e) { console.error('partial sweep error:', e.message) }
}

// NOTE: /api/offer/prefetch was REMOVED. It warmed the market cache while the
// customer was still filling in the widget, spending a full MarketCheck lookup
// for every visitor who picked a vehicle — including the ones who never
// submitted. The offer path fetches once, at submit, and caches the result.

// GET /api/usage — MarketCheck calls consumed this calendar month, so the
// quota is visible BEFORE it runs out rather than discovered as a 429 in the
// middle of pricing a car.
app.get('/api/usage', async (req, res) => {
  try {
    const used = await mcCallsThisMonth()
    const budget = MC_MONTHLY_BUDGET
    res.json({
      success: true, used, budget,
      remaining: Math.max(0, budget - used),
      pct: budget ? Math.round((used / budget) * 100) : 0,
      leadCutoff: Math.floor(budget * MC_LEAD_CUTOFF_PCT),
      month: new Date().toISOString().slice(0, 7),
    })
  } catch (e) {
    res.json({ success: false, error: e.message })
  }
})

// GET /api/leads — Vantage reads pending leads (newest first). Optional ?status=
app.get('/api/leads', requireTeamKey, async (req, res) => {
  logAccess(req, 'leads.list', { subject: 'leads', detail: { status: req.query.status || 'all' } })
  if (!pool) return res.json({ success: true, leads: [], dbConnected: false })
  try {
    const status = (req.query.status || '').toString().trim()
    const params = []
    let where = 'WHERE deleted_at IS NULL'
    if (status) { params.push(status); where += ' AND status = $1' }
    const r = await pool.query(
      `SELECT * FROM pending_leads ${where} ORDER BY created_at DESC LIMIT 500`, params
    )
    res.json({ success: true, dbConnected: true, leads: r.rows })
  } catch (e) {
    console.error('GET /api/leads error:', e.message)
    res.status(500).json({ error: 'Could not load leads' })
  }
})

// PATCH /api/leads/:id — update status (e.g. converted/dismissed).
app.patch('/api/leads/:id', requireTeamKey, async (req, res) => {
  logAccess(req, 'leads.update', { subject: 'lead', subjectId: req.params.id, detail: { status: req.body?.status } })
  if (!pool) return res.status(503).json({ error: 'No database connected' })
  const id = Number(req.params.id)
  const status = (req.body?.status || '').toString().trim()
  const allowed = ['pending', 'converted', 'dismissed']
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid id' })
  if (!allowed.includes(status)) return res.status(400).json({ error: 'status must be one of: ' + allowed.join(', ') })
  try {
    const r = await pool.query('UPDATE pending_leads SET status=$1 WHERE id=$2 RETURNING id,status', [status, id])
    if (!r.rows.length) return res.status(404).json({ error: 'Lead not found' })
    res.json({ success: true, lead: r.rows[0] })
  } catch (e) {
    console.error('PATCH /api/leads error:', e.message)
    res.status(500).json({ error: 'Could not update lead' })
  }
})

// DELETE /api/leads/:id — soft delete, mirroring appraisals and vehicles.
// The row stays; GET /api/leads stops returning it. Clearing deleted_at in the
// database brings it back, so a mistaken bulk delete is not a data loss event.
app.delete('/api/leads/:id', requireTeamKey, async (req, res) => {
  logAccess(req, 'leads.delete', { subject: 'lead', subjectId: req.params.id })
  if (!pool) return res.status(503).json({ error: 'No database connected' })
  const id = Number(req.params.id)
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid id' })
  try {
    const r = await pool.query(
      'UPDATE pending_leads SET deleted_at=now() WHERE id=$1 AND deleted_at IS NULL RETURNING id', [id])
    if (!r.rows.length) return res.status(404).json({ error: 'Lead not found' })
    res.json({ success: true })
  } catch (e) {
    console.error('DELETE /api/leads error:', e.message)
    res.status(500).json({ error: 'Could not delete lead' })
  }
})

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    vinDecode: 'NHTSA — free',
    teamKeyFingerprint: keyFingerprint(TEAM_API_KEY),
    marketData: VINAUDIT_KEY && VINAUDIT_KEY !== 'YOUR_VINAUDIT_API_KEY_HERE' ? 'configured' : 'not configured',
    aiDescriptions: ANTHROPIC_KEY && ANTHROPIC_KEY !== 'YOUR_ANTHROPIC_API_KEY_HERE' ? 'configured' : 'not configured',
    leadsDb: LEADS_DB ? 'connected (DATABASE_URL present)' : 'NOT connected — attach Postgres in Railway to persist leads',
    marketCache: LEADS_DB ? `enabled (${MARKET_CACHE_TTL_HOURS}h TTL)` : 'disabled (no DB)'
  })
})

// ── Carfax Canada (mock now, structured for the real API) ──
// When you sign a Carfax Canada data agreement you'll get an endpoint + key.
// Set CARFAX_API_KEY (and adjust the request below to their spec). Until then,
// this returns deterministic mock data so the UI works. The frontend calls this
// route, so wiring the real API later requires NO frontend changes.
const CARFAX_API_KEY = process.env.CARFAX_API_KEY || ''
app.get('/api/carfax/:vin', strictLimiter, async (req, res) => {
  const vin = (req.params.vin || '').toUpperCase().trim()
  if (vin.length !== 17) return res.status(400).json({ error: 'VIN must be 17 characters' })

  // ── REAL API (enable when credentials exist) ──
  if (CARFAX_API_KEY) {
    try {
      // NOTE: replace URL/params/field-mapping with Carfax Canada's actual spec.
      // const r = await fetch(`https://api.carfax.ca/...?vin=${vin}`, {
      //   headers: { Authorization: `Bearer ${CARFAX_API_KEY}` }
      // })
      // const d = await r.json()
      // return res.json({ vin, fetchedAt:new Date().toISOString(),
      //   accidents: d.accidentCount, owners: d.ownerCount, lien: d.hasLien,
      //   odometer_issues: d.odometerProblem, total_loss: d.totalLoss,
      //   service_records: d.serviceRecordCount,
      //   last_reported_odometer: d.lastOdometer,
      //   clean: d.accidentCount===0 && !d.odometerProblem && !d.totalLoss,
      //   report_url: d.reportUrl, _source:'carfax' })
      // For now, fall through to mock even if a key is set but code above is stubbed.
    } catch (e) {
      console.error('Carfax API error:', e.message)
      // fall through to mock on error so the UI still functions
    }
  }

  // ── MOCK (deterministic from VIN so the same car returns the same report) ──
  const seed = vin.split('').reduce((s, c) => s + c.charCodeAt(0), 0)
  const rnd = (n) => (seed * 9301 + 49297) % n
  const accidents = rnd(10) < 7 ? 0 : 1 + (rnd(3) % 2)
  const clean = accidents === 0
  res.json({
    vin, fetchedAt: new Date().toISOString(),
    accidents,
    owners: 1 + (rnd(5) % 3),
    lien: rnd(10) > 8,
    odometer_issues: false,
    total_loss: false,
    service_records: 2 + (rnd(13) % 8),
    last_reported_odometer: Math.round(vin.charCodeAt(5) * 800 + 20000),
    clean,
    report_url: `https://www.carfax.ca/vehicle-history-report?vin=${vin}`,
    _source: 'mock',
  })
})

// Sweep on boot, then daily. A deploy happens often enough that boot alone
// would mostly work, but not reliably — a server left running for weeks would
// never clear anything.
setTimeout(anonymiseOldLeads, 30 * 1000)
setInterval(anonymiseOldLeads, 24 * 60 * 60 * 1000)
setTimeout(sweepPartialLeads, 60 * 1000)
setInterval(sweepPartialLeads, 5 * 60 * 1000)

app.listen(PORT, () => {
  console.log(`\n✅ Vantage server running on http://localhost:${PORT}`)
  console.log(`   Lead retention: personal fields cleared after ${RETENTION_DAYS} days`)
  console.log(`   VIN decode: NHTSA (free, no key needed)`)
  console.log(`   Market provider: ${MARKET_PROVIDER}${MARKET_PROVIDER === 'marketcheck' ? (MARKETCHECK_API_KEY ? ' ✅' : ' ⚠ set MARKETCHECK_API_KEY') : (VINAUDIT_KEY ? ' ✅' : ' ⚠ set VINAUDIT_KEY')}`)
  if (MARKET_PROVIDER === 'marketcheck') console.log(`   VIN decode: ${USE_NEOVIN ? 'NeoVIN (cached, best trim/drivetrain)' : 'NHTSA only (USE_NEOVIN=false)'}`)
  const aiStatus = ANTHROPIC_KEY && ANTHROPIC_KEY !== 'YOUR_ANTHROPIC_API_KEY_HERE'
    ? 'configured ✅'
    : 'not configured — add key to config.json for AI descriptions'
  console.log(`   AI descriptions: ${aiStatus}`)
  // Security posture at boot — make gaps loud so they're not missed in prod.
  console.log(`   ── Security ──`)
  console.log(`   CORS: ${allowedOrigins.length ? `restricted to ${allowedOrigins.join(', ')} ✅` : '⚠ OPEN (set ALLOWED_ORIGIN in production)'}`)
  console.log(`   Team API gate: ${TEAM_API_KEY ? 'enabled ✅' : '⚠ OPEN — lead read/modify endpoints are PUBLIC (set TEAM_API_KEY in production)'}`)
  console.log(`   Rate limiting: enabled ✅ (general 120/min, strict 15/min)\n`)
})
