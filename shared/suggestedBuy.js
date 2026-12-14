// ─────────────────────────────────────────────────────────────────────────
// SHARED OFFER BRAIN — single source of truth for the suggested-buy number.
//
// Imported by BOTH the browser app (src/App.jsx, via Vite) and the backend
// (server.js, via Node). Keeping the math in ONE file guarantees the widget's
// instant offer and Vantage's appraisal page produce the identical number.
//
// Plain ESM, no React/Node-specific dependencies — safe in either context.
// ─────────────────────────────────────────────────────────────────────────

// Money formatter used in the plain-English rationale (matches the client's fmt).
export const fmt = n => n ? `$${Number(n).toLocaleString('en-CA')}` : '—';

// Makes that carry more reconditioning risk (higher parts/labour).
export const LUXURY_MAKES = new Set(['land rover','range rover','jaguar','bmw','mercedes-benz','mercedes','audi','porsche','lexus','infiniti','acura','cadillac','volvo','genesis','maserati','bentley','tesla','lincoln','alfa romeo']);

// Confidence from comp depth.
export function confidenceFrom(a) {
  const n = Number(a.activeComps) || (a._comps ? a._comps.length : 0);
  if (n >= 12) return 'High';
  if (n >= 6) return 'Medium';
  return 'Low';
}

// ── History / accident adjustment ───────────────────────────────────────
// The canonical rule for pulling the buy down on reported accidents is the
// claim-$ rule (per incident):
//   claim/estimate < $3,000  → −$500
//   claim/estimate ≥ $3,000  → −⅓ of the amount
//   (if both a claim AND an estimate exist for one incident, use the CLAIM)
// This is the SAME math as the widget's accidentDeduction — unified here so
// there is one accident rule everywhere.
//
// DATA SOURCE, best-available:
//   • Real Carfax with per-incident claim amounts  → exact claim-$ rule (primary)
//   • Carfax reports not-clean but NO claim amounts → −5% of target retail (fallback)
//   • Clean / no Carfax                             → 0
//
// Until real Carfax Canada integration lands, no claim amounts flow in, so this
// returns the −5% fallback exactly as before — current numbers are UNCHANGED.
//
// `carfax` shape (future): { clean: boolean, incidents?: [{ claim?: number, estimate?: number }] }
export function historyAdjustment(carfax, targetRetail) {
  if (!carfax || carfax.clean !== false) return 0;

  // PRIMARY: real per-incident claim/estimate dollars (when Carfax provides them).
  const incidents = Array.isArray(carfax.incidents) ? carfax.incidents : [];
  const withAmounts = incidents.filter(i => {
    const v = Number(i && (i.claim != null ? i.claim : i.estimate));
    return Number.isFinite(v) && v > 0;
  });
  if (withAmounts.length > 0) {
    let total = 0;
    for (const i of withAmounts) {
      // Use the CLAIM value when both claim and estimate exist for an incident.
      const amt = Number(i.claim != null ? i.claim : i.estimate);
      total += amt < 3000 ? 500 : Math.round(amt / 3);
    }
    return -total;
  }

  // FALLBACK: Carfax flags issues but gives no claim amounts → flat −5%.
  return -Math.round(targetRetail * 0.05);
}

// ── Price ↔ mileage pattern (market-derived) ────────────────────────────
// Read what a km is worth for THIS vehicle from the comp set itself, then price
// the appraised car at its own km. Four things shape the read:
//
//  1. A CURVE, not a straight line: price = a + b·√km. Cars lose value fastest
//     in their early km, which a straight line can't show — it underpriced
//     low-km cars. Past the last listing the curve is continued along its own
//     tangent (it doesn't keep steepening toward 0 km), and the result is held
//     within MIN_OF_MEDIAN..MAX_OF_MEDIAN of the median listing price.
//  2. CLOSE-KM WEIGHTING: listings with km near the appraised car's count more
//     (a bell-curve weight around its km, with a floor so the whole market
//     still shapes the line).
//  3. NEIGHBOUR YEARS (optional `extraComps`): when the car's km is far from
//     every listing, the server pulls one model year either side at similar km,
//     already adjusted to this model year. They join the fit at reduced weight.
//  4. SOLD LISTINGS: listings that recently left the market (status 'dropped')
//     near the car's km nudge the price toward what actually sold, by at most
//     ±SOLD_MAX_NUDGE.
//
// Returns:
//   { price, basis, confidence, slope, compCount, kmInRange, extreme, note,
//     curve, soldFactor, soldCount, neighbourCount, capped }
//   • price  — predicted retail at subjectKm (or median fallback)
//   • basis  — 'curve' | 'median'
//   • slope  — $ per km AT the car's km (negative), for display
//   • curve  — km → price function for the fitted market (null on fallback)
export const MIN_PTS = 6                 // below this, a fit isn't reliable
export const NEAR_KM = 25000             // "a listing like mine" = within this many km
export const NEIGHBOUR_WEIGHT = 0.7      // a year-adjusted listing counts 70%
export const MIN_OF_MEDIAN = 0.55        // never price below 55% of the median listing
export const MAX_OF_MEDIAN = 1.40        // …or above 140% of it
export const SOLD_MAX_NUDGE = 0.075      // sold prices move the number by ±7.5% at most

const median = arr => {
  const s = [...arr].sort((a, b) => a - b)
  if (!s.length) return null
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
const quantile = (arr, q) => {
  const s = [...arr].sort((a, b) => a - b)
  if (!s.length) return null
  const i = (s.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i)
  return s[lo] + (s[hi] - s[lo]) * (i - lo)
}

// Points with a usable price and km. Active listings by default; sold
// ('dropped') ones only when asked; the subject car itself never.
export function compPoints(comps, { sold = false } = {}) {
  return (comps || [])
    .filter(c => c && !c.isSubject && ((c.status === 'dropped') === sold))
    .map(c => ({ x: Number(c.mileage), y: Number(c.price) }))
    .filter(p => Number.isFinite(p.x) && p.x > 0 && Number.isFinite(p.y) && p.y > 0)
}

// True when fewer than 3 active listings sit within NEAR_KM of the car — the
// one case where it's worth spending calls on neighbouring model years.
export function needsNeighbourComps(comps, subjectKm) {
  const km = Number(subjectKm)
  if (!Number.isFinite(km) || km <= 0) return false
  const pts = compPoints(comps)
  if (!pts.length) return false
  return pts.filter(p => Math.abs(p.x - km) <= NEAR_KM).length < 3
}

// Year step from the neighbour years themselves: both sets are pulled in the
// same km window, so newer ÷ older ≈ (1+step)². Falls back to `fallbackPct`
// when either side is too thin, and is held to 3%–15% a year.
export function yearStepFrom(older, newer, fallbackPct = 0.08) {
  const o = (older || []).map(c => Number(c.price)).filter(p => p > 0)
  const n = (newer || []).map(c => Number(c.price)).filter(p => p > 0)
  if (o.length < 3 || n.length < 3) return { pct: fallbackPct, measured: false }
  const ratio = median(n) / median(o)
  if (!(ratio > 0)) return { pct: fallbackPct, measured: false }
  const pct = Math.min(0.15, Math.max(0.03, Math.sqrt(ratio) - 1))
  return { pct: Math.round(pct * 1000) / 1000, measured: true }
}

// Translate neighbour-year listings to the subject's model year.
export function adjustNeighbourComps(older, newer, stepPct) {
  const tag = (c, f, dy) => ({ ...c, price: Math.round(Number(c.price) * f), rawPrice: Number(c.price), yearOffset: dy, yearAdjusted: true })
  return [
    ...(older || []).filter(c => Number(c.price) > 0).map(c => tag(c, 1 + stepPct, -1)),
    ...(newer || []).filter(c => Number(c.price) > 0).map(c => tag(c, 1 / (1 + stepPct), +1)),
  ]
}

// Weighted least squares for y = a + b·√x.
function fitSqrt(pts) {
  let sw = 0, st = 0, sy = 0, stt = 0, sty = 0
  for (const p of pts) {
    const t = Math.sqrt(p.x)
    sw += p.w; st += p.w * t; sy += p.w * p.y; stt += p.w * t * t; sty += p.w * t * p.y
  }
  const den = sw * stt - st * st
  if (!(sw > 0) || !(Math.abs(den) > 1e-9)) return null
  const b = (sw * sty - st * sy) / den
  const a = (sy - b * st) / sw
  const my = sy / sw
  let tot = 0, res = 0
  for (const p of pts) {
    tot += p.w * (p.y - my) ** 2
    res += p.w * (p.y - (a + b * Math.sqrt(p.x))) ** 2
  }
  return { a, b, r2: tot > 0 ? 1 - res / tot : 0 }
}

export function priceAtMileage(comps, subjectKm, medianMid, opts = {}) {
  const km = Number(subjectKm)
  const active = compPoints(comps)
  const extra = compPoints((opts.extraComps || []).map(c => ({ ...c, status: 'active' })))
  const sold = compPoints(comps, { sold: true })
  const mid = Number(medianMid) || median(active.map(p => p.y)) || null

  const fallback = (note, o = {}) => ({
    price: mid, basis: 'median',
    confidence: o.force || (active.length >= 12 ? 'High' : active.length >= MIN_PTS ? 'Medium' : 'Low'),
    slope: null, compCount: active.length, kmInRange: null,
    extreme: !!o.extreme, note, curve: null,
    soldFactor: 1, soldCount: 0, neighbourCount: 0, capped: false,
  })

  if (!Number.isFinite(km) || km <= 0) return fallback('no odometer — using median market price')
  if (active.length + extra.length < MIN_PTS || active.length < 3) {
    return fallback('too few comps with mileage — using median market price')
  }

  const all = [...active.map(p => ({ ...p, base: 1 })), ...extra.map(p => ({ ...p, base: NEIGHBOUR_WEIGHT }))]
  const xs = all.map(p => p.x).sort((a, b) => a - b)
  const kmMin = xs[0], kmMax = xs[xs.length - 1]
  if (kmMax - kmMin < 1) return fallback('comps have no mileage spread — using median market price')

  // Close-km weighting. Bandwidth follows the spread of the market, never
  // narrower than 20,000 km; the 0.25 floor keeps far listings in the shape.
  const bw = Math.max(20000, 0.5 * (quantile(xs, 0.75) - quantile(xs, 0.25)))
  const pts = all.map(p => ({ ...p, w: p.base * (0.25 + 0.75 * Math.exp(-0.5 * ((p.x - km) / bw) ** 2)) }))

  const fit = fitSqrt(pts)
  if (!fit) return fallback('comps have no mileage spread — using median market price')
  // Price RISING with km means km doesn't explain price here (trims/options
  // dominate) — don't let that inflate a high-km car.
  if (fit.b >= 0) {
    return fallback('mileage does not track price in this market — using median; verify mileage manually', { force: 'Medium' })
  }
  const f = x => fit.a + fit.b * Math.sqrt(x)
  const df = x => fit.b / (2 * Math.sqrt(x))
  // Beyond the listings, continue along the edge tangent instead of the curve.
  const curve = x => x < kmMin ? f(kmMin) + df(kmMin) * (x - kmMin)
    : x > kmMax ? f(kmMax) + df(kmMax) * (x - kmMax)
    : f(x)

  const span = kmMax - kmMin
  const kmInRange = km >= kmMin - span * 0.15 && km <= kmMax + span * 0.15
  const extreme = km < kmMin - span * 0.5 || km > kmMax + span * 0.5

  let predicted = curve(km)
  if (!Number.isFinite(predicted) || predicted <= 0) {
    return fallback('appraised mileage far outside comparable listings — specialist review needed', { force: 'Low', extreme: true })
  }

  // Sold nudge: how sold listings near this km compare with the active curve.
  let soldFactor = 1, soldCount = 0
  const soldNear = sold.filter(p => Math.abs(p.x - km) <= Math.max(30000, 1.5 * bw))
  if (soldNear.length >= 3) {
    const r = median(soldNear.map(p => p.y / curve(p.x)).filter(v => Number.isFinite(v) && v > 0))
    if (r) {
      soldFactor = 1 + Math.max(-SOLD_MAX_NUDGE, Math.min(SOLD_MAX_NUDGE, 0.5 * (r - 1)))
      soldCount = soldNear.length
      predicted *= soldFactor
    }
  }

  // Weak fit: blend toward the median so a spurious slope can't dominate.
  if (fit.r2 < 0.15 && mid > 0) predicted = 0.5 * predicted + 0.5 * mid

  let capped = false
  if (mid > 0) {
    const lo = mid * MIN_OF_MEDIAN, hi = mid * MAX_OF_MEDIAN
    if (predicted < lo) { predicted = lo; capped = true }
    if (predicted > hi) { predicted = hi; capped = true }
  }
  predicted = Math.round(predicted)

  const n = pts.length
  let confidence = 'High'
  if (extreme || fit.r2 < 0.15) confidence = 'Low'
  else if (!kmInRange || fit.r2 < 0.4 || n < 12) confidence = 'Medium'

  const parts = []
  if (extreme) parts.push('appraised mileage is far outside comparable listings — value extrapolated, low confidence')
  else parts.push(kmInRange ? 'mileage-matched to comparable market' : 'appraised mileage near edge of comparable range')
  if (extra.length) parts.push(`includes ${extra.length} year-adjusted listings at similar km`)
  if (soldCount) parts.push(`${soldFactor >= 1 ? '+' : '−'}${Math.abs(Math.round((soldFactor - 1) * 1000) / 10)}% from ${soldCount} recent sales near this km`)
  if (capped) parts.push('held within the market range')

  return {
    price: predicted, basis: 'curve', confidence,
    slope: Math.round(df(Math.min(Math.max(km, kmMin), kmMax)) * 1000) / 1000,
    compCount: active.length, kmInRange, extreme, note: parts.join('; '),
    curve, soldFactor, soldCount, neighbourCount: extra.length, capped,
  }
}

// ONE km-adjusted market, used everywhere a market number is shown: the car's
// km-matched value becomes the middle, and low/high move by the same amount.
// `a` is appraisal-shaped: marketLow/Mid/High, odometer, comps (or _comps),
// optional extraComps (or _nbrComps).
export function kmAdjustedMarket(a) {
  const low = Number(a.marketLow), mid = Number(a.marketMid), high = Number(a.marketHigh)
  if (!(mid > 0)) return null
  const comps = a.comps || a._comps
  const km = Number(a.odometer)
  if (!Array.isArray(comps) || !comps.length || !(km > 0)) return null
  const pm = priceAtMileage(comps, km, mid, { extraComps: a.extraComps || a._nbrComps })
  if (!pm || !(pm.price > 0) || pm.basis !== 'curve') return null
  const shift = pm.price - mid
  return {
    low: low > 0 ? Math.round(low + shift) : null,
    mid: pm.price,
    high: high > 0 ? Math.round(high + shift) : null,
    shift: Math.round(shift), pm,
  }
}

// Target gross scales with the car's price — you need more margin on an
// expensive unit than a cheap one (carrying cost, risk, slower turn at the top).
// Brackets through $80k, then 10% of price above that so it never plateaus.
export function tieredGross(marketPrice) {
  const p = Number(marketPrice);
  if (!Number.isFinite(p) || p <= 0) return 2500;   // safe default
  if (p < 15000) return 1500;
  if (p < 30000) return 2500;
  if (p < 50000) return 3500;
  if (p < 80000) return 5000;
  return Math.round(p * 0.10);                       // $80k+ → 10% of price
}

// Appraise BACKWARD from dealer target retail to a suggested purchase price.
// `a`: appraisal/vehicle-shaped object (marketMid, marketDaysSupply, make,
//      optional reconCost/certCost/pack/targetGrossOverride/carfax/activeComps).
// `dealer`: pricing strategy (marketPositionPct, targetGross, avgRecon).
// Returns { suggested, targetRetail, gross, recon, reasons, confidence } or null.
export function computeSuggestedBuy(a, dealer) {
  const mid = Number(a.marketMid);
  if (!mid || mid <= 0) return null;
  const d = dealer || {};
  const positionPct = Number(d.marketPositionPct) || 97;
  // Per-appraisal override takes priority over everything — lets the appraiser
  // demand a specific gross on a given unit. The price-based tier (below, once we
  // know the market price) is the default when there's no override.
  const overrideGross = a.targetGrossOverride !== '' && a.targetGrossOverride != null ? Number(a.targetGrossOverride) : null;
  // Recon: use what's entered on the appraisal; else the dealer's average.
  const reconEntered = a.reconCost !== '' && a.reconCost != null;
  let recon = reconEntered ? Number(a.reconCost) : (Number(d.avgRecon) || 0);
  const otherCosts = Number(a.certCost || 0) + Number(a.pack || 0);

  const reasons = [];

  // 1) Price basis. When we have the comp set AND the subject's odometer, derive
  //    a MILEAGE-MATCHED price from the price↔km pattern in the comps (the market
  //    tells us what this car is worth at its actual km). Otherwise fall back to
  //    the flat market mid (identical to prior behavior).
  let basisPrice = mid;
  let kmConfidence = null;       // 'High'|'Medium'|'Low' from the mileage fit
  let kmExtreme = false;         // true ONLY when km is far outside the comps
  let kmNote = null;
  const comps = Array.isArray(a.comps) ? a.comps : null;
  const subjectKm = a.odometer != null && a.odometer !== '' ? Number(a.odometer) : null;
  if (comps && comps.length && Number.isFinite(subjectKm) && subjectKm > 0) {
    const pm = priceAtMileage(comps, subjectKm, mid, { extraComps: a.extraComps });
    if (pm && pm.price > 0) {
      basisPrice = pm.price;
      kmConfidence = pm.confidence;
      kmExtreme = !!pm.extreme;
      kmNote = pm.note;
      if (pm.basis === 'curve') {
        reasons.push(`Mileage-matched price ${fmt(basisPrice)} at ${Number(subjectKm).toLocaleString('en-CA')} km (${pm.note})`);
      } else {
        reasons.push(`Using median market price ${fmt(basisPrice)} — ${pm.note}`);
      }
    }
  }

  // Target retail = mileage-matched (or median) price × dealer's position.
  const targetRetail = Math.round(basisPrice * (positionPct / 100));
  reasons.push(`Retail target ${fmt(targetRetail)} (${positionPct}% of ${fmt(basisPrice)})`);

  // 2) Base target gross. Override wins; otherwise scale gross with the car's
  //    market price (more margin on expensive units). Then MDS adjusts on top.
  const baseGross = (overrideGross != null && overrideGross > 0)
    ? overrideGross
    : tieredGross(basisPrice);
  let gross = baseGross;
  if (overrideGross != null && overrideGross > 0) {
    reasons.push(`Using your ${fmt(overrideGross)} target gross (override)`);
  } else {
    reasons.push(`Base gross ${fmt(baseGross)} — scaled to ${fmt(basisPrice)} vehicle`);
  }
  const mds = Number(a.marketDaysSupply);
  if (Number.isFinite(mds) && mds > 0) {
    if (mds >= 90) { gross = baseGross + 1500; reasons.push(`+$1,500 gross — slow market (${mds}-day supply), longer hold`); }
    else if (mds >= 60) { gross = baseGross + 1000; reasons.push(`+$1,000 gross — softer market (${mds}-day supply)`); }
    else if (mds <= 30) { gross = Math.max(1000, baseGross - 500); reasons.push(`−$500 gross — fast mover (${mds}-day supply), turns quickly`); }
  }

  // 3) Luxury makes carry more reconditioning risk. If the user hasn't entered
  //    their own recon, bump the assumed recon (and flag it either way).
  const isLux = LUXURY_MAKES.has(String(a.make || '').toLowerCase());
  if (isLux) {
    if (!reconEntered) { recon = Math.max(recon, 2500); reasons.push(`Recon assumed ${fmt(recon)} — luxury make, higher recon risk`); }
    else { reasons.push('Luxury make — verify recon covers higher parts/labour'); }
  }

  // 4) History (Carfax): reported accidents/issues pull the buy down. Uses the
  //    claim-$ rule when real claim amounts are available; falls back to −5%
  //    when Carfax only reports not-clean. See historyAdjustment above.
  const historyAdj = historyAdjustment(a.carfax, targetRetail);
  if (historyAdj !== 0) {
    reasons.push(`${fmt(historyAdj)} — reported history issues (Carfax)`);
  }

  // Suggested buy = retail − gross − recon − other costs + history adj.
  const suggested = Math.round(targetRetail - gross - recon - otherCosts + historyAdj);
  if (suggested <= 0) return null;

  // Overall confidence: the comp-count confidence, downgraded if the mileage fit
  // is weak (subject km far from comps / poor pattern). The widget uses kmConfidence
  // to decide whether to show the number or route to a specialist.
  const compConf = confidenceFrom(a);
  const rank = { Low: 0, Medium: 1, High: 2 };
  const overallConfidence = kmConfidence
    ? (rank[kmConfidence] < rank[compConf] ? kmConfidence : compConf)
    : compConf;

  return {
    suggested,
    targetRetail,
    basisPrice,
    gross,
    recon,
    reasons,
    confidence: overallConfidence,
    compConfidence: compConf,
    kmConfidence,           // null when no mileage match was done
    kmExtreme,              // true ONLY when km is far outside comps (gate the widget)
    kmNote,
  };
}

// The ONLY consumer-side adjustment (widget): a customer-DECLARED accident.
//   amount < $3,000  → flat −$500
//   amount ≥ $3,000  → −⅓ of the claim/estimate amount
//   declared but no amount → −$500 floor
export function accidentDeduction(declared, amount) {
  if (!declared) return 0;
  const amt = Number(amount);
  if (!Number.isFinite(amt) || amt <= 0) return 500;
  return amt < 3000 ? 500 : Math.round(amt / 3);
}
