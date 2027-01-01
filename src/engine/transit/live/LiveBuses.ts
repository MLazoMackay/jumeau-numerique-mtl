import { lonLatToLocal } from '../../geo'
import { MODES, type VehicleFrame } from '../types'
import { type Kind, lateness, type Match, match, pace, type Schedule } from './match'
import { LOST, Motion } from './motion'
import { Poll } from './poll'
import { CANCELED, DELETED, NO_DELAY, type TripUpdates, type Vehicle } from './proto'
import type { Answer, Read } from './read'
import type { ServiceStatus } from './status'
import { Trace } from './trace'

/** Durées pendant lesquelles le relais ressert la même copie (relais/relais.js), ms. */
const EVERY = { bus: 15_000, trajets: 60_000, etat: 120_000 }
/** Sans réponse utile depuis ce temps (s), l'horaire planifié reprend, avant que les bus ne s'effacent un à un (LOST). */
const STALE = 90
/** à la reprise, des positions plus vieilles que cela (s) ne sont pas montrées : on attend les suivantes */
const FRESH = 45
/** fondu entre l'horaire et le direct, s */
const MIX = 0.8
/** Au-delà de cet écart (ms), c'est l'horloge de l'appareil qui est fausse : le relais ne sert jamais une copie plus vieille. */
const SKEW = 180_000
/** Même chose pour une copie qui vient de remplacer la précédente : elle est née entre les deux réponses, son âge est donc connu. */
const SKEW_NEW = 30_000
/** Sans nouvelle copie de l'état du service depuis ce temps (ms), ses avis s'effacent : l'incident est peut-être fini. */
const NOTICE = 240_000
/** Premier numéro de tracé des bus au sol ; en deçà, ce sont les tracés de l'horaire. */
export const GROUND = 1 << 24
/** allure retenue (m/s) quand l'horaire ne dit rien, arrêts compris */
const USUAL = 5

/** `repos` : pas demandé (heure déplacée, bus masqués) ; `attente` : première réponse pas encore là ; `panne` : l'horaire tient lieu. */
export type Phase = 'repos' | 'attente' | 'direct' | 'panne'

/** Un bus réel. */
export interface Bus {
  id: string
  slot: number
  /** numéro stable tiré de l'identifiant : livrée, feux */
  hash: number
  seen: Vehicle
  /** dernière position reçue, mètres locaux */
  x: number
  y: number
  match: Match
  /** allure observée, m/s */
  rate: number
  trace: Trace | null
}

/** Horaire compilé, vu d'ici. */
export interface LiveTimetable extends Schedule {
  readonly stmReady: boolean
  cancelled: ReadonlySet<number>
  room(n: number): VehicleFrame
}

/** Prochain arrêt d'un bus, et son retard. */
export interface Progress {
  /** nom du prochain arrêt, '' s'il est inconnu */
  stop: string
  /** heure attendue à cet arrêt, ms epoch ; NaN si inconnue */
  time: number
  /** secondes, négatif : en avance ; NaN si inconnu */
  late: number
  /** vrai s'il attend l'heure à son terminus de départ */
  waiting: boolean
  /** vrai s'il est rendu au dernier arrêt */
  ended: boolean
}

/**
 * Bus de la STM à leur position réelle. Le relais donne une image de la flotte toutes les 15 s ; chaque bus est rattaché à son tracé
 * (match.ts) puis avance en continu (motion.ts). `mix` dit à quel point le direct remplace l'horaire : 0 horaire, 1 direct, et un fondu
 * de moins d'une seconde entre les deux, jamais un vide.
 */
export class LiveBuses {
  phase: Phase = 'repos'
  mix = 0
  /** vrai si les positions viennent du simulateur */
  sim = false
  /** heure de la dernière réponse de la STM, ms, à l'horloge de l'appareil ; 0 : aucune */
  recu = 0
  /** bus reçus par façon d'être placés ; `idle` : sans ligne annoncée, donc hors service */
  share: Record<Kind | 'idle', number> = { trip: 0, line: 0, ground: 0, idle: 0 }
  /** appelé quand la flotte change de source, pour garder la sélection et le suivi sur le même bus */
  onSwitch: (live: boolean) => void = () => {}

  private motion = new Motion()
  private buses: (Bus | null)[] = []
  private byId = new Map<string, Bus>()
  private queue: Vehicle[] = []
  private at = 0
  private tally = { trip: 0, line: 0, ground: 0, idle: 0 }
  /** heure (s) des positions récentes de la dernière réponse */
  private newest = 0
  /** plus petit écart vu entre l'horloge de l'appareil et l'heure d'une réponse, ms */
  private offset = Infinity
  /** décalage de l'horloge de l'appareil, ms : 0 tant qu'il n'est pas certain */
  private skew = 0
  /** arrivée de la dernière réponse de /bus, ms, à l'horloge de l'appareil */
  private heard = 0
  private told: { data: ServiceStatus; at: number } | null = null
  private last = 0
  private updates: TripUpdates | null = null
  private updateOf = new Map<string, number>()
  private bus: Poll<'bus'>
  private trips: Poll<'trajets'>
  private status: Poll<'etat'>

  constructor(private tt: LiveTimetable, base: string, read: Read, private ground: (x: number, y: number) => number, private clock: () => number = Date.now) {
    const url = base.replace(/\/+$/, '')
    const ms = () => this.now * 1000
    this.bus = new Poll('bus', EVERY.bus, url, read, this.onBuses, ms)
    this.trips = new Poll('trajets', EVERY.trajets, url, read, this.onTrips, ms)
    this.status = new Poll('etat', EVERY.etat, url, read, (a) => (this.told = { data: a.data, at: this.clock() }), ms)
  }

  /** État du service, ou null s'il n'est plus confirmé. Une durée, pas une heure : juste même si l'horloge de l'appareil est fausse. */
  get service(): ServiceStatus | null {
    return this.told && Math.abs(this.clock() - this.told.at) < NOTICE ? this.told.data : null
  }
  /** heure de la STM, s */
  get now() {
    return (this.clock() - this.skew) / 1000
  }
  /** bus en route */
  get count() {
    return this.byId.size
  }

  private onBuses = (a: Answer<'bus'>) => {
    const t = this.clock()
    const sure = t - this.heard < SKEW_NEW ? SKEW_NEW : SKEW
    this.heard = t
    this.offset = Math.min(this.offset, t - a.recu)
    if (this.skew || this.offset < -2000 || this.offset > sure) this.skew = this.offset
    this.sim = a.sim
    const limit = a.recu / 1000 + 30
    const times = new Float64Array(a.data.list.length)
    a.data.list.forEach((v, i) => {
      // Heure absente ou à venir : celle de la réponse
      if (!v.time || v.time > limit) v.time = a.data.time && a.data.time <= limit ? a.data.time : a.recu / 1000
      times[i] = v.time
    })
    // Une sur dix est plus récente : quelques horloges fausses ne font pas passer un flux figé pour un flux vivant
    this.newest = times.sort()[Math.floor(times.length * 0.9)] ?? 0
    this.answered = true
    this.recu = a.recu + this.skew
    this.queue = a.data.list
    this.at = 0
    this.tally = { trip: 0, line: 0, ground: 0, idle: 0 }
  }

  private onTrips = (a: Answer<'trajets'>) => {
    const u = a.data
    this.updates = u
    this.updateOf.clear()
    const gone = new Set<number>()
    u.trips.forEach((t, i) => {
      if (t.id) this.updateOf.set(t.id, i)
      if ((t.relation !== CANCELED && t.relation !== DELETED) || !t.line || t.start < 0 || t.day < 0) return
      // Deux départs à la même heure, un par sens : rien ne dit lequel est annulé, on n'en retire aucun
      const ids = this.tt.departures(this.tt.stmLine(t.line), t.day, t.start, 0)
      if (ids.length === 1) gone.add(ids[0])
    })
    this.tt.cancelled = gone
  }

  /**
   * À chaque image. `live` : l'horloge est sur « Maintenant » ; `shown` : les bus sont affichés ; `watch` : la fiche ou le suivi d'un
   * bus réel est ouvert, ses heures prévues sont donc utiles.
   */
  update(live: boolean, shown: boolean, watch: boolean) {
    const now = this.now
    // À l'horloge de l'appareil : corriger son décalage n'est ni une pause ni un retour en arrière
    const t = this.clock() / 1000
    const gap = Math.max(0, t - this.last)
    this.last = t
    if (live) this.status.tick()
    const age = now - this.newest
    if (!live || !shown) {
      this.switchTo('repos')
      // Bus masqués : rien à fondre. Heure déplacée : le direct s'efface pendant que l'horaire paraît
      this.mix = shown ? Math.max(0, this.mix - gap / MIX) : 0
      if (this.mix > 0) this.advance(now, gap)
      this.hidden = !shown
      return
    }
    if (this.phase === 'repos' || gap > 5) {
      // Retour au direct, ou onglet qui revient. Des positions encore fraîches reprennent ; sinon l'horaire tient lieu en attendant
      if (age < FRESH && this.byId.size) {
        this.motion.resume(now)
        this.sweep()
        this.switchTo('direct')
        if (this.hidden) this.mix = 1
      } else {
        this.switchTo('attente')
        this.answered = false
        this.mix = 0
        this.clear()
        this.bus.hurry(5000)
      }
      this.hidden = false
    }
    this.bus.tick()
    if (watch && this.phase === 'direct') this.trips.tick()
    // Une flotte vide n'est pas une flotte à l'arrêt : c'est un flux en panne
    const placed = this.assign(now) && this.byId.size > 0
    if (age > STALE && this.phase === 'direct') this.switchTo('panne')
    else if (age < STALE && placed && this.answered) this.switchTo('direct')
    else if (this.phase === 'attente' && (this.bus.down || (this.answered && this.at >= this.queue.length))) this.switchTo('panne')
    this.mix = this.phase === 'direct' ? Math.min(1, this.mix + gap / MIX) : Math.max(0, this.mix - gap / MIX)
    this.advance(now, gap)
  }
  /** vrai si les bus étaient masqués à l'image précédente */
  private hidden = true
  /** vrai si le relais a répondu depuis la dernière reprise */
  private answered = false

  private advance(now: number, gap: number) {
    this.motion.step(now, Math.max(0, Math.min(2, gap)))
    this.sweep()
  }

  private switchTo(p: Phase) {
    if (p === this.phase) return
    const before = this.phase === 'direct'
    this.phase = p
    if (before !== (p === 'direct')) this.onSwitch(p === 'direct')
  }

  /** Oublie les bus que le mouvement a effacés. */
  private sweep() {
    for (let i = 0; i < this.buses.length; i++) {
      const b = this.buses[i]
      if (!b || this.motion.used[i]) continue
      this.buses[i] = null
      if (this.byId.get(b.id) === b) this.byId.delete(b.id)
    }
  }
  private clear() {
    this.motion = new Motion()
    this.buses = []
    this.byId.clear()
  }

  /** Rattache les positions reçues, par tranches d'environ 1,5 ms par image. Vrai quand tout est placé. */
  private assign(now: number): boolean {
    if (this.at >= this.queue.length) return true
    if (!this.tt.stmReady) return false
    const t0 = performance.now()
    do {
      const k = this.put(this.queue[this.at++], now)
      if (k) this.tally[k]++
    } while (this.at < this.queue.length && ((this.at & 7) !== 0 || performance.now() - t0 < 1.5))
    if (this.at < this.queue.length) return false
    this.share = this.tally
    return true
  }

  /** Place ou déplace un bus selon la position reçue. Rend la façon dont il est placé, ou rien s'il est écarté. */
  private put(v: Vehicle, now: number): Kind | 'idle' | null {
    let b = this.byId.get(v.id)
    if (!v.trip.line || v.trip.relation === CANCELED || v.trip.relation === DELETED) {
      if (b && v.time > b.seen.time) this.motion.drop(b.slot) // rentré au garage
      return 'idle'
    }
    if (now - v.time > LOST) return null
    if (b && v.time <= b.seen.time) return b.match.kind
    const [x, y] = lonLatToLocal(v.lon, v.lat)
    if (!(Math.abs(x) < 45_000 && Math.abs(y) < 45_000)) return null
    const elapsed = b ? v.time - b.seen.time : 0
    const m = match(this.tt, v, x, y, heading(v, b, x, y), b?.match ?? null, elapsed)
    const usual = m.run ? pace(m.run, m.s) : NaN
    if (!b) {
      const slot = this.motion.add()
      b = { id: v.id, slot, hash: hash(v.id), seen: v, x, y, match: m, rate: usual === usual ? usual : USUAL, trace: null }
      this.buses[slot] = b
      this.byId.set(v.id, b)
    } else if (m.run && m.run === b.match.run) b.rate += (Math.max(0, m.s - b.match.s) / elapsed - b.rate) * (1 - Math.exp(-elapsed / 60))
    b.seen = v
    b.x = x
    b.y = y
    b.match = m
    if (m.run) {
      const path = this.tt.path(m.run.path)
      const p = Math.min(22, Math.max(1.5, usual === usual ? 0.6 * usual + 0.4 * b.rate : b.rate))
      this.motion.fix(b.slot, m.run.path, m.s, v.time, v.status === 1 || v.speed === 0 ? p * 0.6 : p, Math.min(28, Math.max(13, 1.7 * p)), path.s[path.s.length - 1], now)
      // la trace sert encore le temps que le bus s'y efface
      if (this.motion.path[b.slot] < GROUND) b.trace = null
    } else {
      // Hors de tout tracé : le bus va d'une position reçue à l'autre, sans extrapoler
      b.trace ??= new Trace(this.ground)
      const s = b.trace.add(x, y, v.bearing)
      this.motion.fix(b.slot, GROUND + b.slot, s, v.time, 0, 16, s, now)
    }
    return m.kind
  }

  /** Trace d'un bus au sol, ou null si `path` est un tracé de l'horaire. */
  way(path: number): Trace | null {
    return path < GROUND ? null : (this.buses[path - GROUND]?.trace ?? null)
  }

  /** Ajoute les bus à la trame de l'image. */
  emit(): VehicleFrame {
    const { motion: m } = this
    const f = this.tt.room(m.size)
    if (this.mix <= 0) return f
    for (let i = 0; i < m.size; i++) {
      const b = this.buses[i]
      if (!b || !m.used[i] || (m.path[i] >= GROUND && !b.trace)) continue
      const k = f.count++
      f.trip[k] = b.hash
      f.line[k] = b.match.line
      f.mode[k] = BUS
      f.path[k] = m.path[i]
      f.s[k] = m.s[i]
      f.speed[k] = m.v[i]
      f.fade[k] = m.fade[i] * this.mix
      f.bus[k] = i + 1
    }
    return f
  }

  // ---------------------------------------------------------------- fiche

  find(id: string): Bus | undefined {
    return this.byId.get(id)
  }
  in(slot: number): Bus | null {
    return this.buses[slot] ?? null
  }
  /** Bus qui fait le départ `trip` de l'horaire. */
  onTrip(trip: number): Bus | undefined {
    for (const b of this.byId.values()) if (b.match.run?.trip === trip) return b
  }
  /** Lit les heures prévues dès qu'une fiche s'ouvre, sans attendre la prochaine consultation. */
  hurry() {
    this.trips.hurry(EVERY.trajets)
  }

  /** Prochain arrêt et retard : la prévision de la STM si elle est là, sinon l'écart entre la position et l'horaire. */
  progress(b: Bus): Progress {
    const out: Progress = { stop: '', time: NaN, late: NaN, waiting: false, ended: false }
    const { run, s } = b.match
    if (!run) return out
    const n = run.s.length
    const here = Math.max(s, this.motion.path[b.slot] === run.path ? this.motion.s[b.slot] : s)
    let i = 0
    while (i < n - 1 && run.s[i] < here + 5) i++
    out.stop = run.stop(i)
    out.ended = run.s[n - 1] - here < 15
    if (run.trip < 0) return out
    out.waiting = s - run.s[0] < 40 && b.seen.time * 1000 < run.start + run.dep[0] * 1000
    out.late = lateness(run, s, b.seen.time * 1000)
    const arr = run.start + run.arr[i] * 1000
    const dep = i === n - 1 ? arr : run.start + run.dep[i] * 1000
    const q = this.predicted(b, i, arr)
    // Arriver pendant une attente prévue à l'arrêt, c'est être à l'heure
    if (q === q) out.late = (q > dep ? q - dep : q < arr ? q - arr : 0) / 1000
    // Un bus en avance ne passe pas avant l'heure à laquelle on le voit encore en route
    out.time = Math.max(out.waiting ? dep : 0, q === q ? q : dep + out.late * 1000, this.now * 1000)
    return out
  }
  /** Heure prévue par la STM à l'arrêt `i` du parcours, ms epoch ; NaN si elle manque ou ne concorde pas avec l'horaire. */
  private predicted(b: Bus, i: number, arr: number): number {
    const u = this.updates
    const k = u && b.seen.trip.id ? this.updateOf.get(b.seen.trip.id) : undefined
    if (!u || k === undefined || this.trips.down) return NaN
    for (let j = u.from[k]; j < u.from[k + 1]; j++) {
      // Rang publié : l'arrêt i du parcours porte le numéro i + 1
      if (u.stop[j] !== i + 1) continue
      const t = u.at[j] ? u.at[j] * 1000 : u.delay[j] !== NO_DELAY ? arr + u.delay[j] * 1000 : NaN
      return Math.abs(t - arr) < 3 * 3_600_000 ? t : NaN
    }
    return NaN
  }
}

const BUS = MODES.indexOf('bus')
/** Cap d'un bus, degrés : celui du déplacement depuis la position précédente, sinon celui reçu, sauf à l'arrêt où il est souvent faux ou nul. */
function heading(v: Vehicle, was: Bus | undefined, x: number, y: number): number {
  if (was) {
    const [dx, dy] = [x - was.x, y - was.y]
    const d = Math.hypot(dx, dy)
    if (d > 30 && d < 400) return (Math.atan2(dx, dy) * 180) / Math.PI
  }
  return v.speed === 0 || (v.bearing === 0 && !(v.speed > 0)) ? NaN : v.bearing
}
/** Numéro positif stable d'un identifiant. */
function hash(id: string): number {
  let h = 7
  for (let i = 0; i < id.length; i++) h = Math.imul(h, 31) + id.charCodeAt(i)
  return (h ^ (h >>> 15)) & 0x3fffffff
}
