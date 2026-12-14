// Pricing-brain tests. Run with: node --test tests/
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  priceAtMileage, needsNeighbourComps, yearStepFrom, adjustNeighbourComps,
  kmAdjustedMarket, computeSuggestedBuy, MAX_OF_MEDIAN, MIN_OF_MEDIAN,
} from '../shared/suggestedBuy.js'

// A believable market: value falls fastest early (√km shape), ±5% noise that
// is fixed so the tests are repeatable.
const truth = km => 30000 - 30.15 * Math.sqrt(km)
const noise = i => [0.97, 1.03, 1.0, 0.95, 1.05, 0.99, 1.02, 0.98, 1.04, 0.96][i % 10]
function market(kms, f = truth, extra = {}) {
  return kms.map((km, i) => ({ price: Math.round(f(km) * noise(i)), mileage: km, status: 'active', ...extra }))
}
const civicKms = Array.from({ length: 20 }, (_, i) => 70000 + i * 4200)   // 70k–150k
const civic = market(civicKms)
const mid = 20000

test('low-km car is priced above the straight-line read and near the true curve', () => {
  const pm = priceAtMileage(civic, 40000, mid)
  assert.equal(pm.basis, 'curve')
  assert.ok(pm.price > 23000, `expected > $23,000, got ${pm.price}`)
  assert.ok(pm.price <= truth(40000) * 1.03, `should not overshoot the curve much, got ${pm.price}`)
  assert.equal(pm.kmInRange, false)
  assert.equal(pm.extreme, false)
  assert.equal(pm.confidence, 'Medium')
})

test('a car in the middle of the market lands near the middle price', () => {
  const pm = priceAtMileage(civic, 110000, mid)
  assert.ok(Math.abs(pm.price - truth(110000)) < 700, `got ${pm.price}`)
  assert.ok(pm.slope < 0)
})

test('higher km always prices lower', () => {
  const a = priceAtMileage(civic, 60000, mid).price
  const b = priceAtMileage(civic, 100000, mid).price
  const c = priceAtMileage(civic, 160000, mid).price
  assert.ok(a > b && b > c, `${a} > ${b} > ${c}`)
})

test('past the listings the curve continues on its tangent, not steeper', () => {
  const pm = priceAtMileage(civic, 5000, mid)
  // The raw √ curve would give truth(5000) ≈ $27,900; the tangent stays below it.
  assert.ok(pm.price < truth(5000), `got ${pm.price}`)
  assert.equal(pm.extreme, true)
  assert.equal(pm.confidence, 'Low')
})

test('result is held within the market limits', () => {
  const steep = market(civicKms, km => 60000 - 120 * Math.sqrt(km))
  const m = 20000
  const pm = priceAtMileage(steep, 1000, m)
  assert.ok(pm.price <= m * MAX_OF_MEDIAN)
  const pm2 = priceAtMileage(steep, 900000, m)
  assert.ok(pm2.price >= m * MIN_OF_MEDIAN)
  assert.ok(pm.capped || pm2.capped)
})

test('too few listings falls back to the median', () => {
  const pm = priceAtMileage(civic.slice(0, 4), 40000, mid)
  assert.equal(pm.basis, 'median')
  assert.equal(pm.price, mid)
})

test('price rising with km falls back to the median', () => {
  const backwards = market(civicKms, km => 10000 + 0.08 * km)
  const pm = priceAtMileage(backwards, 40000, mid)
  assert.equal(pm.basis, 'median')
})

test('sold listings are not treated as active listings', () => {
  const withSoldFar = [...civic, ...market([140000, 145000, 150000], km => 5000, { status: 'dropped' })]
  const a = priceAtMileage(civic, 40000, mid).price
  const b = priceAtMileage(withSoldFar, 40000, mid).price
  assert.equal(a, b, 'sold listings far from the car must not move the price')
})

test('sold listings near the car nudge the price, by at most 7.5%', () => {
  const base = priceAtMileage(civic, 100000, mid).price
  const low = [...civic, ...market([95000, 100000, 105000], km => truth(km) * 0.9, { status: 'dropped' })]
  const pm = priceAtMileage(low, 100000, mid)
  assert.ok(pm.soldCount === 3)
  assert.ok(pm.price < base && pm.price >= base * 0.925 - 1, `${pm.price} vs ${base}`)
  const crazy = [...civic, ...market([95000, 100000, 105000], km => truth(km) * 3, { status: 'dropped' })]
  assert.ok(priceAtMileage(crazy, 100000, mid).price <= Math.round(base * 1.075) + 1)
})

test('close-km listings count more than far ones', () => {
  // Two markets that agree near 100k but disagree at the far end.
  const kms = Array.from({ length: 24 }, (_, i) => 40000 + i * 7000)
  const bent = market(kms, km => km > 150000 ? truth(km) - 3000 : truth(km))
  const near = priceAtMileage(bent, 100000, mid).price
  assert.ok(Math.abs(near - truth(100000)) < 900, `got ${near}`)
})

test('neighbour years only when few listings are near the car', () => {
  assert.equal(needsNeighbourComps(civic, 40000), true)
  assert.equal(needsNeighbourComps(civic, 110000), false)
  assert.equal(needsNeighbourComps(civic, null), false)
  assert.equal(needsNeighbourComps([], 40000), false)
})

test('year step is measured from neighbour years and held to 3–15%', () => {
  const older = [{ price: 18000 }, { price: 18500 }, { price: 19000 }]
  const newer = [{ price: 21780 }, { price: 22385 }, { price: 22990 }]    // ≈ +10%/yr
  const s = yearStepFrom(older, newer)
  assert.equal(s.measured, true)
  assert.ok(Math.abs(s.pct - 0.10) < 0.005, `got ${s.pct}`)
  assert.deepEqual(yearStepFrom(older, []), { pct: 0.08, measured: false })
  assert.equal(yearStepFrom(older, newer.map(c => ({ price: c.price * 3 }))).pct, 0.15)
})

test('neighbour listings are translated to the car’s model year', () => {
  const adj = adjustNeighbourComps([{ price: 20000, mileage: 40000 }], [{ price: 22000, mileage: 40000 }], 0.1)
  assert.equal(adj[0].price, 22000)   // one year older → +10%
  assert.equal(adj[1].price, 20000)   // one year newer → ÷1.10
  assert.ok(adj.every(c => c.yearAdjusted))
})

test('neighbour years pull a low-km price toward listings at similar km', () => {
  const older = market([30000, 38000, 45000, 52000], km => truth(km) / 1.08)
  const newer = market([28000, 35000, 42000, 50000], km => truth(km) * 1.08)
  const step = yearStepFrom(older, newer)
  const extra = adjustNeighbourComps(older, newer, step.pct)
  const without = priceAtMileage(civic, 40000, mid)
  const withN = priceAtMileage(civic, 40000, mid, { extraComps: extra })
  assert.equal(withN.neighbourCount, 8)
  assert.equal(withN.kmInRange, true)
  assert.ok(Math.abs(withN.price - truth(40000)) <= Math.abs(without.price - truth(40000)) + 50,
    `with ${withN.price}, without ${without.price}, truth ${Math.round(truth(40000))}`)
})

test('km-adjusted market moves low, mid and high together', () => {
  const band = kmAdjustedMarket({ marketLow: 18500, marketMid: mid, marketHigh: 21500, odometer: 40000, comps: civic })
  assert.ok(band.mid > mid)
  assert.equal(band.low - 18500, band.shift)
  assert.equal(band.high - 21500, band.shift)
  assert.equal(kmAdjustedMarket({ marketMid: mid, odometer: 40000, comps: [] }), null)
})

test('suggested buy uses the km-matched price', () => {
  const sb = computeSuggestedBuy({ marketMid: mid, odometer: 40000, comps: civic, make: 'Honda' },
    { marketPositionPct: 97, avgRecon: 1500 })
  const pm = priceAtMileage(civic, 40000, mid)
  assert.equal(sb.basisPrice, pm.price)
  assert.equal(sb.targetRetail, Math.round(pm.price * 0.97))
  assert.equal(sb.suggested, sb.targetRetail - sb.gross - 1500)
})
