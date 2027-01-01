/** Nombre de points gardés par trace. */
const KEEP = 24

/**
 * Chemin d'un bus sans tracé connu (détour, ligne spéciale) : les positions reçues, reliées au sol. Même forme que `Way`
 * (layers/transit/path.ts), pour être dessiné comme les autres. Les abscisses ne reculent jamais : la trace peut oublier son début.
 */
export class Trace {
  n = 0
  readonly P = new Float32Array(KEEP * 3)
  readonly S = new Float32Array(KEEP)
  readonly y = new Float32Array(KEEP)
  readonly under = new Uint8Array(KEEP)

  constructor(private ground: (x: number, y: number) => number) {}

  /** Ajoute une position si le bus a vraiment bougé. Renvoie l'abscisse du bout. */
  add(x: number, y: number, bearing: number): number {
    if (!this.n) {
      // Deux points suffisent à donner un sens au bus dès son apparition
      const a = ((bearing === bearing ? bearing : 0) * Math.PI) / 180
      this.push(x - Math.sin(a) * 15, y - Math.cos(a) * 15, 0)
      this.push(x, y, 15)
      return 15
    }
    const i = this.n - 1
    const d = Math.hypot(x - this.P[3 * i], y - this.P[3 * i + 1])
    if (d > 12) this.push(x, y, this.S[i] + d)
    return this.S[this.n - 1]
  }
  private push(x: number, y: number, s: number) {
    if (this.n === KEEP) {
      const h = KEEP / 2
      this.P.copyWithin(0, 3 * h)
      this.S.copyWithin(0, h)
      this.y.copyWithin(0, h)
      this.n = h
    }
    const i = this.n++
    const z = this.ground(x, y)
    this.P[3 * i] = x
    this.P[3 * i + 1] = y
    this.P[3 * i + 2] = this.y[i] = z
    this.S[i] = s
  }
}
