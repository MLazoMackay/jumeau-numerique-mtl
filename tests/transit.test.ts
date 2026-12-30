import { existsSync, readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { beforeAll, describe, expect, it } from 'vitest'
import { montrealTime } from '../src/engine/hash'
import { decode } from '../src/engine/tiles/codec'
import { serviceOrigin, Timetable, type TimetableIndex } from '../src/engine/transit/Timetable'
import { MODES } from '../src/engine/transit/types'
import type { TransitMode } from '../src/state/store'

/** Compare l'horaire compilé aux GTFS bruts (tests/transit_fixture.json, produit par tests/make_transit_fixture.py).
 * TRANSIT_DATA : autre dossier de données (avec / final), pour vérifier un essai avant de publier. */
const DATA = process.env.TRANSIT_DATA ?? 'public/data/transit/'
/** Nom sans ses traits d'union : le code et les données sont publiés séparément, une retouche typographique ne doit pas arrêter la publication. */
const plain = (s: string) => s.replace(/[\s\u2013-]+/g, ' ')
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
  /** premier et dernier jour publiés par réseau */
  validity: { feed: string; agency: string; range: [string, string] }[]
  /** par station et instant, les trois prochains départs de chaque direction ('mode|ligne|destination') */
  boards: { station: string; time: string; ms: number; next: Record<string, number[]> }[]
}
/** Source à la minute : toutes les heures du trajet finissent par :00. */
const toMinute = (s: Sample) => s.arr.concat(s.dep).every((x) => x % 60 === 0)
const ALL = { metro: true, bus: true, rem: true, train: true }
const at = (s: string) => montrealTime(s)

/** Paquets compilés avant pipeline/transit/allure.py : leurs secondes ne suivent pas encore la règle de la minute publiée. */
const old = new Set<string>()
async function open(packs: string[]) {
  const index = JSON.parse(readFileSync(`${DATA}index.json`, 'utf8')) as TimetableIndex
  const t = new Timetable(index, async (f) => {
    const b = gunzipSync(readFileSync(DATA + f))
    const d = decode(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer)
    if (!d.arrays.profMin) old.add(f.replace('.bin', ''))
    return d as never
  })
  for (const p of packs) await t.load(p)
  return t
}
const packOf = (mode: TransitMode, agency: string) => (mode !== 'bus' ? 'rail' : agency === 'STM' ? 'stm' : 'couronne')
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
    if (old.size) console.warn('À recompiler (python -m pipeline.transit) :', [...old].join(', '))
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

  it('garde la seconde publiée, ou la minute publiée si la source s\'y arrête, et place alors le véhicule à l\'arrêt', () => {
    const o = { x: 0, y: 0, z: 0, heading: 0, pitch: 0, level: 0 }
    const err: Record<TransitMode, number[]> = { metro: [], bus: [], rem: [], train: [] }
    let trips = 0
    let skipped = 0
    let shift = 0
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
      const minute = toMinute(s)
      if (minute && old.has(packOf(s.mode, s.agency))) {
        skipped++
        continue
      }
      if (!s.x.some((_, i) => inside(i))) continue
      const want = s.dep.map((d, i) => s.origin + (i === n - 1 ? s.arr[i] : d) * 1000)
      // identité du trajet : même ligne, mêmes heures à tous les arrêts, bon endroit au premier arrêt visible
      const first = s.x.findIndex((_, i) => inside(i))
      const f = t.at(want[first], ALL, true)
      let id = -1
      let plan: number[] = []
      for (const trip of f.trip.slice(0, f.count)) {
        const d = t.details(trip, s.origin + s.arr[0] * 1000)!
        if (d.line.mode !== s.mode || d.line.agency !== s.agency || d.line.short !== s.short || d.next.length !== n) continue
        const e = d.next.map((x, i) => x.time - want[i])
        if (e.some((x) => (minute ? x < 0 || x >= 60_000 : x !== 0)) || e[0] !== 0) continue
        plan = d.next.map((x) => x.time)
        if (gap(trip, s, first, plan[first]) < 80) {
          id = trip
          break
        }
      }
      expect(id, `${s.agency} ${s.short} ${s.date} ${s.dep[0]}`).toBeGreaterThanOrEqual(0)
      trips++
      for (let i = 0; i < n; i++) {
        shift = Math.max(shift, plan[i] - want[i])
        if (inside(i)) err[s.mode].push(gap(id, s, i, plan[i]))
      }
    }
    console.log(trips, 'trajets,', skipped, 'écartés, écart maximal à l\'heure publiée :', shift / 1000, 's')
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

  it('roule à des vitesses plausibles, sans saut ni recul', () => {
    // pointe tolérée, m/s : les bus de nuit et des couronnes ont quelques tronçons publiés à plus de 100 km/h
    const most: Record<TransitMode, number> = { metro: 20, rem: 28, train: 40, bus: 40 }
    const last = new Map<number, number>()
    const speeds: Record<TransitMode, number[]> = { metro: [], bus: [], rem: [], train: [] }
    let moving = 0
    for (let k = 0; k <= 120; k++) {
      const f = t.at(at('2027-01-13T08:00') + k * 1000, ALL, true)
      for (let i = 0; i < f.count; i++) {
        const p = last.get(f.trip[i])
        const mode = MODES[f.mode[i]]
        const v = old.has(packOf(mode, t.lines[f.line[i]].agency)) ? 110 : most[mode]
        expect(f.speed[i]).toBeLessThanOrEqual(v)
        speeds[mode].push(f.speed[i])
        if (p !== undefined) {
          expect(f.s[i] - p).toBeGreaterThanOrEqual(-0.02)
          expect(f.s[i] - p).toBeLessThan(v + 0.1)
          if (f.speed[i] > 0) moving++
        }
        last.set(f.trip[i], f.s[i])
      }
    }
    expect(moving).toBeGreaterThan(50_000)
    for (const m of MODES) console.log(m, 'vitesse (m/s) : médiane', pct(speeds[m], 0.5).toFixed(1), 'p99', pct(speeds[m], 0.99).toFixed(1), 'max', pct(speeds[m], 1).toFixed(1))
  })

  it('donne une vitesse qui est bien la dérivée de la position, y compris aux arrêts passés sans s\'immobiliser', () => {
    const last = new Map<number, [number, number]>()
    const e: number[] = []
    for (let k = 0; k <= 600; k++) {
      const f = t.at(at('2027-01-13T17:10') + k * 100, ALL, true)
      for (let i = 0; i < f.count; i++) {
        const p = last.get(f.trip[i])
        if (p) e.push(Math.abs((f.s[i] - p[0]) / 0.1 - (f.speed[i] + p[1]) / 2))
        last.set(f.trip[i], [f.s[i], f.speed[i]])
      }
    }
    // Float32 : l'abscisse d'un long parcours est arrondie au millimètre près, soit 0,02 m/s ici
    expect(pct(e, 0.999)).toBeLessThan(0.15)
    expect(Math.max(...e.slice(0, 100_000))).toBeLessThan(3)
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

  it('connaît la période publiée par chaque agence', () => {
    const feeds = (JSON.parse(readFileSync(`${DATA}index.json`, 'utf8')) as TimetableIndex).packs.flatMap((p) => p.feeds)
    const by = new Map<string, [string, string]>()
    for (const f of feeds) {
      const [from, to] = fx.validity.find((v) => v.feed === f.feed)!.range
      expect([f.from, f.to], f.feed).toEqual([from, to])
      const name = f.feed === 'exo_trains' ? 'exo (trains)' : f.agency === 'exo' ? 'exo (bus)' : f.agency
      const v = by.get(name)
      by.set(name, v ? [from > v[0] ? from : v[0], to < v[1] ? to : v[1]] : [from, to])
    }
    expect(new Map(t.validity.map((v) => [v.agency, [v.from, v.to]]))).toEqual(by)
    expect(t.validity.find((v) => v.agency === 'STM')?.modes).toEqual(['metro', 'bus'])
    for (const day of ['2026-10-30', '2026-12-30', '2027-01-04', '2027-03-20', '2027-03-25', '2027-06-13', '2027-08-11']) {
      const noon = at(`${day}T12:00`)
      const on = new Map(t.coverage(noon).map((v) => [v.agency, v.covered]))
      for (const [name, [from, to]] of by) expect(on.get(name), `${name} ${day}`).toBe(day >= from && day <= to)
      expect(t.covered(noon, 'bus')).toBe(['STM', 'STL', 'RTL', 'exo (bus)'].every((a) => on.get(a)))
      expect(t.covered(noon, 'bus', false)).toBe(on.get('STM'))
      expect(t.covered(noon, 'train')).toBe(on.get('exo (trains)'))
    }
  })

  it('annonce les prochains départs d\'une station, trajets à venir compris', () => {
    // même nom d'affichage que pipeline/transit/gtfs.py (station_name)
    const bare = (s: string) => plain(s.replace(/^Station /, '').replace(/\s*(-\s*)?\b(quai|zone)\b.*$/i, ''))
    let waiting = 0
    for (const b of fx.boards) {
      const st = t.stations.find((s) => s.name === b.station)!
      const got: Record<string, number[]> = {}
      let before = 0
      for (const d of t.nextDepartures(st.id, b.ms, 3)) {
        const l = t.lines[d.line]
        expect(d.time).toBeGreaterThanOrEqual(before)
        before = d.time
        if (!d.running) waiting++
        // les trajets annoncés en route sont bien ceux de la trame, sauf hors de l'emprise
        const f = t.at(b.ms, ALL, true)
        if (!d.running) expect(f.trip.subarray(0, f.count).indexOf(d.trip)).toBe(-1)
        // métro et trains : départs publiés à la minute ; REM : à la seconde
        const step = l.mode === 'rem' ? 1000 : 60_000
        ;(got[`${l.mode}|${l.short}|${plain(d.headsign)}`] ??= []).push(Math.floor(d.time / step) * step)
      }
      const want: Record<string, number[]> = {}
      for (const [k, v] of Object.entries(b.next)) {
        const [mode, short, head] = k.split('|')
        want[`${mode}|${short}|${bare(head)}`] = v
      }
      expect(got, `${b.station} ${b.time}`).toEqual(want)
    }
    expect(waiting).toBeGreaterThan(20)
    const a = performance.now()
    for (let i = 0; i < 200; i++) t.nextDepartures('berriuqam', at('2027-01-13T08:00') + i * 1000, 2)
    const ms = (performance.now() - a) / 200
    console.log('nextDepartures() :', ms.toFixed(3), 'ms')
    expect(ms).toBeLessThan(2)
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
