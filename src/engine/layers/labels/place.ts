/** Outils purs du placement : grille d'occupation à l'écran et marche le long d'un tracé. */

/** Grille d'occupation : cases de 6 px, remise à zéro à chaque passe, aucune allocation. */
export class ScreenGrid {
  static readonly CELL = 6
  private w = 0
  private h = 0
  private bits = new Uint8Array(0)
  reset(width: number, height: number) {
    this.w = Math.ceil(width / ScreenGrid.CELL)
    this.h = Math.ceil(height / ScreenGrid.CELL)
    if (this.bits.length < this.w * this.h) this.bits = new Uint8Array(this.w * this.h)
    else this.bits.fill(0)
  }
  /** vrai si le rectangle (px) ne touche aucune case occupée ; le hors-écran est libre */
  free(x0: number, y0: number, x1: number, y1: number) {
    const c = ScreenGrid.CELL
    const i0 = Math.max(0, Math.floor(x0 / c))
    const i1 = Math.min(this.w - 1, Math.floor(x1 / c))
    const j1 = Math.min(this.h - 1, Math.floor(y1 / c))
    for (let j = Math.max(0, Math.floor(y0 / c)); j <= j1; j++) for (let i = i0; i <= i1; i++) if (this.bits[j * this.w + i]) return false
    return true
  }
  fill(x0: number, y0: number, x1: number, y1: number) {
    const c = ScreenGrid.CELL
    const i0 = Math.max(0, Math.floor(x0 / c))
    const i1 = Math.min(this.w - 1, Math.floor(x1 / c))
    const j1 = Math.min(this.h - 1, Math.floor(y1 / c))
    for (let j = Math.max(0, Math.floor(y0 / c)); j <= j1; j++) for (let i = i0; i <= i1; i++) this.bits[j * this.w + i] = 1
  }
}

/** Curseur sur un tracé : `to(s)` place x, y, z à l'abscisse s. Rapide quand s varie peu ; prolonge les bouts en ligne droite. */
export class Walker {
  x = 0
  y = 0
  z = 0
  private k = 0
  private a = 0
  private b = 0
  private pts!: Float32Array
  private arc!: Float32Array
  open(pts: Float32Array, arc: Float32Array, a: number, b: number) {
    this.pts = pts
    this.arc = arc
    this.a = a
    this.b = b
    this.k = (a + b) >> 1
  }
  to(s: number) {
    const { arc, pts } = this
    let k = this.k
    while (k < this.b - 2 && arc[k + 1] < s) k++
    while (k > this.a && arc[k] > s) k--
    this.k = k
    const t = (s - arc[k]) / (arc[k + 1] - arc[k] || 1)
    const o = k * 3
    this.x = pts[o] + (pts[o + 3] - pts[o]) * t
    this.y = pts[o + 1] + (pts[o + 4] - pts[o + 1]) * Math.max(0, Math.min(1, t))
    this.z = pts[o + 2] + (pts[o + 5] - pts[o + 2]) * t
  }
}

/** Compense en partie l'écrasement de la perspective : `c` = composante de l'axe du texte le long du regard. */
export const unsquash = (c: number) => Math.max(0.25, Math.sqrt(Math.max(0, 1 - c * c))) ** -0.7

/**
 * Sens de lecture d'un nom de rue : `right` = composante du tracé vers la droite de l'écran, `up` = vers le haut.
 * Renvoie vrai s'il faut lire du bout vers le début. `was` (-1 inconnu, 0, 1) évite les bascules près de la verticale.
 */
export function flipped(right: number, up: number, was = -1) {
  if (was >= 0 && Math.abs(right) < 0.16) return was === 1
  if (Math.abs(right) < 0.04) return up < 0
  return right < 0
}
