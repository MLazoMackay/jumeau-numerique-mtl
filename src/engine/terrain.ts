import { fetchTile } from './tiles/codec'

/** Relief grossier (40 m) pour la caméra et les étiquettes. Les tuiles portent leur propre altitude fine. */
export class Terrain {
  private z?: Int16Array
  private m = { x0: 0, y0: 0, step: 40, w: 0, h: 0, scale: 0.1 }
  async load(dataUrl: string) {
    const d = await fetchTile<typeof this.m>(`${dataUrl}/terrain/height.bin`)
    this.m = d.meta
    this.z = d.arrays.z as Int16Array
  }
  /** altitude (m) en coordonnées locales est, nord */
  at = (lx: number, ly: number) => {
    if (!this.z) return 0
    const { x0, y0, step, w, h, scale } = this.m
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
