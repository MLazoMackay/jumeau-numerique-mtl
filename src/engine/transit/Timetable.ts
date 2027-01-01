import type { TransitMode } from '../../state/store'
import { fetchData, fetchTile, type TileData } from '../tiles/codec'
import { MODES, type Departure, type Line, type Path, type Run, type Station, type TimetableApi, type TripDetails, type Validity, type VehicleFrame } from './types'

/**
 * Horaire compilé par pipeline/transit : position planifiée de chaque véhicule à la seconde (secondes choisies par allure.py).
 * Départ -> profil (marche et arrêt par tronçon) -> parcours (tracé, arrêts) -> tracé 3D.
 * rail.bin est chargé au départ ; les bus au premier appel de at() qui les demande.
 */
interface FeedInfo {
  feed: string
  agency: string
  mode: TransitMode
  from: string
  to: string
  /** numéro du premier jour (depuis epoch) */
  day0: number
  /** services actifs par type de jour */
  types: number[][]
  /** type de chaque date depuis day0 */
  days: number[]
  /** type projeté par jour de semaine (0 = lundi), avant et après la validité */
  before: number[]
  after: number[]
  /** véhicules en service par type de jour et tranche de `bin` secondes, pour les paquets non chargés */
  totals: number[][] | null
}
interface PackInfo {
  id: string
  file: string
  trip0: number
  trips: number
  path0: number
  line0: number
  station0?: number
  feeds: FeedInfo[]
  tracks: Partial<Record<TransitMode, number[]>>
}
export interface TimetableIndex {
  epoch: string
  /** longueur des véhicules (m) retenue pour les points d'arrêt */
  length: Record<TransitMode, number>
  bin: number
  lines: Line[]
  stations: Station[]
  packs: PackInfo[]
}
interface PackMeta {
  q: number
  stops: string[]
  heads: string[]
}
/** Départs d'un type de jour, triés par heure. */
interface Plan {
  trip: Uint32Array
  start: Int32Array
  end: Int32Array
  /** heures de fin publiées, triées, pour compter sans parcourir */
  ends: Int32Array
  longest: number
}

const DAY = 86_400_000
/** accélération et freinage de service, m/s² (augmentés si l'horaire est plus serré) ; mêmes valeurs dans allure.py */
const ACCEL: Record<TransitMode, number> = { metro: 1.2, rem: 1, train: 0.5, bus: 1.1 }
/** présence au quai avant le départ et après l'arrivée au terminus, s */
export const LAYOVER = 20
const TRIP_BITS = 19
const TRIP_MASK = (1 << TRIP_BITS) - 1
const DAY_MASK = 4095

const tz = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Toronto', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
})
/** Décalage de Montréal sur UTC à cet instant, ms. */
function offset(ms: number): number {
  const p: Record<string, number> = {}
  for (const x of tz.formatToParts(ms)) p[x.type] = +x.value
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000
}
/** Origine d'un jour de service (norme GTFS) : midi heure locale moins 12 h, ce qui règle les changements d'heure. */
export function serviceOrigin(day: number): number {
  const noon = day * DAY + DAY / 2
  return noon - offset(noon + 5 * 3_600_000) - DAY / 2
}
function midnight(day: number): number {
  const guess = day * DAY + 5 * 3_600_000
  return day * DAY - offset(day * DAY - offset(guess))
}
const parseDay = (iso: string) => Math.round(Date.parse(`${iso}T00:00:00Z`) / DAY)
/** premier indice dont la valeur dépasse x */
function upper(a: Int32Array, x: number): number {
  let lo = 0
  let hi = a.length
  while (lo < hi) {
    const m = (lo + hi) >> 1
    if (a[m] <= x) lo = m + 1
    else hi = m
  }
  return lo
}

/** Un paquet décodé, prêt à interroger. */
class Pack {
  readonly points: Float32Array
  readonly s: Float32Array
  readonly level: Uint8Array
  readonly pathStart: Uint32Array
  readonly pathLine: Uint16Array
  readonly patStart: Uint32Array
  readonly patPath: Uint32Array
  readonly patLine: Uint16Array
  readonly patHead: Uint16Array
  readonly patStop: Uint32Array
  readonly patS: Float32Array
  readonly profPat: Uint32Array
  readonly profStart: Uint32Array
  /** arrivée et départ à chaque arrêt, s depuis le début du trajet */
  readonly arr: Int32Array
  readonly dep: Int32Array
  /** 1 : source à la minute, les secondes de arr et dep sont estimées */
  readonly minute: Uint8Array
  /** indice dans dep -> retard (s) sur l'heure publiée, là où elle est intenable */
  readonly late = new Map<number, number>()
  /** station de chaque arrêt (parmi celles du paquet), 65535 si aucune */
  readonly stopSta: Uint16Array | null
  readonly svcStart: Uint32Array
  readonly tripStart: Int32Array
  readonly tripProf: Uint32Array
  readonly stopXY: Int32Array
  readonly stops: string[]
  readonly heads: string[]

  constructor({ meta, arrays: a }: TileData<PackMeta>) {
    this.stops = meta.stops
    this.heads = meta.heads
    this.pathStart = a.pathStart as Uint32Array
    this.pathLine = a.pathLine as Uint16Array
    this.level = a.level as Uint8Array
    this.patStart = a.patStart as Uint32Array
    this.patPath = a.patPath as Uint32Array
    this.patLine = a.patLine as Uint16Array
    this.patHead = a.patHead as Uint16Array
    this.patStop = a.patStop as Uint32Array
    this.patS = Float32Array.from(a.patS, (v) => v / 10)
    this.profPat = a.profPat as Uint32Array
    this.svcStart = a.svcStart as Uint32Array
    this.tripStart = a.tripStart as Int32Array
    this.tripProf = a.tripProf as Uint32Array
    this.stopXY = a.stopXY as Int32Array
    this.stopSta = (a.stopSta as Uint16Array | undefined) ?? null
    this.minute = (a.profMin as Uint8Array | undefined) ?? new Uint8Array(this.profPat.length)
    a.lateAt?.forEach((i, k) => this.late.set(i, a.late[k]))

    const { xy, z } = a
    const n = z.length
    this.points = new Float32Array(n * 3)
    this.s = new Float32Array(n)
    for (let p = 0; p + 1 < this.pathStart.length; p++) {
      let s = a.pathS0[p]
      for (let i = this.pathStart[p]; i < this.pathStart[p + 1]; i++) {
        if (i > this.pathStart[p]) s += Math.hypot(xy[2 * i] - xy[2 * i - 2], xy[2 * i + 1] - xy[2 * i - 1]) * meta.q
        this.s[i] = s
        this.points[3 * i] = xy[2 * i] * meta.q
        this.points[3 * i + 1] = xy[2 * i + 1] * meta.q
        this.points[3 * i + 2] = z[i] / 100
      }
    }
    this.profStart = new Uint32Array(this.profPat.length + 1)
    this.arr = new Int32Array(a.run.length)
    this.dep = new Int32Array(a.run.length)
    for (let f = 0, k = 0; f < this.profPat.length; f++) {
      const m = this.patStart[this.profPat[f] + 1] - this.patStart[this.profPat[f]]
      this.profStart[f + 1] = k + m
      for (let i = 0, t = 0; i < m; i++, k++) {
        t += a.run[k]
        this.arr[k] = t
        t += a.dwell[k]
        this.dep[k] = t
      }
    }
  }

  plan(services: number[]): Plan {
    let n = 0
    for (const s of services) n += this.svcStart[s + 1] - this.svcStart[s]
    const trip = new Uint32Array(n)
    let k = 0
    for (const s of services) for (let t = this.svcStart[s]; t < this.svcStart[s + 1]; t++) trip[k++] = t
    trip.sort((a, b) => this.tripStart[a] - this.tripStart[b] || a - b)
    const start = new Int32Array(n)
    const end = new Int32Array(n)
    const ends = new Int32Array(n)
    let longest = 0
    for (let i = 0; i < n; i++) {
      const prof = this.tripProf[trip[i]]
      const last = this.profStart[prof + 1] - 1
      start[i] = this.tripStart[trip[i]]
      end[i] = start[i] + this.dep[last]
      longest = Math.max(longest, end[i] - start[i])
      ends[i] = end[i] - (this.late.get(last) ?? 0)
      if (this.minute[prof]) ends[i] -= ends[i] % 60
    }
    return { trip, start, end, ends: ends.sort(), longest }
  }

  private runs = new Map<number, number[]>()
  /** Parcours d'une ligne (rang dans le paquet), un par tracé : celui qui a le plus d'arrêts. */
  patterns(line: number): number[] {
    let r = this.runs.get(line)
    if (!r) {
      const by = new Map<number, number>()
      const stops = (p: number) => this.patStart[p + 1] - this.patStart[p]
      for (let p = 0; p < this.patLine.length; p++) {
        if (this.patLine[p] !== line) continue
        const q = by.get(this.patPath[p])
        if (q === undefined || stops(p) > stops(q)) by.set(this.patPath[p], p)
      }
      this.runs.set(line, (r = [...by.values()]))
    }
    return r
  }

  private calls = new Map<number, Int16Array>()
  /** Par parcours, rang de l'arrêt d'où l'on part vers la suite à cette station ; -1 si le parcours n'y passe pas ou y finit. */
  callsAt(station: number): Int16Array {
    let r = this.calls.get(station)
    if (!r) {
      r = new Int16Array(this.patPath.length).fill(-1)
      for (let p = 0; p < r.length; p++) {
        const a = this.patStart[p]
        for (let i = a; i < this.patStart[p + 1] - 1; i++) if (this.stopSta![this.patStop[i]] === station) r[p] = i - a
      }
      this.calls.set(station, r)
    }
    return r
  }
}

/** Un réseau dans un paquet : calendrier et départs des trois jours de service qui peuvent rouler à un instant donné. */
interface Feed {
  info: FeedInfo
  pack: number
  mode: number
  suburban: boolean
  /** bus de la STM : les seuls dont la position réelle est publiée */
  stmBus: boolean
  plans: (Plan | undefined)[]
  /** veille, jour même, lendemain */
  now: [Plan | null, Plan | null, Plan | null]
  types: [number, number, number]
}

export class Timetable implements TimetableApi {
  readonly lines: Line[]
  readonly stations: Station[]
  readonly validity: Validity[] = []
  /** longueur (m) des véhicules : l'avant s'arrête une demi-longueur après le milieu du quai */
  readonly length: Record<TransitMode, number>
  /** départs annulés selon la STM (voir live/) : ils ne sont pas annoncés aux stations */
  cancelled: ReadonlySet<number> = new Set()
  /** appelé quand un paquet de bus vient d'être chargé */
  onload: ((pack: string) => void) | null = null

  private packs: (Pack | null)[]
  private asked: boolean[]
  private feeds: Feed[] = []
  private epoch: number
  private loading = 0
  private paths = new Map<number, Path>()
  private frame = makeFrame(2048)
  private from = 0
  private to = 0
  private day = 0
  private origin: [number, number, number] = [0, 0, 0]

  constructor(private index: TimetableIndex, private fetchPack: (file: string) => Promise<TileData<PackMeta>>) {
    this.lines = index.lines
    this.stations = index.stations
    this.length = index.length
    this.epoch = parseDay(index.epoch)
    this.packs = index.packs.map(() => null)
    this.asked = index.packs.map(() => false)
    const seen = new Map<string, Validity>()
    index.packs.forEach((p, i) => {
      for (const f of p.feeds) {
        this.feeds.push({
          info: f, pack: i, mode: MODES.indexOf(f.mode), suburban: f.mode === 'bus' && f.agency !== 'STM', stmBus: f.mode === 'bus' && f.agency === 'STM',
          plans: [], now: [null, null, null], types: [0, 0, 0],
        })
        const agency = agencyName(f)
        const v = seen.get(agency)
        if (!v) seen.set(agency, { agency, modes: [f.mode], suburban: f.mode === 'bus' && f.agency !== 'STM', from: f.from, to: f.to })
        else {
          if (!v.modes.includes(f.mode)) v.modes.push(f.mode)
          // plusieurs secteurs : période commune à tous
          if (f.from > v.from) v.from = f.from
          if (f.to < v.to) v.to = f.to
        }
      }
    })
    this.validity.push(...seen.values())
  }

  /** téléchargements en cours */
  get pending() {
    return this.loading
  }

  /** Charge un paquet ('rail', 'stm', 'couronne') une seule fois. */
  async load(id: string): Promise<void> {
    const i = this.index.packs.findIndex((p) => p.id === id)
    if (i < 0 || this.asked[i]) return
    this.asked[i] = true
    this.loading++
    try {
      this.packs[i] = new Pack(await this.fetchPack(this.index.packs[i].file))
      this.to = 0 // recalcule les départs du jour
      this.onload?.(id)
    } catch (e) {
      // at() redemande le paquet à chaque image : nouvel essai après un délai
      setTimeout(() => (this.asked[i] = false), 8000)
      throw e
    } finally {
      this.loading--
    }
  }

  /** Jour civil de Montréal et départs associés ; n'alloue qu'au changement de date ou après un chargement. */
  private setTime(t: number) {
    if (t >= this.from && t < this.to) return
    let d = Math.floor((t + offset(t)) / DAY)
    this.from = midnight(d)
    this.to = midnight(d + 1)
    this.day = d
    for (let k = 0; k < 3; k++) this.origin[k] = serviceOrigin(d + k - 1)
    for (const f of this.feeds) {
      const pack = this.packs[f.pack]
      for (let k = 0; k < 3; k++) {
        const ty = dayType(f.info, d + k - 1 - this.epoch, d + k - 1)
        f.types[k] = ty
        f.now[k] = pack && (f.plans[ty] ??= pack.plan(f.info.types[ty]))
      }
    }
  }

  at(simTime: number, modes: Record<TransitMode, boolean>, suburban: boolean, stmBus = 1): VehicleFrame {
    this.setTime(simTime)
    const out = this.frame
    out.count = 0
    for (let i = 0; i < this.feeds.length; i++) {
      const f = this.feeds[i]
      if (!modes[f.info.mode] || (f.suburban && !suburban)) continue
      if (!this.packs[f.pack]) {
        if (!this.asked[f.pack]) this.load(this.index.packs[f.pack].id).catch((e) => console.error('Horaire', e))
        continue
      }
      const alpha = f.stmBus ? stmBus : 1
      for (let k = 0; k < 3 && alpha > 0; k++) {
        const plan = f.now[k]
        const sec = (simTime - this.origin[k]) / 1000
        if (!plan || !plan.trip.length || sec < plan.start[0] - LAYOVER) continue
        const hi = upper(plan.start, sec + LAYOVER)
        for (let j = upper(plan.start, sec - LAYOVER - plan.longest - 1); j < hi; j++) {
          if (sec < plan.end[j] + LAYOVER) this.emit(f, k, plan.trip[j], sec - plan.start[j], plan.end[j] - plan.start[j], alpha)
        }
      }
    }
    return this.frame
  }

  /** Ajoute un véhicule à la trame : r = secondes depuis le début du trajet. */
  private emit(f: Feed, k: number, trip: number, r: number, total: number, alpha: number) {
    const p = this.packs[f.pack]!
    const info = this.index.packs[f.pack]
    const prof = p.tripProf[trip]
    const pat = p.profPat[prof]
    const base = p.profStart[prof]
    const s0 = p.patStart[pat]
    let lo = 0
    let hi = p.patStart[pat + 1] - s0 - 1
    // dernier arrêt atteint
    while (lo < hi) {
      const m = (lo + hi + 1) >> 1
      if (p.arr[base + m] <= r) lo = m
      else hi = m - 1
    }
    let s = p.patS[s0 + lo]
    let v = 0
    const j = base + lo
    const t = r - p.dep[j]
    if (t >= 0 && j + 1 < p.profStart[prof + 1]) {
      const d = p.patS[s0 + lo + 1] - s
      const T = p.arr[j + 1] - p.dep[j]
      if (d > 0 && T > 0) {
        // trapèze de vitesse : u au départ, w à l'arrivée, exactement à l'heure aux deux bouts. Un bus qui n'a pas le temps de
        // s'arrêter (arrêt de 0 s) passe à la plus petite des deux vitesses moyennes voisines
        let u = 0
        let w = 0
        if (f.info.mode === 'bus') {
          const m = d / T
          if (lo > 0 && p.arr[j] === p.dep[j]) u = Math.min(m, mean(p, j - 1, s0 + lo - 1))
          if (j + 2 < p.profStart[prof + 1] && p.arr[j + 1] === p.dep[j + 1]) w = Math.min(m, mean(p, j + 1, s0 + lo + 1))
        }
        const e = 2 * d - T * (u + w)
        // accélération de confort ; si elle ne suffit pas, 4/3 du minimum possible, ce qui borne la pointe à 1,34 fois la moyenne
        const a = Math.max(ACCEL[f.info.mode], ((e + Math.hypot(e, T * (u - w))) / (T * T)) * (4 / 3))
        const b = u + w + a * T
        const cruise = (b - Math.sqrt(Math.max(0, b * b - 2 * (u * u + w * w) - 4 * a * d))) / 2
        const t1 = (cruise - u) / a
        const t2 = T - t
        if (t < t1) {
          v = u + a * t
          s += ((u + v) * t) / 2
        } else if (t2 < (cruise - w) / a) {
          v = w + a * t2
          s += d - ((v + w) * t2) / 2
        } else {
          v = cruise
          s += ((u + cruise) * t1) / 2 + cruise * (t - t1)
        }
      }
    }
    // hors de l'emprise de la carte : le tracé publié ne couvre pas cette abscisse
    const path = p.patPath[pat]
    const a = p.pathStart[path]
    const b = p.pathStart[path + 1] - 1
    if (s < p.s[a] - 1 || s > p.s[b] + 1) return
    const out = this.room(1)
    const i = out.count++
    out.trip[i] = this.tripId(k, info.trip0 + trip)
    out.line[i] = info.line0 + p.patLine[pat]
    out.mode[i] = f.mode
    out.path[i] = info.path0 + path
    out.s[i] = s
    out.speed[i] = v
    out.fade[i] = alpha * Math.max(0, Math.min(1, (r + LAYOVER) / 3, (total + LAYOVER - r) / 3))
    out.bus[i] = 0
  }

  /** La trame courante, avec de la place pour n véhicules de plus. */
  room(n: number): VehicleFrame {
    while (this.frame.count + n > this.frame.trip.length) this.frame = grow(this.frame)
    return this.frame
  }

  counts(simTime: number, stmBus = true): Record<TransitMode, number> {
    this.setTime(simTime)
    const out: Record<TransitMode, number> = { metro: 0, bus: 0, rem: 0, train: 0 }
    for (const f of this.feeds) {
      if (f.stmBus && !stmBus) continue
      for (let k = 0; k < 3; k++) {
        const sec = (simTime - this.origin[k]) / 1000
        if (sec < 0) continue
        const plan = f.now[k]
        if (plan) out[f.info.mode] += upper(plan.start, sec) - upper(plan.ends, sec)
        else {
          const tot = f.info.totals?.[f.types[k]]
          const x = sec / this.index.bin
          const i = Math.floor(x)
          if (tot && i + 1 < tot.length) out[f.info.mode] += tot[i] + (tot[i + 1] - tot[i]) * (x - i)
        }
      }
    }
    for (const m of MODES) out[m] = Math.round(out[m])
    return out
  }

  locate(path: number, s: number, out: { x: number; y: number; z: number; heading: number; pitch: number; level: number }): void {
    const k = this.packOf(path)
    if (k < 0) return
    const p = this.packs[k]!
    const q = path - this.index.packs[k].path0
    const a = p.pathStart[q]
    const b = p.pathStart[q + 1] - 1
    const S = p.s
    const P = p.points
    s = Math.max(S[a], Math.min(S[b], s))
    let lo = a
    let hi = b - 1
    while (lo < hi) {
      const m = (lo + hi + 1) >> 1
      if (S[m] <= s) lo = m
      else hi = m - 1
    }
    const f = (s - S[lo]) / (S[lo + 1] - S[lo] || 1)
    const i = 3 * lo
    out.x = P[i] + (P[i + 3] - P[i]) * f
    out.y = P[i + 1] + (P[i + 4] - P[i + 1]) * f
    out.z = P[i + 2] + (P[i + 5] - P[i + 2]) * f
    out.level = p.level[f > 0.5 ? lo + 1 : lo]
    // cap et pente par une corde de ± 3 m : pas de saccade aux sommets de la polyligne
    let u = lo
    const s0 = Math.max(S[a], s - 3)
    while (u > a && S[u] > s0) u--
    let w = lo
    const s1 = Math.min(S[b], s + 3)
    while (w < b - 1 && S[w + 1] < s1) w++
    const fu = (s0 - S[u]) / (S[u + 1] - S[u] || 1)
    const fw = (s1 - S[w]) / (S[w + 1] - S[w] || 1)
    const iu = 3 * u
    const iw = 3 * w
    const dx = P[iw] + (P[iw + 3] - P[iw]) * fw - P[iu] - (P[iu + 3] - P[iu]) * fu
    const dy = P[iw + 1] + (P[iw + 4] - P[iw + 1]) * fw - P[iu + 1] - (P[iu + 4] - P[iu + 1]) * fu
    const dz = P[iw + 2] + (P[iw + 5] - P[iw + 2]) * fw - P[iu + 2] - (P[iu + 5] - P[iu + 2]) * fu
    out.heading = Math.atan2(dx, dy)
    out.pitch = Math.atan2(dz, Math.sqrt(dx * dx + dy * dy))
  }

  private packOf(path: number): number {
    for (let i = this.packs.length - 1; i >= 0; i--) if (path >= this.index.packs[i].path0) return this.packs[i] ? i : -1
    return -1
  }

  path(i: number): Path {
    let r = this.paths.get(i)
    if (r) return r
    const k = this.packOf(i)
    if (k < 0) throw new Error(`Tracé ${i} non chargé`)
    const p = this.packs[k]!
    const q = i - this.index.packs[k].path0
    const a = p.pathStart[q]
    const b = p.pathStart[q + 1]
    const line = this.index.packs[k].line0 + p.pathLine[q]
    r = { points: p.points.subarray(3 * a, 3 * b), s: p.s.subarray(a, b), level: p.level.subarray(a, b), line, mode: this.lines[line].mode }
    this.paths.set(i, r)
    return r
  }

  tracks(mode: TransitMode): number[] {
    return this.index.packs.flatMap((p, i) => (this.packs[i] ? (p.tracks[mode] ?? []).map((t) => t + p.path0) : []))
  }

  /** Milieu du quai de chaque voie, là où les rames s'arrêtent vraiment, par station et ligne (métro, REM, trains). */
  platforms(): { station: number; line: number; x: number; y: number; heading: number }[] {
    const out = { x: 0, y: 0, z: 0, heading: 0, pitch: 0, level: 0 }
    const seen = new Set<string>()
    return this.index.packs.flatMap((info, k) => {
      const p = this.packs[k]
      if (!p?.stopSta) return []
      const r: { station: number; line: number; x: number; y: number; heading: number }[] = []
      for (let i = 0; i < p.patPath.length; i++) {
        const line = info.line0 + p.patLine[i]
        for (let j = p.patStart[i]; j < p.patStart[i + 1]; j++) {
          const station = p.stopSta[p.patStop[j]]
          const key = `${line} ${p.patPath[i]} ${p.patS[j].toFixed(0)}`
          if (station === 65535 || seen.has(key)) continue
          seen.add(key)
          this.locate(info.path0 + p.patPath[i], p.patS[j] - this.length[this.lines[line].mode] / 2, out)
          r.push({ station: station + (info.station0 ?? 0), line, x: out.x, y: out.y, heading: out.heading })
        }
      }
      return r
    })
  }

  /** Arrêts des paquets de bus chargés : x, y entrelacés en décimètres, et noms. */
  busStops(): { id: string; xy: Int32Array; names: string[] }[] {
    return this.index.packs.flatMap((p, i) => (this.packs[i] && p.tracks.bus ? [{ id: p.id, xy: this.packs[i]!.stopXY, names: this.packs[i]!.stops }] : []))
  }

  details(trip: number, simTime: number): TripDetails | null {
    const at = this.locateTrip(trip, simTime)
    if (!at) return null
    const { k, p, t, start } = at
    const prof = p.tripProf[t]
    const pat = p.profPat[prof]
    const base = p.profStart[prof]
    const s0 = p.patStart[pat]
    const n = p.patStart[pat + 1] - s0
    const name = (i: number) => p.stops[p.patStop[s0 + i]]
    const next: { name: string; time: number }[] = []
    for (let i = 0; i < n; i++) {
      const time = start + (i === n - 1 ? p.arr : p.dep)[base + i] * 1000
      if (time >= simTime) next.push({ name: name(i), time: time - (p.late.get(base + i) ?? 0) * 1000 })
    }
    return { line: this.lines[this.index.packs[k].line0 + p.patLine[pat]], headsign: p.heads[p.patHead[pat]], next, origin: name(0), destination: name(n - 1) }
  }

  nextDepartures(stationId: string, t: number, n: number, horizon = 6 * 3_600_000): Departure[] {
    this.setTime(t)
    const station = this.stations.findIndex((s) => s.id === stationId)
    const by = new Map<string, Departure[]>()
    for (const f of station < 0 ? [] : this.feeds) {
      const p = this.packs[f.pack]
      if (!p?.stopSta) continue
      const info = this.index.packs[f.pack]
      const calls = p.callsAt(station - (info.station0 ?? 0))
      for (let k = 0; k < 3; k++) {
        const plan = f.now[k]
        if (!plan) continue
        const sec = (t - this.origin[k]) / 1000
        const until = sec + horizon / 1000
        for (let j = upper(plan.start, sec - plan.longest - 1); j < plan.trip.length && plan.start[j] <= until; j++) {
          const prof = p.tripProf[plan.trip[j]]
          const pat = p.profPat[prof]
          const i = calls[pat]
          if (i < 0) continue
          const at = p.profStart[prof] + i
          const dep = plan.start[j] + p.dep[at]
          if (dep < sec || dep > until || (this.cancelled.size && this.cancelled.has(this.tripId(k, info.trip0 + plan.trip[j])))) continue
          const line = info.line0 + p.patLine[pat]
          const headsign = p.heads[p.patHead[pat]]
          const key = `${line} ${headsign}`
          let l = by.get(key)
          if (!l) by.set(key, (l = []))
          const time = this.origin[k] + (dep - (p.late.get(at) ?? 0)) * 1000
          if (l.length === n && time >= l[n - 1].time) continue
          l.push({ time, trip: this.tripId(k, info.trip0 + plan.trip[j]), line, headsign, running: plan.start[j] - LAYOVER <= sec })
          l.sort(byTime)
          if (l.length > n) l.pop()
        }
      }
    }
    return [...by.values()].flat().sort(byTime)
  }

  /** Identifiant stable d'un départ : jour de service (0 = veille, 1 = jour même, 2 = lendemain) et numéro. */
  private tripId(k: number, trip: number) {
    return this.idOf(this.day + k - 1, trip)
  }
  /** `day` : numéro du jour de service depuis 1970. */
  private idOf(day: number, trip: number) {
    return (((day - this.epoch) & DAY_MASK) << TRIP_BITS) | trip
  }

  // ---------------------------------------------------------------- bus de la STM à leur position réelle (live/)

  /** Vrai quand l'horaire des bus de la STM est lu. */
  get stmReady() {
    return !!this.packs[this.stm]
  }
  private get stm() {
    return this.index.packs.findIndex((p) => p.id === 'stm')
  }
  private stmLines = new Map<string, number>()
  /** Rang d'une ligne de bus de la STM. Une ligne absente de l'horaire compilé est ajoutée : un bus qui y roule est bien réel. */
  stmLine(short: string): number {
    let i = this.stmLines.get(short)
    if (i === undefined) {
      i = this.lines.findIndex((l) => l.agency === 'STM' && l.mode === 'bus' && l.short === short)
      if (i < 0) i = this.lines.push({ id: `STM-${short}`, mode: 'bus', agency: 'STM', short, long: '', color: '#009EE0', textColor: '#FFFFFF', suburban: false }) - 1
      this.stmLines.set(short, i)
    }
    return i
  }

  /** Départs d'une ligne de bus de la STM un jour de service (numéro depuis 1970), à `slack` secondes près de `start`, du plus proche au plus loin. */
  departures(line: number, day: number, start: number, slack: number): number[] {
    const k = this.stm
    const p = this.packs[k]
    const f = this.feeds.find((x) => x.stmBus)
    if (!p || !f) return []
    const ty = dayType(f.info, day - this.epoch, day)
    const plan = (f.plans[ty] ??= p.plan(f.info.types[ty]))
    const info = this.index.packs[k]
    const out: number[] = []
    for (let j = upper(plan.start, start - slack - 1); j < plan.start.length && plan.start[j] <= start + slack; j++) {
      if (info.line0 + p.patLine[p.profPat[p.tripProf[plan.trip[j]]]] === line) out.push(j)
    }
    return out.sort((a, b) => Math.abs(plan.start[a] - start) - Math.abs(plan.start[b] - start)).map((j) => this.idOf(day, info.trip0 + plan.trip[j]))
  }

  /** Parcours et horaire d'un départ. `near` : instant proche, qui lève l'ambiguïté du numéro de jour. */
  run(trip: number, near: number): Run | null {
    const at = this.locateTrip(trip, near)
    if (!at) return null
    const { k, p, t, start } = at
    const prof = p.tripProf[t]
    const [a, b] = [p.profStart[prof], p.profStart[prof + 1]]
    return { ...this.pattern(k, p.profPat[prof]), trip, arr: p.arr.subarray(a, b), dep: p.dep.subarray(a, b), start }
  }

  /** Parcours d'une ligne de bus de la STM, un par tracé, sans horaire. */
  runs(line: number): Run[] {
    const k = this.stm
    return this.packs[k]?.patterns(line - this.index.packs[k].line0).map((q) => this.pattern(k, q)) ?? []
  }

  private pattern(k: number, pat: number): Run {
    const p = this.packs[k]!
    const info = this.index.packs[k]
    const a = p.patStart[pat]
    return {
      trip: -1, line: info.line0 + p.patLine[pat], path: info.path0 + p.patPath[pat], headsign: p.heads[p.patHead[pat]],
      s: p.patS.subarray(a, p.patStart[pat + 1]), arr: NONE, dep: NONE, start: 0, stop: (i) => p.stops[p.patStop[a + i]],
    }
  }

  /** Paquet, rang et départ (ms epoch) d'un trajet ; null si son horaire n'est pas chargé. */
  private locateTrip(trip: number, near: number) {
    const id = trip & TRIP_MASK
    const k = this.index.packs.findIndex((p) => id >= p.trip0 && id < p.trip0 + p.trips)
    const p = this.packs[k]
    if (!p) return null
    const t = id - this.index.packs[k].trip0
    // numéro de jour modulo 4096 : on reprend le plus proche de l'heure simulée
    const n = Math.floor(near / DAY) - this.epoch
    const day = n + ((((trip >> TRIP_BITS) - n + 2048) & DAY_MASK) - 2048)
    return { k, p, t, start: serviceOrigin(day + this.epoch) + p.tripStart[t] * 1000 }
  }

  covered(simTime: number, mode: TransitMode, suburban = true): boolean {
    this.setTime(simTime)
    const feeds = this.feeds.filter((f) => f.info.mode === mode && (suburban || !f.suburban))
    return feeds.length > 0 && feeds.every((f) => this.publishes(f.info))
  }

  coverage(simTime: number): (Validity & { covered: boolean })[] {
    this.setTime(simTime)
    return this.validity.map((v) => ({ ...v, covered: this.feeds.every((f) => agencyName(f.info) !== v.agency || this.publishes(f.info)) }))
  }

  /** Le réseau publie-t-il un horaire pour le jour courant (voir setTime) ? */
  private publishes(f: FeedInfo): boolean {
    const i = this.day - this.epoch - f.day0
    return i >= 0 && i < f.days.length
  }
}

const NONE = new Int32Array(0)
const byTime = (a: Departure, b: Departure) => a.time - b.time
/** Nom affiché d'un réseau ; les secteurs d'exo sont regroupés. */
const agencyName = (f: FeedInfo) => (f.agency === 'exo' ? `exo (${f.mode === 'bus' ? 'bus' : 'trains'})` : f.agency)
/** Vitesse moyenne du tronçon qui part de l'arrêt j du profil (i du parcours), m/s. */
function mean(p: Pack, j: number, i: number): number {
  const T = p.arr[j + 1] - p.dep[j]
  return T > 0 ? (p.patS[i + 1] - p.patS[i]) / T : 0
}

/** Type de jour d'une date : publié, sinon celui du même jour de semaine au bord de la période de validité. */
function dayType(f: FeedInfo, d: number, unix: number): number {
  const i = d - f.day0
  if (i >= 0 && i < f.days.length) return f.days[i]
  const weekday = (((unix + 3) % 7) + 7) % 7 // 1970-01-01 est un jeudi
  return (i < 0 ? f.before : f.after)[weekday]
}

function makeFrame(n: number): VehicleFrame {
  return {
    count: 0, trip: new Int32Array(n), line: new Uint16Array(n), mode: new Uint8Array(n), path: new Uint32Array(n),
    s: new Float32Array(n), speed: new Float32Array(n), fade: new Float32Array(n), bus: new Uint16Array(n),
  }
}
function grow(f: VehicleFrame): VehicleFrame {
  const g = makeFrame(f.trip.length * 2)
  g.count = f.count
  for (const k of ['trip', 'line', 'mode', 'path', 's', 'speed', 'fade', 'bus'] as const) g[k].set(f[k])
  return g
}

/** dataUrl : racine des données publiées, par exemple `${import.meta.env.BASE_URL}data`. */
export async function loadTimetable(dataUrl: string): Promise<Timetable> {
  const base = `${dataUrl.replace(/\/$/, '')}/transit/`
  const r = await fetchData(`${base}index.json`)
  if (!r.ok) throw new Error(`${r.status} ${base}index.json`)
  const t = new Timetable((await r.json()) as TimetableIndex, (file) => fetchTile<PackMeta>(base + file))
  await t.load('rail')
  return t
}
