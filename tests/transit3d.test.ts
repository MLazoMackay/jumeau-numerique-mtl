import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { foot, stationSpots, trimWay } from '../src/engine/layers/transit/align'
import { type Car, chance, CONSISTS, consistFor } from '../src/engine/layers/transit/fleet'
import { Fleet } from '../src/engine/layers/transit'
import { ARTIC, AZUR, BUILD, BUS, type CarKind, EXO, MR73, REM } from '../src/engine/layers/transit/geometry'
import { hhmm, lineName, stationInfo, tripOf, vehicleId } from '../src/engine/layers/transit/info'
import { Coverage } from '../src/engine/layers/transit/lines'
import { Cursor, makeWay } from '../src/engine/layers/transit/path'
import { decode } from '../src/engine/tiles/codec'
import { Timetable, type TimetableIndex } from '../src/engine/transit/Timetable'
import type { Line, Path } from '../src/engine/transit/types'

/** Tracé droit vers l'est, un point tous les 10 m : pont à +8 m, puis tunnel à -20 m sous un sol à 30 m. */
function path(n: number, tunnelFrom: number, tunnelTo: number): Path {
  const points = new Float32Array(n * 3)
  const s = new Float32Array(n)
  const level = new Uint8Array(n)
  for (let i = 0; i < n; i++) {
    const under = i >= tunnelFrom && i < tunnelTo
    points.set([i * 10, 0, under ? 10 : 30], 3 * i)
    s[i] = i * 10
    level[i] = under ? 2 : 0
  }
  return { points, s, level, line: 0, mode: 'metro' } as unknown as Path
}
const line = (o: Partial<Line>) => ({ short: '24', long: 'Sherbrooke', mode: 'bus', agency: 'STM', suburban: false, color: '#009EE0', ...o }) as Line

describe('tracés', () => {
  const p = path(200, 50, 150)
  const w = makeWay(p, () => 30, true)
  it('ramène le tunnel à la surface, sans saut au portail', () => {
    expect(w.y[100]).toBeCloseTo(30.5)
    expect(w.under[100]).toBe(1)
    expect(w.under[10]).toBe(0)
    // après le portail (où les données descendent), l'altitude affichée ne varie jamais plus vite que la pente permise
    for (let i = 51; i < 149; i++) expect(Math.abs(w.y[i] - w.y[i - 1])).toBeLessThanOrEqual(3.51)
  })
  it('laisse les bus dans leur tunnel', () => {
    const b = makeWay(p, () => 30, false)
    expect(b.y[100]).toBe(10)
    expect(b.under[100]).toBe(0)
  })
  it('donne une position continue dans les deux sens, et prolonge les bouts', () => {
    const c = new Cursor().open(w, 333)
    expect(c.x).toBeCloseTo(333)
    let last = c.x
    for (let s = 333; s > 20; s -= 1.7) {
      c.to(s)
      expect(Math.abs(c.x - last)).toBeLessThan(1.8)
      last = c.x
    }
    expect(c.to(-40).x).toBeCloseTo(-40)
    expect(c.to(2050).x).toBeCloseTo(2050)
  })
  it('ne dessine une rue commune à deux lignes qu’une fois, mais garde les deux sens', () => {
    const g = new Coverage()
    const straight = (back: boolean, dy: number) => {
      const q = path(100, 0, 0)
      if (back) for (let i = 0; i < 100; i++) q.points[3 * i] = 990 - i * 10
      for (let i = 0; i < 100; i++) q.points[3 * i + 1] = dy
      return makeWay(q, () => 0, false)
    }
    const sum = (a: Uint8Array) => a.reduce((n, v) => n + v, 0)
    expect(sum(g.fresh(straight(false, 0)))).toBe(99)
    expect(sum(g.fresh(straight(false, 3)))).toBe(0)
    expect(sum(g.fresh(straight(true, 4)))).toBe(99)
    expect(sum(g.fresh(straight(false, 80)))).toBe(99)
  })
})

describe('véhicules', () => {
  it('n\'annonce une ombre à refaire que si une voiture bouge, change de taille, apparaît ou disparaît', () => {
    const f = new Fleet('bus', 4, false)
    const image = (...cars: [x: number, k: number][]) => {
      f.begin()
      for (const [x, k] of cars) f.push(x, 30, -7.3, 1, 0, 0, k, k, k, { variant: 0, light: 0 } as Car, 1, 0, 0)
      f.commit(true, false)
      return f.moved
    }
    expect(image([10.1, 1], [50, 1])).toBe(true)
    expect(image([10.1, 1], [50, 1])).toBe(false)
    expect(image([10.1, 1], [50.01, 1])).toBe(true)
    expect(image([10.1, 1.1], [50.01, 1])).toBe(true)
    expect(image([10.1, 1.1])).toBe(true)
    expect(image([10.1, 1.1])).toBe(false)
    expect([image(), image()]).toEqual([true, false])
  })
  it('a les longueurs réelles', () => {
    const [azur, mr9, mr6, rem2, rem4, exo] = CONSISTS.map((c) => c.length)
    expect(azur).toBeGreaterThan(150)
    expect(azur).toBeLessThan(155)
    expect(mr9).toBeCloseTo(152, -1)
    expect(mr6).toBeCloseTo(mr9 * (2 / 3), 0)
    expect(rem2).toBeCloseTo(38, -0.5)
    expect(rem4).toBeCloseTo(rem2 * 2)
    expect(exo).toBeGreaterThan(160)
    expect(CONSISTS.every((c) => Math.abs(c.cars.reduce((n, x) => n + x.length, 0) - c.length) < 1e-6)).toBe(true)
  })
  it('garde la même composition pour un même départ', () => {
    for (let t = 0; t < 200; t++) expect(consistFor(line({}), t, 0, false)).toBe(consistFor(line({}), t, 0, false))
    const share = Array.from({ length: 4000 }, (_, t) => chance(196_600_000 + t, 1)).filter((v) => v < 0.35).length / 4000
    expect(share).toBeGreaterThan(0.31)
    expect(share).toBeLessThan(0.39)
  })
  it('construit des caisses fermées, aux bonnes dimensions, faces vers l’extérieur', () => {
    const width: Partial<Record<CarKind, number>> = { bus: BUS.width, articFront: BUS.width, articRear: BUS.width, azurMid: AZUR.width, azurEnd: AZUR.width, mr73Mid: MR73.width, rem: REM.width, coach: EXO.width, cab: EXO.width, loco: EXO.width }
    const length: Partial<Record<CarKind, number>> = { bus: BUS.length, articFront: ARTIC.front, azurMid: AZUR.mid, rem: REM.car, coach: EXO.coach, loco: EXO.loco }
    const a = new THREE.Vector3()
    const b = new THREE.Vector3()
    const c = new THREE.Vector3()
    for (const kind of Object.keys(BUILD) as CarKind[]) {
      const g = BUILD[kind]()
      g.computeBoundingBox()
      const size = g.boundingBox!.getSize(new THREE.Vector3())
      if (width[kind]) expect(Math.abs(size.x - width[kind]!), `${kind} largeur ${size.x}`).toBeLessThan(0.45)
      if (length[kind]) expect(Math.abs(size.z - length[kind]!), `${kind} longueur ${size.z}`).toBeLessThan(0.9)
      expect(g.boundingBox!.min.y, kind).toBeGreaterThan(-0.05)
      const p = g.getAttribute('position')
      const idx = g.index
      const n = idx ? idx.count : p.count
      let volume = 0
      for (let i = 0; i < n; i += 3) {
        const at = (k: number) => (idx ? idx.getX(i + k) : i + k)
        a.fromBufferAttribute(p, at(0))
        b.fromBufferAttribute(p, at(1))
        c.fromBufferAttribute(p, at(2))
        volume += a.dot(b.cross(c)) / 6
      }
      expect(volume, kind).toBeGreaterThan(size.x * size.y * size.z * 0.5)
      expect(n / 3, `${kind} triangles`).toBeLessThan(900)
    }
  })
})

/** Horaire publié, métro, REM et trains seulement. */
async function rail() {
  const index = JSON.parse(readFileSync('public/data/transit/index.json', 'utf8')) as TimetableIndex
  const tt = new Timetable(index, async (f) => {
    const b = gunzipSync(readFileSync(`public/data/transit/${f}`))
    return decode(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer) as never
  })
  await tt.load('rail')
  return tt
}

describe('fiches', () => {
  it('nomme les lignes et les véhicules', () => {
    expect(lineName(line({}))).toBe('24 Sherbrooke')
    expect(lineName(line({ mode: 'metro', short: '1', long: 'Ligne 1 - Verte' }))).toBe('1 Verte')
    expect(tripOf(vehicleId(196619967))).toBe(196619967)
    expect(tripOf('s:abc')).toBeNull()
    expect(hhmm(Date.UTC(2027, 0, 11, 13, 5))).toBe('08\u00a0h\u00a005')
  })
  it('annonce les deux prochains départs de chaque direction d\'une station, comme les GTFS bruts', async () => {
    const tt = await rail()
    const { boards } = JSON.parse(readFileSync('tests/transit_fixture.json', 'utf8')) as { boards: { station: string; time: string; ms: number; next: Record<string, number[]> }[] }
    const none = { metro: false, bus: false, rem: false, train: false }
    /** sans les traits d'union : le code et les données sont publiés séparément, une retouche typographique ne doit pas arrêter la publication */
    const plain = (s: string) => s.replace(/[\s\u2013-]+/g, ' ')
    for (const b of boards) {
      const st = tt.stations.find((x) => x.name === b.station)!
      // 'mode|ligne|destination' -> destination telle qu'affichée ; les branches qui vont au même endroit sont réunies
      const want = new Map<string, number[]>()
      for (const [k, t] of Object.entries(b.next)) {
        const to = plain(k.split('|')[2].replace(/^A\d - |^Station /g, '').replace(/ -Zone B$/, ''))
        want.set(`Vers ${to}`, [...(want.get(`Vers ${to}`) ?? []), ...t])
      }
      const card = stationInfo(tt, st, tt.at(b.ms, none, false), b.ms)
      expect(card.lines[0].label, b.station).toMatch(/^Lignes?$/)
      expect(new Map(card.lines.slice(1).map((l) => [plain(l.label), l.value])), `${b.station} ${b.time}`).toEqual(
        new Map([...want].map(([k, t]) => [k, t.sort((x, y) => x - y).slice(0, 2).map(hhmm).join(', ')])),
      )
    }
    // 5 h du matin : aucune rame ne roule encore vers Angrignon, la fiche annonce quand même les premiers départs
    const early = Date.UTC(2027, 0, 13, 10, 0)
    const card = stationInfo(tt, tt.stations.find((x) => x.name === 'Berri-UQAM')!, null, early)
    expect(card.lines.find((l) => l.label === 'Vers Angrignon')?.value).toMatch(/^05\u00a0h\u00a0\d\d, 0[56]\u00a0h\u00a0\d\d$/)
  })
})

describe('stations et terminus', () => {
  it('place chaque station au centre des voies et arrête les tracés aux terminus', async () => {
    const tt = await rail()
    const ways = new Map<number, ReturnType<typeof makeWay>>()
    const way = (i: number) => ways.get(i) ?? (ways.set(i, makeWay(tt.path(i), () => 0, true)), ways.get(i)!)
    const spots = stationSpots(tt, way)
    const name = (k: number) => tt.stations[k].name
    expect(new Set(spots.map((x) => x.station)).size).toBe(tt.stations.length)
    // Chaque repère est au milieu des voies de ses lignes, même là où deux lignes se croisent
    for (const x of spots.filter((q) => q.modes[0] === 'metro')) for (const l of x.lines.filter((q) => tt.lines[q].mode === 'metro')) {
      const near = tt.tracks('metro').filter((i) => tt.path(i).line === l).map((i) => foot(way(i), x.x, x.y)).filter((f) => f.d < 30)
      const off = near.map((f) => (f.x - x.x) * near[0].nx + (f.y - x.y) * near[0].ny)
      expect(Math.abs(Math.min(...off) + Math.max(...off)) / 2, name(x.station)).toBeLessThan(0.5)
    }
    const at = (n: string) => spots.filter((x) => name(x.station) === n)
    expect(at('Jean-Talon')).toHaveLength(1)
    // À Berri, les quais jaunes sont à 120 m du croisement : un repère à part, au bout de la ligne jaune
    expect(at('Berri-UQAM').map((x) => x.lines.map((l) => tt.lines[l].short).join())).toEqual(['1,2', '4'])
    const ends = new Set<string>()
    for (const mode of ['metro', 'rem', 'train'] as const) for (const i of tt.tracks(mode)) {
      const w = trimWay(tt, i, way, spots)
      const full = way(i)
      for (const [k, q] of [[0, 0], [w.n - 1, full.n - 1]]) {
        const moved = Math.hypot(w.P[3 * k] - full.P[3 * q], w.P[3 * k + 1] - full.P[3 * q + 1]) > 0.5
        const x = spots.find((y) => Math.hypot(y.x - w.P[3 * k], y.y - w.P[3 * k + 1]) < 0.5)
        if (moved) expect(x, `bout coupé du tracé ${i}`).toBeDefined()
        if (x) ends.add(name(x.station))
      }
      for (let k = 1; k < w.n; k++) expect(w.S[k]).toBeGreaterThan(w.S[k - 1])
    }
    for (const n of ['Longueuil\u2013Université-de-Sherbrooke', 'Berri-UQAM', 'Angrignon', 'Honoré-Beaugrand', 'Côte-Vertu', 'Montmorency', 'Snowdon', 'Saint-Michel', 'Brossard', 'Deux-Montagnes', "Anse-à-l'Orme", "Lucien-L'Allier", 'Gare Centrale', 'Gare Candiac', 'Gare Mascouche', 'Gare Saint-Jérôme']) expect([...ends]).toContain(n)
  })
})
