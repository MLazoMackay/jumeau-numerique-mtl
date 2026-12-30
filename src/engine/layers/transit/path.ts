import type { Path } from '../../transit/types'

/** Pente maximale (m/m) à laquelle une rame souterraine rejoint la surface après un portail. */
const CLIMB = 0.35
/** hauteur du dessin au-dessus du sol pour ce qui roule en tunnel, m */
const LIFT = 0.5

/** Tracé prêt à dessiner : altitude affichée (les tunnels sont ramenés à la surface) et passage en souterrain. */
export interface Way {
  n: number
  /** x est, y nord, z altitude, entrelacés (tableau de l'horaire, lu seulement) */
  P: Float32Array
  S: Float32Array
  /** altitude affichée */
  y: Float32Array
  /** 1 = souterrain */
  under: Uint8Array
}

/** `surface` : ramène les tunnels au niveau du sol (métro, REM, trains) ; sinon le véhicule disparaît dans le tunnel (bus). */
export function makeWay(p: Path, ground: (x: number, y: number) => number, surface: boolean): Way {
  const n = p.s.length
  const y = new Float32Array(n)
  const under = new Uint8Array(n)
  for (let i = 0; i < n; i++) {
    y[i] = p.points[3 * i + 2]
    if (surface && p.level[i] === 2) under[i] = 1
  }
  if (surface) {
    // Distance au portail le plus proche, dans les deux sens, pour monter en pente douce jusqu'à la surface
    const d = new Float32Array(n).fill(Infinity)
    for (let i = 1; i < n; i++) d[i] = under[i] ? d[i - 1] + p.s[i] - p.s[i - 1] : 0
    for (let i = n - 2; i >= 0; i--) d[i] = under[i] ? Math.min(d[i], d[i + 1] + p.s[i + 1] - p.s[i]) : 0
    for (let i = 0; i < n; i++) {
      if (!under[i]) continue
      const top = ground(p.points[3 * i], p.points[3 * i + 1]) + LIFT
      const z = y[i]
      y[i] = z + Math.sign(top - z) * Math.min(Math.abs(top - z), d[i] * CLIMB)
    }
  }
  return { n, P: p.points, S: p.s, y, under }
}

/** Point courant, en repère three.js. Réutilisé d'un appel à l'autre. */
export class Cursor {
  x = 0
  y = 0
  z = 0
  under = 0
  private i = 0
  private w!: Way

  /** Se place sur un tracé, près de l'abscisse s. */
  open(w: Way, s: number) {
    this.w = w
    let lo = 0
    let hi = w.n - 2
    while (lo < hi) {
      const m = (lo + hi + 1) >> 1
      if (w.S[m] <= s) lo = m
      else hi = m - 1
    }
    this.i = lo
    return this.to(s)
  }
  /** Avance ou recule jusqu'à s. Prolonge le tracé en ligne droite au-delà de ses bouts. */
  to(s: number) {
    const { S, P, y, n, under } = this.w
    let i = this.i
    while (i > 0 && S[i] > s) i--
    while (i < n - 2 && S[i + 1] < s) i++
    this.i = i
    const f = (s - S[i]) / (S[i + 1] - S[i] || 1)
    const k = 3 * i
    this.x = P[k] + (P[k + 3] - P[k]) * f
    this.z = -(P[k + 1] + (P[k + 4] - P[k + 1]) * f)
    this.y = y[i] + (y[i + 1] - y[i]) * Math.min(1, Math.max(0, f))
    this.under = under[f > 0.5 ? i + 1 : i]
    return this
  }
}
