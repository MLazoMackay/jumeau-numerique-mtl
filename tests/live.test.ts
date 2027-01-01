import { existsSync, readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { bytes, float, int, message, trip, tripUpdate, vehicle } from '../scripts/gtfs-rt.mjs'
import { etat, simulation } from '../scripts/relais-essai.mjs'
import { liveInfo } from '../src/engine/layers/transit/info'
import { localToLonLat } from '../src/engine/geo'
import { montrealTime } from '../src/engine/hash'
import { decode } from '../src/engine/tiles/codec'
import { type LiveTimetable, LiveBuses } from '../src/engine/transit/live/LiveBuses'
import { lateness, type Match, match, pace, planned, project, type Schedule } from '../src/engine/transit/live/match'
import { HORIZON, LOST, Motion } from '../src/engine/transit/live/motion'
import { Poll } from '../src/engine/transit/live/poll'
import { dayOf, NO_DELAY, readTripUpdates, readVehicles, seconds, type Vehicle } from '../src/engine/transit/live/proto'
import type { Answer, Endpoint, Read } from '../src/engine/transit/live/read'
import { readStatus } from '../src/engine/transit/live/status'
import { Trace } from '../src/engine/transit/live/trace'
import { ago, crowding, punctuality } from '../src/engine/transit/live/words'
import { serviceOrigin, Timetable, type TimetableIndex } from '../src/engine/transit/Timetable'
import type { Path, Run } from '../src/engine/transit/types'

const NB = '\u00A0'
const pct = (a: number[], q: number) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * q))]
const hex = (s: string) => Uint8Array.from(s.replace(/\s/g, '').match(/../g)!, (h) => parseInt(h, 16))

describe('lecture du GTFS temps réel', () => {
  it('lit des messages écrits par la bibliothèque officielle (gtfs-realtime-bindings)', () => {
    const f = readVehicles(hex(`0a0d0a03322e3010001880cad7ac06126a0a02653122640a210a025431120830383a30353a30301a08323032373031313320002a033234313001121d0d0000364215000093c2
      1d0000b4422100000000000029402d000088401805200128fcc9d7ac0630013a053532353532420b0a053331303432120234324803`))
    expect(f).toEqual({
      time: 1_704_322_304, cut: false,
      list: [{
        id: '31042', trip: { id: 'T1', line: '241', start: 29_100, day: 20_831, dir: 1, relation: 0 },
        lat: 45.5, lon: -73.5, bearing: 90, speed: 4.25, time: 1_704_322_300, stop: 5, status: 1, occupancy: 3,
      }],
    })
    const u = readTripUpdates(hex(`0a0b0a03322e301880cad7ac0612790a0275311a730a090a0254312a03323431121208011a0a083c109ccbd7ac0618052202353112190802121108a6ffffffffffffffff01
      1086cad7ac0622023532121d08031208087810d8cbd7ac061a0b08960110f6cbd7ac061805220235331a070a05333130343220fcc9d7ac0628e2ffffffffffffffff01120e0a0275321a080a060a0254322003`))
    expect(u.cut).toBe(false)
    expect(u.trips.map((t) => [t.id, t.line, t.relation])).toEqual([['T1', '241', 0], ['T2', '', 3]])
    // L'arrivée prime sur le départ ; un retard négatif tient sur dix octets
    expect([[...u.from], [...u.stop], [...u.delay], [...u.at]]).toEqual([[0, 3, 3], [1, 2, 3], [60, -90, 120], [1_704_322_460, 1_704_322_310, 1_704_322_520]])
  })
  const bus = { id: '31042', trip: { id: '300', line: '24', start: '25:10:00', date: '20270113', relation: 0 }, lat: 45.5, lon: -73.57, bearing: 120, speed: 8.5, time: 1_800_000_000, stop: 7, status: 2, occupancy: 1 }

  it('saute les champs inconnus de tous les types, y compris dans les messages imbriqués', () => {
    const odd = [...int(99, 2 ** 40), ...float(98, 1), ...bytes(97, 'inconnu'), ...[...bytes(1, '').slice(0, 0), 96 * 8 + 1 & 127 | 128, (96 * 8 + 1) >> 7, 1, 2, 3, 4, 5, 6, 7, 8]]
    const v = bytes(4, [...odd, ...bytes(1, [...odd, ...trip(bus.trip)]), ...bytes(2, [...odd, ...float(1, 45.5), ...float(2, -73.57)]), ...odd, ...bytes(8, [...bytes(1, '7'), ...odd])])
    const f = readVehicles(message(5, [bytes(2, [...odd, ...bytes(1, 'e'), ...v, ...bytes(50, 'x')]), bytes(77, 'y'), vehicle(bus)]))
    expect(f.cut).toBe(false)
    expect(f.list.map((x) => [x.id, x.trip.line, x.trip.start])).toEqual([['7', '24', 90_600], ['31042', '24', 90_600]])
  })

  it('survit à une coupure à n\'importe quel octet et garde les bus lus en entier', () => {
    const all = message(5, [vehicle(bus), vehicle({ ...bus, id: '2' }), vehicle({ ...bus, id: '3' })])
    let most = 0
    for (let n = 0; n < all.length; n++) {
      const f = readVehicles(all.subarray(0, n))
      expect(f.list.length).toBeGreaterThanOrEqual(most)
      most = f.list.length
      for (const v of f.list) expect(v).toMatchObject({ trip: { line: '24' }, occupancy: 1 })
    }
    expect(most).toBe(2)
    const u = message(5, [tripUpdate({ trip: bus.trip, stops: [{ stop: 1, time: 9 }, { stop: 2, time: 10 }] }), tripUpdate({ trip: bus.trip, stops: [{ stop: 1, time: 9 }] })])
    for (let n = 0; n < u.length; n++) {
      const f = readTripUpdates(u.subarray(0, n))
      expect(f.from).toHaveLength(f.trips.length + 1)
      expect(f.from[f.trips.length]).toBe(f.stop.length)
    }
    for (const junk of [[255, 255, 255], [3, 4, 5, 6], Array(40).fill(200)]) expect(readVehicles(Uint8Array.from(junk)).list).toEqual([])
  })

  it('écarte une entité abîmée, supprimée ou sans position, sans perdre les suivantes', () => {
    const bad = bytes(2, [...bytes(1, 'x'), 34, 120, 1, 2])
    const f = readVehicles(message(5, [bad, bytes(2, [...bytes(1, 'z'), ...int(2, 1), ...bytes(4, bytes(2, float(1, 45)))]), vehicle({ ...bus, lat: undefined }), vehicle(bus)]))
    expect(f.list.map((v) => v.id)).toEqual(['31042'])
  })

  it('lit les retards négatifs, les heures prévues et les annulations', () => {
    const u = readTripUpdates(message(1_800_000_100, [
      tripUpdate({ trip: bus.trip, stops: [{ stop: 4, time: 1_800_000_200 }, { stop: 5, delay: -75 }, {}] }),
      tripUpdate({ trip: { ...bus.trip, id: '301', relation: 3 } }),
    ]))
    expect(u.trips.map((t) => [t.id, t.relation])).toEqual([['300', 0], ['301', 3]])
    expect([...u.from]).toEqual([0, 3, 3])
    expect([...u.stop]).toEqual([4, 5, 65535])
    expect([...u.at]).toEqual([1_800_000_200, 0, 0])
    expect([...u.delay]).toEqual([NO_DELAY, -75, NO_DELAY])
  })

  it('lit les heures de service au-delà de minuit et refuse le reste', () => {
    expect([seconds('08:05:30'), seconds('8:05'), seconds('27:00:00'), seconds(''), seconds('midi')]).toEqual([29_130, 29_100, 97_200, -1, -1])
    expect([dayOf('19700102'), dayOf('20270113'), dayOf('')]).toEqual([1, 20_831, -1])
  })
})

describe('état du service', () => {
  it('ne garde que ce qui n\'est pas normal, en français', () => {
    expect(readStatus(etat(1e12, false), 1e9)).toEqual({ metro: [], bus: {} })
    const s = readStatus(etat(1e12, true), 1e9)
    expect(s.metro).toHaveLength(1)
    expect(s.metro[0].lines).toEqual(['2'])
    expect(s.metro[0].text).toMatch(/^SIMULATION : service ralenti/)
    expect(Object.keys(s.bus)).toEqual(['24'])
  })
  it('accepte les variantes de forme et réunit les lignes d\'un même message', () => {
    const t = (text: string) => ({ translation: [{ language: 'en', text: 'x' }, { language: 'fr-CA', text }] })
    const s = readStatus({ alerts: [
      { informedEntities: [{ routeShortName: 2 }, { routeShortName: '24' }], descriptionTexts: [{ language: 'FR', text: '<p>Arrêt&nbsp;de service</p>' }] },
      { informed_entity: [{ route_id: '1' }], description_text: t(`Arrêt${NB}de service`) },
      { informed_entities: { route_short_name: '5' }, header_texts: 'Station fermée', description_texts: null },
      { informed_entities: [{ route_short_name: '4' }], active_period: [{ start: 2000 }], description_texts: 'à venir' },
      { informed_entities: [{ route_short_name: '4' }], active_periods: { start: 1, end: 10 }, description_texts: 'terminé' },
      null, 3, 'x', {},
    ] }, 1000)
    expect(s.metro).toEqual([{ lines: ['1', '2'], text: `Arrêt${NB}de service` }, { lines: ['5'], text: 'Station fermée' }])
    expect(s.bus).toEqual({ 24: [`Arrêt${NB}de service`] })
    for (const x of [null, undefined, 3, 'x', [], {}, { alerts: 'non' }]) expect(readStatus(x, 0)).toEqual({ metro: [], bus: {} })
  })
})

/** Aller de 2 km vers l'est, demi-tour, retour par la même rue, 4 m plus au nord. Un point tous les 50 m. */
const loop = (() => {
  const points: number[] = []
  for (let x = 0; x <= 2000; x += 50) points.push(x, 0, 30)
  for (let x = 2000; x >= 0; x -= 50) points.push(x, 4, 30)
  const P = Float32Array.from(points)
  const s = new Float32Array(P.length / 3)
  for (let i = 1; i < s.length; i++) s[i] = s[i - 1] + Math.hypot(P[3 * i] - P[3 * i - 3], P[3 * i + 1] - P[3 * i - 2])
  return { points: P, s, mode: 'bus', line: 0, level: new Uint8Array(s.length) } as Path
})()
const T0 = montrealTime('2027-01-13T08:00')
/** Départ à 8 h, un arrêt tous les 400 m, 80 s de route et 20 s d'arrêt. */
const makeRun = (o: Partial<Run> = {}): Run => ({
  trip: 1, line: 0, path: 0, headsign: 'Est', s: Float32Array.from([0, 400, 800, 1200, 1600, 2000]), start: T0,
  arr: Int32Array.from([0, 80, 180, 280, 380, 480]), dep: Int32Array.from([0, 100, 200, 300, 400, 500]), stop: (i) => `Arrêt ${i}`, ...o,
})
const seen = (o: Partial<Vehicle> = {}): Vehicle => ({
  id: '1', trip: { id: 't', line: '24', start: 28_800, day: 20_831, dir: -1, relation: 0 }, lat: 0, lon: 0, bearing: 90, speed: 5, time: T0 / 1000 + 150, stop: -1, status: 2, occupancy: -1, ...o,
})

describe('association à un tracé', () => {
  it('choisit le bon passage d\'une rue parcourue deux fois : par le cap, puis par l\'avancement attendu', () => {
    expect(project(loop, 500, 2, 90).s).toBeCloseTo(500)
    expect(project(loop, 500, 2, 270).s).toBeCloseTo(3504)
    expect(project(loop, 500, 2, NaN, 3400).s).toBeCloseTo(3504)
    expect(project(loop, 500, 2, NaN, 600).s).toBeCloseTo(500)
    expect(project(loop, 500, 2, NaN, NaN, 3000, 4000).s).toBeCloseTo(3504)
  })
  it('mesure le retard sans compter l\'attente au départ ni l\'arrêt en station', () => {
    const r = makeRun()
    expect(planned(r, T0 + 140_000)).toBeCloseTo(600)
    expect(lateness(r, 600, T0 + 140_000)).toBeCloseTo(0)
    expect(lateness(r, 600, T0 + 320_000)).toBeCloseTo(180)
    expect(lateness(r, 600, T0 + 20_000)).toBeCloseTo(-120)
    expect(lateness(r, 5, T0 - 240_000)).toBe(0)
    expect(lateness(r, 800, T0 + 190_000)).toBe(0)
    expect(pace(r, 0)).toBeCloseTo(800 / 180)
  })

  const other: Path = { ...loop, points: loop.points.map((v, i) => (i % 3 === 1 ? v + 1000 : v)) }
  const schedule = (o: Partial<Schedule> = {}): Schedule => ({
    stmLine: () => 0, departures: () => [1, 2], run: (id) => makeRun({ trip: id, path: id - 1 }), runs: () => [makeRun({ trip: -1, path: 0 })], path: (i) => (i ? other : loop), ...o,
  })
  it('prend le départ annoncé, et la position choisit entre les deux sens', () => {
    expect(match(schedule(), seen(), 600, 8, 90, null, 0)).toMatchObject({ kind: 'trip', run: { trip: 1 }, off: 8 })
    expect(match(schedule(), seen(), 600, 990, 90, null, 0)).toMatchObject({ kind: 'trip', run: { trip: 2 }, off: 10 })
  })
  it('se rabat sur le tracé le plus proche de la ligne, puis sur le sol', () => {
    const none = schedule({ departures: () => [] })
    expect(match(none, seen(), 600, 20, 90, null, 0)).toMatchObject({ kind: 'line', run: { trip: -1 } })
    expect(match(none, seen(), 600, 80, 90, null, 0)).toMatchObject({ kind: 'ground', run: null })
    // Sans cap, rien ne dit le sens
    expect(match(none, seen(), 600, 20, NaN, null, 0).kind).toBe('ground')
    // Détour d'un départ connu : au sol, mais on sait où il va
    expect(match(schedule({ departures: () => [1] }), seen(), 600, 300, 90, null, 0)).toMatchObject({ kind: 'ground', lost: { headsign: 'Est' } })
  })
  it('reconnaît un départ d\'après minuit, qu\'il soit compté la veille ou le jour même', () => {
    const departures = vi.fn((_: number, day: number, start: number) => (day === 20_830 && start === 90_600 ? [1] : []))
    const night = (start: number, day: number) => match(schedule({ departures }), seen({ trip: { ...seen().trip, start, day } }), 600, 8, 90, null, 0).kind
    expect([night(90_600, 20_830), night(4200, 20_831)]).toEqual(['trip', 'trip'])
  })
  it('reprend le rattachement précédent sans revenir en arrière, et le quitte si le trajet change', () => {
    const departures = vi.fn(() => [1])
    const tt = schedule({ departures })
    const a = match(tt, seen(), 600, 0, 90, null, 0)
    const b = match(tt, seen(), 700, 2, NaN, a, 20)
    expect(b.s).toBeCloseTo(700)
    expect(departures).toHaveBeenCalledTimes(1)
    const c: Match = match(tt, seen({ trip: { ...seen().trip, id: 'u' } }), 700, 2, 90, b, 20)
    expect(departures).toHaveBeenCalledTimes(2)
    expect(c.kind).toBe('trip')
  })
})

describe('mouvement', () => {
  const DT = 1 / 60
  /** Fait rouler un bus : `fixes` = [instant de réception, heure de la mesure, abscisse]. Vérifie à chaque image : ni bond, ni recul. */
  function drive(fixes: [number, number, number][], until: number, top = 14) {
    const m = new Motion(4)
    const i = m.add()
    let k = 0
    let last = NaN
    const out: { t: number; s: number; v: number; fade: number }[] = []
    for (let t = fixes[0][0]; t < until && (k < 1 || m.used[i]); t += DT) {
      while (k < fixes.length && fixes[k][0] <= t) m.fix(i, 0, fixes[k][2], fixes[k++][1], 5, top, 10_000, t)
      const before = m.fade[i]
      m.step(t, DT)
      if (before === 1 && m.fade[i] === 1) {
        expect(m.s[i] - last).toBeGreaterThanOrEqual(0)
        expect(m.s[i] - last).toBeLessThanOrEqual(top * DT + 1e-6)
      }
      last = m.s[i]
      out.push({ t, s: m.s[i], v: m.v[i], fade: m.fade[i] })
    }
    return { m, out }
  }
  it('glisse entre des positions irrégulières, bruitées ou en recul', () => {
    const fixes: [number, number, number][] = []
    for (let n = 0, t = 0, s = 0; n < 40; n++) {
      fixes.push([t + 9, t, s + (n % 3 ? 0 : -15)])
      const d = 10 + ((n * 7) % 21)
      t += d
      s += n % 9 === 8 ? 0 : 5 * d
    }
    const { out } = drive(fixes, fixes.at(-1)![0])
    expect(Math.abs(out.at(-1)!.s - fixes.at(-1)![2])).toBeLessThan(150)
  })
  it('en avance sur la réalité, attend au lieu de reculer', () => {
    const { out } = drive([[5, 0, 0], [25, 20, 300], [45, 40, 200]], 100)
    const wait = out.filter((o) => o.t > 50 && o.t < 55)
    expect(Math.max(...wait.map((o) => o.v))).toBeLessThan(3)
  })
  it('s\'arrête près de la dernière position connue, puis s\'efface après deux minutes', () => {
    const { m, out } = drive([[5, 0, 100]], 200)
    const at = (t: number) => out.find((o) => o.t >= t)!
    expect(at(110).v).toBeLessThan(0.3)
    expect(at(110).s).toBeLessThanOrEqual(100 + 5 * HORIZON)
    expect(at(LOST - 1).fade).toBe(1)
    expect(out.at(-1)!.t).toBeGreaterThan(LOST)
    expect(out.at(-1)!.t).toBeLessThan(LOST + 1)
    expect(m.used[0]).toBe(0)
  })
  it('change de tracé ou corrige un écart énorme par un fondu, jamais par un bond visible', () => {
    for (const [path, s] of [[1, 50], [0, 3000]]) {
      const m = new Motion(2)
      const i = m.add()
      m.fix(i, 0, 100, 0, 5, 14, 9000, 0)
      for (let t = 0; t < 2; t += DT) m.step(t, DT)
      m.fix(i, path, s, 2, 5, 14, 9000, 2)
      let dark = false
      for (let t = 2, last = m.s[i]; t < 5; t += DT) {
        m.step(t, DT)
        if (Math.abs(m.s[i] - last) > 1 || m.path[i] !== (dark ? path : 0)) {
          expect(m.fade[i]).toBeLessThan(0.05)
          dark = true
        }
        last = m.s[i]
      }
      expect(dark).toBe(true)
      expect(m.fade[i]).toBe(1)
      expect(m.s[i]).toBeGreaterThanOrEqual(s)
    }
  })
  it('ne dépasse pas le bout du tracé, et agrandit ses colonnes au besoin', () => {
    const m = new Motion(1)
    const [a, b] = [m.add(), m.add()]
    m.fix(a, 0, 480, 0, 5, 14, 500, 0)
    m.fix(b, 0, 0, 0, 5, 14, 500, 0)
    for (let t = 0; t < 60; t += 0.1) m.step(t, 0.1)
    expect(m.s[a]).toBeLessThanOrEqual(500)
    expect([m.size, m.used[b], m.fade[b]]).toEqual([2, 1, 1])
  })
  it('relie les positions d\'un bus au sol sans que l\'abscisse recule, même quand la trace oublie son début', () => {
    const t = new Trace(() => 30)
    let last = t.add(0, 0, 90)
    expect([t.P[0], t.P[3]]).toEqual([-15, 0])
    for (let k = 1; k < 100; k++) {
      const s = t.add(k * 20, k % 2 ? 3 : 0, NaN)
      expect(s).toBeGreaterThan(last)
      last = s
    }
    expect(t.add(1981, 3, NaN)).toBe(last)
    expect(t.n).toBeLessThanOrEqual(t.S.length)
    for (let i = 1; i < t.n; i++) expect(t.S[i]).toBeGreaterThan(t.S[i - 1])
  })
})

/** Laisse passer les promesses en attente. */
const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

describe('consultation du relais', () => {
  let now = 0
  let calls = 0
  let next: () => Promise<Answer>
  const poll = () => new Poll('bus', 15_000, 'http://r', (() => (calls++, next())) as unknown as Read, () => {}, () => now)
  const ok = () => Promise.resolve({ recu: now, sim: false, data: {} } as Answer)
  const run = async (p: Poll<'bus'>, ms: number) => {
    for (const end = now + ms; now < end; now += 100) {
      p.tick()
      await flush()
    }
  }
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    now = 1e12
    calls = 0
    next = ok
  })
  it('revient quand une nouvelle copie est prête, et se tait si personne n\'appelle (onglet caché)', async () => {
    const p = poll()
    await run(p, 160_000)
    expect(calls).toBe(10)
    now += 3_600_000
    await flush()
    expect(calls).toBe(10)
    await run(p, 100)
    expect(calls).toBe(11)
  })
  it('espace ses essais quand le relais ne répond plus, et n\'en envoie jamais deux à la fois', async () => {
    const p = poll()
    next = () => Promise.reject(new Error('503'))
    await run(p, 300_000)
    expect(p.down).toBe(true)
    expect(calls).toBeLessThanOrEqual(8)
    next = ok
    await run(p, 61_000)
    expect(p.down).toBe(false)
    calls = 0
    next = () => new Promise(() => {})
    await run(p, 120_000)
    expect(calls).toBe(1)
  })
  it('ralentit aussi quand le relais ressert la même copie', async () => {
    const p = poll()
    next = () => Promise.resolve({ recu: 5, sim: false, data: {} } as Answer)
    await run(p, 300_000)
    expect(calls).toBeLessThanOrEqual(9)
  })
})

describe('mots', () => {
  it('dit l\'âge, le retard et l\'affluence simplement', () => {
    expect([ago(8.2), ago(-3), ago(89), ago(130)]).toEqual([`il y a 8${NB}s`, `il y a 0${NB}s`, `il y a 89${NB}s`, `il y a 2${NB}min`])
    expect([punctuality(59), punctuality(-59), punctuality(200), punctuality(-130), punctuality(NaN)]).toEqual(['À l\'heure', 'À l\'heure', `3${NB}min de retard`, `2${NB}min d'avance`, ''])
    expect([crowding(1), crowding(3), crowding(7), crowding(-1)]).toEqual(['Beaucoup de places assises', 'Places debout seulement', '', ''])
  })
})

const DATA = 'public/data/transit/'
async function open() {
  const t = new Timetable(JSON.parse(readFileSync(`${DATA}index.json`, 'utf8')) as TimetableIndex, async (f) => {
    const b = gunzipSync(readFileSync(DATA + f))
    return decode(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer) as never
  })
  await t.load('stm')
  return t
}
const BUS = { metro: false, bus: true, rem: false, train: false }

describe.skipIf(!existsSync(`${DATA}stm.bin`))('flotte simulée sur l\'horaire réel', () => {
  /** L'app et son faux relais, à l'heure voulue. `cut` : relais muet ; `frozen` : toujours la même copie ; `empty` : aucun bus. */
  async function scene(start = T0) {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const [tt, source] = [await open(), await open()]
    const sim = simulation(source, serviceOrigin, localToLonLat)
    const s = {
      t: start, tt, source, sim, cut: false, frozen: false, empty: false, skew: 0, asked: { bus: 0, trajets: 0, etat: 0 } as Record<Endpoint, number>,
      live: null as unknown as LiveBuses,
      /** avance de `ms` par images de `dt`, et rend la trame de la dernière */
      async run(ms: number, dt = 100, live = true, shown = true, watch = false, each?: (f: ReturnType<LiveBuses['emit']>) => void) {
        let f = tt.room(0)
        for (const end = s.t + ms; s.t < end; ) {
          s.t += dt
          if (Math.floor(s.t / 1000) !== Math.floor((s.t - dt) / 1000)) sim.avancer(s.t)
          s.live.update(live, shown, watch)
          tt.at(s.t, { ...BUS, bus: shown }, false, 1 - s.live.mix)
          f = s.live.emit()
          each?.(f)
          await flush()
        }
        return f
      },
    }
    let copy = { recu: 0, bytes: new Uint8Array() }
    const read = (async (kind: Endpoint) => {
      s.asked[kind]++
      if (s.cut) throw new Error('503')
      let data
      if (kind === 'bus') {
        if (!s.frozen && s.t - copy.recu >= 15_000) copy = { recu: s.t, bytes: s.empty ? message(s.t / 1000, []) : sim.positions(s.t) }
        data = readVehicles(copy.bytes)
      } else data = kind === 'trajets' ? readTripUpdates(sim.trajets(s.t)) : readStatus(etat(s.t, true), s.t / 1000)
      return { recu: kind === 'bus' ? copy.recu : s.t, sim: true, data } as Answer
    }) as Read
    s.live = new LiveBuses(tt, 'http://r/', read, () => 30, () => s.t + s.skew)
    sim.avancer(start)
    return s
  }
  /** bus planifiés de la STM et bus réels d'une trame */
  const parts = (f: ReturnType<LiveBuses['emit']>) => {
    let real = 0
    let plan = 0
    for (let i = 0; i < f.count; i++) if (f.fade[i] > 0.01) f.bus[i] ? real++ : plan++
    return { real, plan }
  }

  it('suit la réalité sans bond ni recul, et rattache chaque bus à son départ', async () => {
    const s = await scene()
    await s.run(60_000)
    const last = new Map<string, [number, number, number]>()
    const err: number[] = []
    let n = 0
    await s.run(120_000, 50, true, true, false, (f) => {
      for (let i = 0; i < f.count; i++) {
        const b = s.live.in(f.bus[i] - 1)!
        const p = last.get(b.id)
        if (p && p[0] === f.path[i] && p[2] === 1 && f.fade[i] === 1) {
          const d = f.s[i] - p[1]
          if (d < -0.02 || d > 29 * 0.05 + 0.02) throw new Error(`bus ${b.id} : ${d} m en une image`)
          n++
        }
        last.set(b.id, [f.path[i], f.s[i], f.fade[i]])
        const v = s.sim.bus.get(b.match.run?.trip ?? NaN)
        if (v?.id === b.id) err.push(Math.abs(f.s[i] - v.vrai.s))
      }
    })
    console.log('bus', s.live.count, 'rattachement', s.live.share, 'écart à la vraie position (m) : médiane', pct(err, 0.5).toFixed(0), 'p90', pct(err, 0.9).toFixed(0))
    expect(n).toBeGreaterThan(1_000_000)
    expect(pct(err, 0.5)).toBeLessThan(60)
    expect(pct(err, 0.95)).toBeLessThan(200)
    // Un bus normal est sur son propre départ ; un détour est au sol ; sans heure de départ, il est sur sa ligne
    const good: Record<string, number> = {}
    const all: Record<string, number> = {}
    for (const v of s.sim.bus.values()) {
      const m = s.live.find(v.id)?.match
      if (!m) continue
      all[v.cas] = (all[v.cas] ?? 0) + 1
      if (v.cas === 'normal' ? m.run?.trip === v.trip : v.cas === 'sansheure' ? m.kind === 'line' : m.kind === 'ground') good[v.cas] = (good[v.cas] ?? 0) + 1
    }
    expect(good.normal / all.normal).toBeGreaterThan(0.99)
    expect(good.sansheure / all.sansheure).toBeGreaterThan(0.8)
    expect(good.detour / all.detour).toBeGreaterThan(0.8)
  }, 60_000)

  it('remplace l\'horaire d\'un coup, sans vide ni mélange, et le rend si le relais tombe', async () => {
    const s = await scene()
    const turns: boolean[] = []
    s.live.onSwitch = (on) => turns.push(on)
    s.cut = true
    let f = await s.run(3000)
    expect(s.live.phase).toBe('panne')
    const plan = parts(f).plan
    expect(parts(f)).toEqual({ real: 0, plan: expect.any(Number) })
    expect(plan).toBeGreaterThan(700)
    s.cut = false
    const shown = (g: typeof f) => { const p = parts(g); expect(p.real + p.plan).toBeGreaterThan(0.8 * plan) }
    f = await s.run(15_000, 100, true, true, false, shown)
    expect(s.live.phase).toBe('direct')
    expect(parts(f).plan).toBe(0)
    expect(parts(f).real).toBeGreaterThan(0.85 * plan)
    s.cut = true
    f = await s.run(70_000, 100, true, true, false, shown)
    expect(s.live.phase).toBe('direct')
    f = await s.run(50_000, 100, true, true, false, shown)
    expect(s.live.phase).toBe('panne')
    expect(parts(f).real).toBe(0)
    expect(turns).toEqual([true, false])
  }, 30_000)

  it('rend l\'horaire dès que l\'heure est déplacée, cesse de demander, et reprend à « Maintenant »', async () => {
    const s = await scene()
    await s.run(5000)
    expect(s.live.phase).toBe('direct')
    const asked = s.asked.bus
    let f = await s.run(20_000, 100, false)
    expect([s.live.phase, parts(f).real, s.asked.bus]).toEqual(['repos', 0, asked])
    f = await s.run(1000)
    expect(s.live.phase).toBe('direct')
    expect(parts(f).plan).toBe(0)
    // Bus masqués : aucune demande non plus ; l'état du service continue, il concerne aussi le métro
    const before = { ...s.asked }
    await s.run(130_000, 1000, true, false)
    expect(s.asked.bus).toBe(before.bus)
    expect(s.asked.etat).toBe(before.etat + 1)
    // Trop vieux pour reprendre : l'horaire, puis le direct à la réponse suivante
    f = await s.run(100)
    expect(s.live.phase).toBe('attente')
    expect(parts(f).plan).toBeGreaterThan(700)
    await s.run(3000)
    expect(s.live.phase).toBe('direct')
  }, 30_000)

  it('ne prend pas une flotte vide ou figée pour du direct, ni une horloge d\'appareil fausse pour un retard', async () => {
    const s = await scene()
    s.empty = true
    await s.run(3000)
    expect(s.live.phase).toBe('panne')
    s.empty = false
    await s.run(20_000)
    expect(s.live.phase).toBe('direct')
    s.frozen = true
    await s.run(110_000, 200)
    expect(s.live.phase).toBe('panne')
    for (const skew of [-3_600_000, 3_600_000]) {
      const q = await scene()
      q.skew = skew
      await q.run(20_000)
      expect(q.live.phase).toBe('direct')
      expect(Math.abs(q.live.now - q.t / 1000)).toBeLessThan(20)
      // L'âge affiché se compte avec l'horloge de l'appareil
      expect(q.t + skew - q.live.recu).toBeLessThan(17_000)
      expect(q.t + skew - q.live.recu).toBeGreaterThanOrEqual(0)
    }
  }, 40_000)

  it('corrige une horloge d\'appareil en avance d\'une minute ou plus, sans bond ni clignotement', async () => {
    for (const skew of [45_000, 75_000, 100_000, 175_000]) {
      const s = await scene()
      s.skew = skew
      const turns: boolean[] = []
      s.live.onSwitch = (on) => turns.push(on)
      let last = new Map<string, [number, number]>()
      let worst = 0
      // La deuxième copie suffit à trancher : 30 s au plus
      const look = (f: ReturnType<LiveBuses['emit']>) => {
        const seen: typeof last = new Map()
        for (let i = 0; i < f.count; i++) {
          if (!f.bus[i] || f.fade[i] < 1) continue
          const { id } = s.live.in(f.bus[i] - 1)!
          const p = last.get(id)
          if (p?.[0] === f.path[i]) worst = Math.max(worst, Math.abs(f.s[i] - p[1]))
          seen.set(id, [f.path[i], f.s[i]])
        }
        last = seen
      }
      await s.run(30_000, 100, true, true, false, look)
      expect([skew, s.live.phase]).toEqual([skew, 'direct'])
      turns.length = 0
      await s.run(90_000, 100, true, true, false, look)
      expect([skew, turns]).toEqual([skew, []])
      expect(worst).toBeLessThan(3)
      expect(Math.abs(s.live.now - s.t / 1000)).toBeLessThan(20)
    }
  }, 40_000)

  it('retire les avis de la STM quand l\'état du service n\'arrive plus, même si l\'horloge de l\'appareil est fausse', async () => {
    for (const skew of [0, 3_600_000]) {
      const s = await scene()
      s.skew = skew
      // Bus masqués : rien ne corrige l'horloge
      await s.run(400_000, 1000, true, false)
      expect(s.live.service?.metro.length).toBe(1)
      s.cut = true
      await s.run(100_000, 1000, true, false)
      expect(s.live.service?.metro.length).toBe(1)
      await s.run(150_000, 1000, true, false)
      expect(s.live.service).toBeNull()
      s.cut = false
      await s.run(61_000, 1000, true, false)
      expect(s.live.service?.metro.length).toBe(1)
    }
  }, 30_000)

  it('écrit la fiche d\'un bus : direction, prochain arrêt, retard, affluence, avis de la STM', async () => {
    const s = await scene()
    await s.run(20_000, 100, true, true, true)
    expect(s.asked.trajets).toBe(1)
    const info = (v: { id: string }) => liveInfo(s.tt, s.live, s.live.find(v.id)!)
    const value = (x: ReturnType<typeof info>, label: string) => x.lines.find((l) => l.label === label)?.value
    const on = [...s.sim.bus.values()].filter((v) => v.cas === 'normal' && v.pos && s.live.find(v.id)?.match.run?.trip === v.trip && v.vrai.s > 500 && v.vrai.s < v.run.s.at(-1) - 500)
    const late = on.find((v) => v.retard === 360)!
    const x = info(late)
    expect(x.title).toBe(`Bus ${late.titre.line}`)
    expect(value(x, 'Direction')).toBe(late.run.headsign)
    expect(value(x, 'Horaire')).toBe(`6${NB}min de retard`)
    expect(value(x, 'Prochain arrêt')).toMatch(/, \d{1,2}\u00A0h\u00A0\d\d$/)
    expect(value(x, 'Position simulée')).toMatch(/^il y a \d+\u00A0s$/)
    expect(JSON.stringify(x)).not.toMatch(/en direct/)
    s.live.sim = false
    expect(value(info(late), 'Position en direct')).toMatch(/^il y a/)
    for (const v of on.filter((w) => w.retard === 0).slice(0, 50)) expect(value(info(v), 'Horaire') ?? 'À l\'heure').toBe('À l\'heure')
    const note = on.find((v) => v.titre.line === '24')
    if (note) expect(info(note).note).toMatch(/^SIMULATION/)
    // Sans prévision de la STM, l'écart entre la position et l'horaire donne presque le même retard
    ;(s.live as unknown as { updates: null }).updates = null
    const gap = on.map((v) => Math.abs(s.live.progress(s.live.find(v.id)!).late - v.retard))
    expect(pct(gap, 0.9)).toBeLessThan(45)
    const detour = [...s.sim.bus.values()].find((v) => v.cas === 'detour' && s.live.find(v.id)?.match.lost)
    if (detour) expect(value(info(detour), 'Prochain arrêt')).toBe('Hors du trajet prévu')
    // Départs annulés : retirés des départs annoncés, sauf si l'heure ne dit pas lequel des deux sens
    const gone = [...s.sim.bus.values()].filter((v) => v.cas === 'annule')
    expect(gone.length).toBeGreaterThan(3)
    for (const id of s.tt.cancelled) expect(gone.some((v) => v.trip === id)).toBe(true)
    expect(s.tt.cancelled.size).toBeGreaterThan(gone.length / 2)
  }, 30_000)

  it('retrouve un départ par ligne, jour et heure : l\'identifiant publié n\'est pas nécessaire', async () => {
    const tt = await open()
    const [day, line] = [dayOf('20270113'), tt.stmLine('24')]
    const ids = tt.departures(line, day, 8 * 3600, 600)
    expect(ids.length).toBeGreaterThan(1)
    for (const id of ids) {
      const r = tt.run(id, T0)!
      expect([tt.lines[r.line].short, r.s.length]).toEqual(['24', r.arr.length])
      const start = (r.start - serviceOrigin(day)) / 1000
      expect(Math.abs(start - 28_800)).toBeLessThanOrEqual(600)
      expect(tt.departures(line, day, start, 0)).toContain(id)
      expect(tt.details(id, r.start)!.headsign).toBe(r.headsign)
    }
    const n = tt.lines.length
    const extra = (tt as LiveTimetable).stmLine('999')
    expect([extra, tt.stmLine('999'), tt.lines.length]).toEqual([n, n, n + 1])
  })

  it('annonce les stations sans les départs annulés', async () => {
    const tt = await open()
    await tt.load('rail')
    const next = tt.nextDepartures('berriuqam', T0, 2)
    tt.cancelled = new Set([next[0].trip])
    expect(tt.nextDepartures('berriuqam', T0, 2).map((d) => d.trip)).not.toContain(next[0].trip)
  })
})
