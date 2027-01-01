import type { Path, Run } from '../types'
import type { Vehicle } from './proto'

/** Ce que l'association demande à l'horaire : Timetable, ou un faux dans les tests. */
export interface Schedule {
  stmLine(short: string): number
  departures(line: number, day: number, start: number, slack: number): number[]
  run(trip: number, near: number): Run | null
  runs(line: number): Run[]
  path(i: number): Path
}

/** À quoi un bus est rattaché : son départ, un parcours de sa ligne, ou rien (au sol, là où il est). */
export type Kind = 'trip' | 'line' | 'ground'
export interface Match {
  kind: Kind
  /** trajet annoncé : tant qu'il ne change pas, le rattachement est repris sans tout chercher */
  key: string
  line: number
  run: Run | null
  /** abscisse sur le tracé, m */
  s: number
  /** distance entre la position reçue et le tracé, m */
  off: number
  /** bus au sol : son départ, s'il est connu sans ambiguïté (détour) */
  lost: Run | null
}

/** Distance (m) au-delà de laquelle un bus n'est plus sur le tracé de son départ : détour, ou mauvaise association. */
const NEAR_TRIP = 70
/** Sans départ connu, on est plus exigeant : rien ne confirme le parcours. */
const NEAR_LINE = 45
/** écart toléré (s) entre le départ annoncé et celui de l'horaire compilé */
const SLACK = 60
const DAY = 86_400

export interface Foot {
  s: number
  off: number
  /** distance corrigée du cap et de l'avancement attendu : sert à choisir, pas à afficher */
  score: number
}

/**
 * Point du tracé où se trouve le bus. Un tracé repasse souvent dans la même rue, dans l'autre sens ou après une boucle : le cap, puis
 * l'abscisse attendue, départagent. `bearing` en degrés (NaN : inconnu), `expect` en m (NaN : inconnue), recherche entre `from` et `to`.
 */
export function project(p: Path, x: number, y: number, bearing: number, expect = NaN, from = -Infinity, to = Infinity): Foot {
  const { points: P, s: S } = p
  const n = S.length
  const hx = Math.sin((bearing * Math.PI) / 180)
  const hy = Math.cos((bearing * Math.PI) / 180)
  const best: Foot = { s: 0, off: Infinity, score: Infinity }
  let i = 0
  if (from > S[0]) {
    let hi = n - 2
    while (i < hi) {
      const m = (i + hi + 1) >> 1
      if (S[m] <= from) i = m
      else hi = m - 1
    }
  }
  for (; i < n - 1 && S[i] <= to; i++) {
    const ax = P[3 * i]
    const ay = P[3 * i + 1]
    const dx = P[3 * i + 3] - ax
    const dy = P[3 * i + 4] - ay
    const l2 = dx * dx + dy * dy
    if (!l2) continue
    const f = Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / l2))
    const ex = ax + dx * f - x
    const ey = ay + dy * f - y
    const d2 = ex * ex + ey * ey
    if (d2 >= best.score * best.score) continue
    const off = Math.sqrt(d2)
    const s = S[i] + (S[i + 1] - S[i]) * f
    let score = off
    if (bearing === bearing) {
      const cos = (dx * hx + dy * hy) / Math.sqrt(l2)
      score += cos < -0.2 ? 60 : 12 * (1 - cos)
    }
    if (expect === expect) score += Math.min(40, Math.abs(s - expect) * 0.02)
    if (score < best.score) {
      best.s = s
      best.off = off
      best.score = score
    }
  }
  return best
}

/** Abscisse prévue par l'horaire à l'instant t (ms epoch). */
export function planned(r: Run, t: number): number {
  const { arr, dep, s } = r
  const x = (t - r.start) / 1000
  const n = arr.length
  if (!n) return NaN
  let i = 0
  while (i < n - 1 && arr[i + 1] <= x) i++
  if (i === n - 1 || x <= dep[i]) return s[i]
  return s[i] + (s[i + 1] - s[i]) * ((x - dep[i]) / (arr[i + 1] - dep[i] || 1))
}

/** Retard (s, négatif : avance) d'un bus vu en `s` à l'instant t ; NaN sans horaire. À un arrêt, seule l'heure de départ est un retard. */
export function lateness(r: Run, s: number, t: number): number {
  const { arr, dep, s: S } = r
  const n = arr.length
  if (!n) return NaN
  const x = (t - r.start) / 1000
  let i = 0
  while (i < n - 1 && S[i + 1] <= s) i++
  const slack = (a: number, d: number) => (x > d ? x - d : x < a ? x - a : 0)
  // Au terminus de départ, attendre l'heure n'est pas être en avance
  if (i === 0 && s - S[0] < 40) return Math.max(0, x - dep[0])
  if (s - S[i] < 15) return slack(arr[i], dep[i])
  if (i === n - 1) return x - arr[i]
  if (S[i + 1] - s < 15) return slack(arr[i + 1], dep[i + 1])
  return x - (dep[i] + ((s - S[i]) / (S[i + 1] - S[i] || 1)) * (arr[i + 1] - dep[i]))
}

/** Progression moyenne (m/s), arrêts compris, sur les 500 m qui suivent ; NaN sans horaire. */
export function pace(r: Run, s: number): number {
  const { arr, dep, s: S } = r
  const n = arr.length
  let i = 0
  while (i < n - 2 && S[i + 1] <= s) i++
  let j = i + 1
  while (j < n - 1 && S[j] - s < 500) j++
  return n > 1 && j > i ? (S[j] - S[i]) / Math.max(1, arr[j] - dep[i]) : NaN
}

/** Rattachement encore valable : un bus déjà sur un tracé y reste un peu au-delà du seuil d'entrée, sinon il clignoterait à la limite. */
const KEEP = 1.3
/** part du score due à un cap contraire au tracé (voir project) */
const WRONG_WAY = 30

/**
 * Rattache un bus : ligne, départ et jour de service d'abord ; la position et le cap choisissent entre les deux sens. À défaut, le
 * parcours de la ligne le plus proche. Sinon le bus reste au sol, à l'endroit reçu. `bearing` en degrés, NaN si inconnu. `was` :
 * rattachement précédent du même véhicule, `elapsed` secondes plus tôt.
 */
export function match(tt: Schedule, v: Vehicle, x: number, y: number, bearing: number, was: Match | null, elapsed: number): Match {
  const key = `${v.trip.line} ${v.trip.id} ${v.trip.start} ${v.trip.day}`
  if (was?.run && was.key === key) {
    // Même trajet : le bus n'a pu qu'avancer, à l'imprécision du GPS près
    const f = project(tt.path(was.run.path), x, y, bearing, was.s + elapsed * 6, was.s - 120, was.s + 300 + elapsed * 25)
    if (f.off <= KEEP * (was.kind === 'trip' ? NEAR_TRIP : NEAR_LINE) && f.score - f.off < WRONG_WAY) return { ...was, s: f.s, off: f.off }
  }
  const line = tt.stmLine(v.trip.line)
  const best: Match = { kind: 'ground', key, line, run: null, s: 0, off: 0, lost: null }
  let score = Infinity
  const keep = (kind: Kind, run: Run, f: Foot, max: number, malus = 0) => {
    if (f.off > max || f.score + malus >= score) return
    score = f.score + malus
    best.kind = kind
    best.run = run
    best.s = f.s
    best.off = f.off
  }
  const t = v.time * 1000
  let first = 0
  let only: Run | null = null
  let n = 0
  const { start, day } = v.trip
  if (start >= 0 && day >= 0) {
    let ids = tt.departures(line, day, start, SLACK)
    // Après minuit : « 25:10 » la veille et « 01:10 » le jour même désignent le même départ
    if (!ids.length) ids = start < DAY ? tt.departures(line, day - 1, start + DAY, SLACK) : tt.departures(line, day + 1, start - DAY, SLACK)
    for (const id of ids) {
      const run = tt.run(id, t)
      if (!run) continue
      // Le premier est le plus proche de l'heure annoncée : un départ voisin ne l'emporte que s'il colle bien mieux à la position
      first ||= run.start
      only = n++ ? null : run
      keep('trip', run, project(tt.path(run.path), x, y, bearing, planned(run, t)), NEAR_TRIP, Math.abs(run.start - first) / 2000)
    }
  }
  if (!best.run && bearing === bearing) {
    // Sans cap, rien ne dit le sens : on ne devine pas
    for (const run of tt.runs(line)) {
      const f = project(tt.path(run.path), x, y, bearing)
      if (f.score - f.off < WRONG_WAY) keep('line', run, f, NEAR_LINE)
    }
  }
  if (!best.run) best.lost = was?.key === key ? (was.run ?? was.lost) : only
  return best
}
