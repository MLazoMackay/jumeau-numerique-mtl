/** Arrondissement ou ville sous un point, à partir de limites.json. */
export interface LimitesFile {
  noms: string[]
  agglo: number[]
  /** [index du nom, x0, y0, x1, y1, ...] ; les arrondissements précèdent les villes */
  anneaux: number[][]
}
export class Limites {
  private rings: { name: number; p: Int32Array; x0: number; y0: number; x1: number; y1: number }[]
  constructor(private f: LimitesFile) {
    this.rings = f.anneaux.map((r) => {
      const p = Int32Array.from(r.slice(1))
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
      for (let i = 0; i < p.length; i += 2) {
        x0 = Math.min(x0, p[i]); x1 = Math.max(x1, p[i])
        y0 = Math.min(y0, p[i + 1]); y1 = Math.max(y1, p[i + 1])
      }
      return { name: r[0], p, x0, y0, x1, y1 }
    })
  }
  /** Nom du premier polygone qui contient le point local (est, nord), ou '' */
  at(x: number, y: number) {
    for (const r of this.rings) {
      if (x < r.x0 || x > r.x1 || y < r.y0 || y > r.y1) continue
      const p = r.p
      let inside = false
      for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2)
        if (p[i + 1] > y !== p[j + 1] > y && x < ((p[j] - p[i]) * (y - p[i + 1])) / (p[j + 1] - p[i + 1]) + p[i]) inside = !inside
      if (inside) return this.f.noms[r.name]
    }
    return ''
  }
}
