import { fetchTile } from './tiles/codec'

/** Grille du relief : sommets espacés de `step` mètres, rangées du sud au nord, altitudes en unités de `scale` mètre. */
export interface Grid {
  x0: number
  y0: number
  step: number
  w: number
  h: number
  scale: number
}

/** Relief grossier (40 m) pour la caméra, le transport et l'ombrage des collines. Les tuiles portent leur propre altitude fine. */
export class Terrain {
  /** absente tant que le relief n'est pas lu, ou s'il est indisponible */
  z?: Int16Array
  grid: Grid = { x0: 0, y0: 0, step: 40, w: 0, h: 0, scale: 0.1 }
  async load(dataUrl: string) {
    const d = await fetchTile<Grid>(`${dataUrl}/terrain/height.bin`)
    this.grid = d.meta
    this.z = d.arrays.z as Int16Array
  }
  /** altitude (m) en coordonnées locales est, nord */
  at = (lx: number, ly: number) => {
    if (!this.z) return 0
    const { x0, y0, step, w, h, scale } = this.grid
    const c = Math.min(w - 1.001, Math.max(0, (lx - x0) / step))
    const r = Math.min(h - 1.001, Math.max(0, (ly - y0) / step))
    const i = c | 0
    const j = r | 0
    const u = c - i
    const v = r - j
    const z = this.z
    const k = j * w + i
    return ((z[k] * (1 - u) + z[k + 1] * u) * (1 - v) + (z[k + w] * (1 - u) + z[k + w + 1] * u) * v) * scale
  }
}
