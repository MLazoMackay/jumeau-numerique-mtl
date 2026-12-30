import type { TransitMode } from '../../../state/store'
import type { Timetable } from '../../transit/Timetable'
import type { Way } from './path'

/** Le tracé dépasse le terminus d'une demi-rame et un peu plus. Au-delà de cette marge, il continue vraiment, vers un arrêt hors de la carte. */
const TAIL = 250
/** Deux lignes partagent un repère si leurs axes passent à moins de cette distance (m) de lui. */
const SAME = 14
/** Un croisement plus loin que cela des quais n'est pas la station : chaque ligne garde son repère. */
const CROSS = 75
const RAIL: TransitMode[] = ['metro', 'rem', 'train']

/** Repère d'une station : au centre des voies, là où les rames s'arrêtent. Une correspondance en a plusieurs si ses lignes ne se touchent pas. */
export interface Spot {
  /** rang dans Timetable.stations */
  station: number
  /** métro : ses lignes ; REM et trains : toutes celles du mode à cette station */
  lines: number[]
  modes: TransitMode[]
  x: number
  y: number
}

interface Foot { d: number; x: number; y: number; s: number; nx: number; ny: number }
/** Point du tracé le plus proche, en plan, et normale à la voie. */
export function foot(w: Way, x: number, y: number): Foot {
  const { P, S, n } = w
  let best: Foot = { d: Infinity, x, y, s: 0, nx: 0, ny: 0 }
  for (let i = 0; i < n - 1; i++) {
    const ax = P[3 * i]
    const ay = P[3 * i + 1]
    const dx = P[3 * i + 3] - ax
    const dy = P[3 * i + 4] - ay
    const l2 = dx * dx + dy * dy
    if (!l2) continue
    const f = Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / l2))
    const d = Math.hypot(ax + dx * f - x, ay + dy * f - y)
    if (d < best.d) best = { d, x: ax + dx * f, y: ay + dy * f, s: S[i] + (S[i + 1] - S[i]) * f, nx: -dy / Math.sqrt(l2), ny: dx / Math.sqrt(l2) }
  }
  return best
}

type Ways = (path: number) => Way
const atEnd = (w: Way, f: Foot) => f.s < 1 || f.s > w.S[w.n - 1] - 1

interface Axis { mode: TransitMode; lines: number[]; x: number; y: number; tx: number; ty: number }

/** Voies d'une ligne qui passent au droit d'un point. */
const feet = (tt: Timetable, way: Ways, mode: TransitMode, lines: number[], x: number, y: number) =>
  tt.tracks(mode).filter((i) => mode !== 'metro' || lines.includes(tt.path(i).line)).flatMap((i) => {
    const f = foot(way(i), x, y)
    return f.d > 30 || atEnd(way(i), f) ? [] : [f]
  })

/** Milieu des voies d'une ligne au droit de (x, y), en travers de la direction (tx, ty). */
function centre(tt: Timetable, way: Ways, mode: TransitMode, lines: number[], x: number, y: number, tx: number, ty: number): Axis {
  const off = feet(tt, way, mode, lines, x, y).map((f) => (f.x - x) * ty - (f.y - y) * tx)
  const m = off.length ? (Math.min(...off) + Math.max(...off)) / 2 : 0
  return { mode, lines, x: x + ty * m, y: y - tx * m, tx, ty }
}

/** Croisement de deux axes, ou rien s'ils sont presque parallèles. `k` : distance le long du premier. */
function cross(a: Axis, b: Axis) {
  const det = a.tx * b.ty - a.ty * b.tx
  if (Math.abs(det) < 0.3) return undefined
  const k = ((b.x - a.x) * b.ty - (b.y - a.y) * b.tx) / det
  return { k, x: a.x + a.tx * k, y: a.y + a.ty * k }
}

/** Axe d'une ligne à une station : milieu de ses voies au droit du milieu des quais. */
function axis(tt: Timetable, way: Ways, mode: TransitMode, lines: number[], stops: { x: number; y: number; heading: number }[]): Axis {
  let x = 0, y = 0, c = 0, s = 0
  for (const p of stops) {
    x += p.x / stops.length
    y += p.y / stops.length
    c += Math.cos(2 * p.heading)
    s += Math.sin(2 * p.heading)
  }
  // Les deux sens d'une voie comptent pour la même direction : moyenne sur l'angle double
  const h = Math.atan2(s, c) / 2
  return centre(tt, way, mode, lines, x, y, Math.sin(h), Math.cos(h))
}
const across = (a: Axis, x: number, y: number) => Math.abs((x - a.x) * a.ty - (y - a.y) * a.tx)

/** Repères de toutes les stations. */
export function stationSpots(tt: Timetable, way: Ways): Spot[] {
  const stops = tt.platforms()
  return tt.stations.flatMap((st, station) => {
    const here = stops.filter((p) => p.station === station)
    const axes: Axis[] = []
    for (const mode of RAIL.filter((m) => st.modes.includes(m))) {
      const all = st.lines.filter((l) => tt.lines[l].mode === mode)
      for (const lines of mode === 'metro' ? all.map((l) => [l]) : [all]) {
        const p = here.filter((q) => lines.includes(q.line))
        if (p.length) axes.push(axis(tt, way, mode, lines, p))
      }
    }
    const out: (Spot & { axes: Axis[] })[] = []
    for (const a of axes) {
      const join = out.find((o) => {
        const b = o.axes[0]
        let c = o.axes.length > 1 ? undefined : cross(a, b)
        if (!c || Math.abs(c.k) > CROSS || Math.hypot(c.x - b.x, c.y - b.y) > CROSS) return across(a, o.x, o.y) < SAME && Math.hypot(a.x - o.x, a.y - o.y) < CROSS
        // Les voies tournent entre les quais et le croisement : on relève les deux axes sur place
        for (let i = 0; i < 3 && c; i++) {
          o.x = c.x
          o.y = c.y
          const [p, q] = [a, b].map((l) => {
            const f = feet(tt, way, l.mode, l.lines, o.x, o.y).sort((u, v) => u.d - v.d)[0]
            return f ? centre(tt, way, l.mode, l.lines, o.x, o.y, f.ny, -f.nx) : l
          })
          c = cross(p, q)
        }
        return true
      })
      if (!join) {
        out.push({ station, lines: [...a.lines], modes: [a.mode], x: a.x, y: a.y, axes: [a] })
        continue
      }
      join.lines.push(...a.lines)
      if (!join.modes.includes(a.mode)) join.modes.push(a.mode)
      join.axes.push(a)
    }
    if (!out.length) return [{ station, lines: st.lines, modes: st.modes, x: st.x, y: st.y }]
    return out.map(({ axes: _, ...o }) => o)
  })
}

/** Vrai si une autre voie prolonge ce bout : on avance de 30 m dans l'axe et on regarde s'il y a un tracé. */
function goesOn(tt: Timetable, path: number, way: Ways, end: boolean) {
  const { P, n } = way(path)
  const i = end ? n - 1 : 0
  let j = i
  const back = end ? -1 : 1
  while (j + back >= 0 && j + back < n && Math.hypot(P[3 * j] - P[3 * i], P[3 * j + 1] - P[3 * i + 1]) < 20) j += back
  const l = Math.hypot(P[3 * i] - P[3 * j], P[3 * i + 1] - P[3 * j + 1]) || 1
  const x = P[3 * i] + ((P[3 * i] - P[3 * j]) / l) * 30
  const y = P[3 * i + 1] + ((P[3 * i + 1] - P[3 * j + 1]) / l) * 30
  const { mode, line } = tt.path(path)
  return tt.tracks(mode).some((k) => k !== path && (mode !== 'metro' || tt.path(k).line === line) && foot(way(k), x, y).d < 15)
}

/** Tracé à dessiner : au terminus, il s'arrête exactement au repère au lieu de suivre la voie d'arrière-gare. */
export function trimWay(tt: Timetable, path: number, way: Ways, spots: Spot[]): Way {
  const w = way(path)
  const { line, mode } = tt.path(path)
  const { n, P, S, y, under } = w
  const served = spots.flatMap((t) => {
    if (!t.modes.includes(mode) || (mode === 'metro' && !t.lines.includes(line))) return []
    const f = foot(w, t.x, t.y)
    return f.d < 30 ? [{ s: f.s, x: t.x, y: t.y }] : []
  }).sort((a, b) => a.s - b.s)
  const first = served[0]
  const last = served[served.length - 1]
  const a = first && first.s < TAIL && !goesOn(tt, path, way, false) ? first : undefined
  const b = last && S[n - 1] - last.s < TAIL && !goesOn(tt, path, way, true) ? last : undefined
  if (!a && !b) return w
  const out: number[][] = []
  const stop = (t: { s: number; x: number; y: number }) => {
    let i = 0
    while (i < n - 2 && S[i + 1] < t.s) i++
    out.push([t.x, t.y, y[i] + (y[i + 1] - y[i]) * ((t.s - S[i]) / (S[i + 1] - S[i] || 1)), t.s, under[i]])
  }
  // Les deux voies rejoignent le repère sur les 40 derniers mètres, sans coude
  const NEAR = 40
  if (a) stop(a)
  for (let i = 0; i < n; i++) if ((!a || S[i] > a.s + NEAR) && (!b || S[i] < b.s - NEAR)) out.push([P[3 * i], P[3 * i + 1], y[i], S[i], under[i]])
  if (b && b !== a) stop(b)
  if (out.length < 2) out.length = 0
  return {
    n: out.length,
    P: Float32Array.from(out.flatMap((p) => [p[0], p[1], p[2]])),
    S: Float32Array.from(out, (p) => p[3]),
    y: Float32Array.from(out, (p) => p[2]),
    under: Uint8Array.from(out, (p) => p[4]),
  }
}
