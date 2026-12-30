import { existsSync, readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { beforeAll, describe, expect, it } from 'vitest'
import { montrealTime } from '../src/engine/hash'
import { decode } from '../src/engine/tiles/codec'
import { serviceOrigin, Timetable, type TimetableIndex } from '../src/engine/transit/Timetable'
import { MODES } from '../src/engine/transit/types'
import type { TransitMode } from '../src/state/store'

/** Compare l'horaire compilé aux GTFS bruts (tests/transit_fixture.json, produit par tests/make_transit_fixture.py). */
const DATA = 'public/data/transit/'
interface Sample {
  agency: string
  mode: TransitMode
  short: string
  date: string
  origin: number
  arr: number[]
  dep: number[]
  x: number[]
  y: number[]
}
const fx = JSON.parse(readFileSync('tests/transit_fixture.json', 'utf8')) as {
  counts: { time: string; ms: number; n: Record<string, number> }[]
  samples: Sample[]
}
const ALL = { metro: true, bus: true, rem: true, train: true }
const at = (s: string) => montrealTime(s)

async function open(packs: string[]) {
  const index = JSON.parse(readFileSync(`${DATA}index.json`, 'utf8')) as TimetableIndex
  const t = new Timetable(index, async (f) => {
    const b = gunzipSync(readFileSync(DATA + f))
    return decode(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer) as never
  })
  for (const p of packs) await t.load(p)
  return t
}
const pct = (a: number[], q: number) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * q))]

describe('jour de service', () => {
  it('commence à midi moins 12 h, y compris aux changements d\'heure', () => {
    const day = (s: string) => Date.parse(`${s}T00:00:00Z`) / 86_400_000
    expect(serviceOrigin(day('2027-01-13'))).toBe(at('2027-01-13T00:00'))
    // 14 mars 2027 : on avance d'une heure, l'origine tombe à 23 h la veille
    expect(serviceOrigin(day('2027-03-14'))).toBe(at('2027-03-13T23:00'))
    expect(serviceOrigin(day('2027-03-14')) + 8 * 3_600_000).toBe(at('2027-03-14T08:00'))
    // 7 novembre 2027 : on recule, l'origine tombe à 1 h (heure avancée)
    expect(serviceOrigin(day('2027-11-07')) + 12 * 3_600_000).toBe(Date.parse('2027-11-07T17:00:00Z'))
  })
})

describe.skipIf(!existsSync(`${DATA}couronne.bin`))('horaire compilé et GTFS bruts', () => {
  let t: Timetable
  beforeAll(async () => {
    t = await open(['rail', 'stm', 'couronne'])
  })

  it('compte autant de véhicules que les GTFS, en semaine, la nuit, un jour d\'exception et au changement d\'heure', () => {
    for (const c of fx.counts) {
      const want: Record<TransitMode, number> = { metro: 0, bus: 0, rem: 0, train: 0 }
      for (const [k, n] of Object.entries(c.n)) want[k.split('-').at(-1) as TransitMode] += n
      expect(t.counts(c.ms), c.time).toEqual(want)
    }
  })

  it('estime les totaux des bus sans les charger', async () => {
    const light = await open(['rail'])
    for (const s of ['2027-01-13T08:00', '2027-01-16T23:50', '2027-01-17T00:40']) {
      expect(Math.abs(light.counts(at(s)).bus - t.counts(at(s)).bus)).toBeLessThanOrEqual(1)
    }
  })

  it('place chaque véhicule à l\'arrêt à la seconde prévue', () => {
    const o = { x: 0, y: 0, z: 0, heading: 0, pitch: 0, level: 0 }
    const err: Record<TransitMode, number[]> = { metro: [], bus: [], rem: [], train: [] }
    let trips = 0
    /** distance (m) entre l'arrêt et le véhicule `trip` ; milieu de rame pour le ferroviaire */
    const gap = (trip: number, s: Sample, i: number, ms: number) => {
      const f = t.at(ms, ALL, true)
      const k = f.trip.subarray(0, f.count).indexOf(trip)
      if (k < 0) return Infinity
      t.locate(f.path[k], f.s[k] - (s.mode === 'bus' ? 0 : t.length[s.mode] / 2), o)
      return Math.hypot(o.x - s.x[i], o.y - s.y[i])
    }
    for (const s of fx.samples) {
      const inside = (i: number) => s.x[i] > -39_800 && s.x[i] < 15_800 && s.y[i] > -19_800 && s.y[i] < 31_800
      const n = s.dep.length
      // un arrêt « groupé » partage sa minute publiée avec un voisin : il est réparti dans cette minute
      const shared = (i: number) => (i > 0 && s.arr[i] <= s.dep[i - 1]) || (i < n - 1 && s.arr[i + 1] <= s.dep[i])
      const first = s.dep.findIndex((_, i) => inside(i) && !shared(i))
      if (first < 0) continue
      // identité du trajet : même ligne, mêmes heures à tous les arrêts non groupés
      const f = t.at(s.origin + s.dep[first] * 1000, ALL, true)
      const want = s.dep.map((d, i) => s.origin + (i === n - 1 ? s.arr[i] : d) * 1000)
      let id = -1
      for (let k = 0; k < f.count && id < 0; k++) {
        const l = t.lines[f.line[k]]
        if (l.mode !== s.mode || l.agency !== s.agency || l.short !== s.short) continue
        const d = t.details(f.trip[k], s.origin + s.arr[0] * 1000)!
        if (d.next.length !== n || d.next.some((x, i) => (shared(i) ? Math.abs(x.time - want[i]) > 60_000 : x.time !== want[i]))) continue
        if (gap(f.trip[k], s, first, s.origin + s.dep[first] * 1000) < 80) id = f.trip[k]
        t.at(s.origin + s.dep[first] * 1000, ALL, true)
      }
      expect(id, `${s.agency} ${s.short} ${s.date} ${s.dep[0]}`).toBeGreaterThanOrEqual(0)
      trips++
      for (let i = 0; i < n; i++) {
        if (!inside(i)) continue
        const ms = want[i]
        let d = gap(id, s, i, ms)
        if (shared(i)) for (let k = -60; k <= 60; k += 3) d = Math.min(d, gap(id, s, i, ms + k * 1000))
        err[s.mode].push(d)
      }
    }
    expect(trips).toBeGreaterThanOrEqual(200)
    for (const m of MODES) {
      console.log(m, err[m].length, 'arrêts, écart (m) : médiane', pct(err[m], 0.5).toFixed(1), 'p99', pct(err[m], 0.99).toFixed(1), 'max', Math.max(...err[m]).toFixed(1))
    }
    expect(pct(err.bus, 0.5)).toBeLessThan(7)
    expect(pct(err.bus, 0.99)).toBeLessThan(20)
    expect(pct(err.metro, 0.5)).toBeLessThan(8)
    expect(Math.max(...err.metro)).toBeLessThan(70) // Frontenac : le point GTFS est à 60 m du tunnel
    expect(pct(err.rem, 0.99)).toBeLessThan(10)
    expect(pct(err.train, 0.95)).toBeLessThan(15)
  }, 60_000)

  it('avance sans saut ni recul, et reste immobile à quai', () => {
    const last = new Map<number, number>()
    let moving = 0
    for (let k = 0; k <= 120; k++) {
      const f = t.at(at('2027-01-13T08:00') + k * 1000, ALL, true)
      for (let i = 0; i < f.count; i++) {
        const p = last.get(f.trip[i])
        if (p !== undefined) {
          expect(f.s[i] - p).toBeGreaterThanOrEqual(-0.02)
          expect(f.s[i] - p).toBeLessThan(75)
          if (f.speed[i] > 0) moving++
        }
        last.set(f.trip[i], f.s[i])
      }
    }
    expect(moving).toBeGreaterThan(50_000)
  })

  it('projette la semaine comparable hors validité', () => {
    const wed = at('2027-08-11T08:00')
    expect(t.covered(at('2027-01-13T08:00'), 'bus')).toBe(true)
    for (const m of MODES) expect(t.covered(wed, m)).toBe(false)
    const n = t.counts(wed)
    expect(n.metro).toBeGreaterThan(50)
    expect(n.bus).toBeGreaterThan(800)
    expect(n.rem).toBeGreaterThan(25)
    const f = t.at(wed, ALL, true)
    const d = t.details(f.trip[0], wed)!
    expect(d.next[0].time).toBeGreaterThanOrEqual(wed)
    expect(d.next[0].time - wed).toBeLessThan(15 * 60_000)
  })

  it('calcule une image en moins d\'une milliseconde', () => {
    const t0 = at('2027-01-13T08:00')
    for (let i = 0; i < 300; i++) t.at(t0 + i * 16, ALL, true)
    const a = performance.now()
    for (let i = 0; i < 1000; i++) t.at(t0 + i * 16, ALL, true)
    const ms = (performance.now() - a) / 1000
    console.log('at() :', t.at(t0, ALL, true).count, 'véhicules,', ms.toFixed(3), 'ms')
    expect(ms).toBeLessThan(1)
  })

  it('publie des lignes et des stations complètes', () => {
    expect(t.lines.filter((l) => l.mode === 'metro').map((l) => l.short)).toEqual(['1', '2', '4', '5'])
    for (const l of t.lines) expect(l.color + l.textColor).toMatch(/^#[0-9A-F]{6}#[0-9A-F]{6}$/)
    const name = (s: string) => t.stations.find((x) => x.name === s)
    expect(name('Édouard-Montpetit')?.modes).toEqual(['metro', 'rem'])
    expect(name('Berri-UQAM')?.lines).toHaveLength(3)
    expect(t.stations.filter((s) => s.modes.includes('metro'))).toHaveLength(68)
    expect(t.stations.filter((s) => s.modes.includes('rem'))).toHaveLength(23)
  })
})
