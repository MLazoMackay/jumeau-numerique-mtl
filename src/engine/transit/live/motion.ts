/**
 * Mouvement des bus entre deux positions reçues. Une position arrive toutes les 15 à 45 s, déjà vieille de quelques secondes : le bus
 * vise l'endroit où il est sans doute rendu, en suivant son tracé à une vitesse de bus. En avance sur la réalité, il ralentit ou attend ;
 * il ne recule jamais. Un écart trop grand pour être rattrapé se règle par un fondu, jamais par un bond.
 * Colonnes réutilisées : aucune allocation par image.
 */

/** accélération et freinage, m/s² */
const ACCEL = 1.3
const BRAKE = 2.2
/** constante de temps (s) du rattrapage */
const CATCH = 6
/** au plus, le bus avance comme pendant HORIZON s au-delà de la dernière position ; puis il s'arrête là */
export const HORIZON = 30
/** sans nouvelle depuis ce temps (s), le bus s'efface */
export const LOST = 120
/** durée d'un fondu, s */
const FADE = 0.6
/** écarts (m) au-delà desquels on ne rattrape plus : il faudrait rouler trop vite, ou attendre plus d'une minute */
const AHEAD = 450
const BEHIND = -350

export class Motion {
  /** 1 : rang occupé */
  used: Uint8Array
  /** tracé et abscisse affichés */
  path: Uint32Array
  s: Float64Array
  v: Float32Array
  /** opacité, et son but : 1 présent, 0 à effacer */
  fade: Float32Array
  private show: Uint8Array
  /** dernière position reçue : abscisse, heure (s), allure moyenne, pointe permise */
  private at: Float64Array
  private time: Float64Array
  private pace: Float32Array
  private top: Float32Array
  /** fin du tracé, m */
  private end: Float64Array
  /** tracé et abscisse à prendre une fois effacé */
  private swap: Uint8Array
  private toPath: Uint32Array
  size = 0

  constructor(cap = 1024) {
    this.used = new Uint8Array(cap)
    this.show = new Uint8Array(cap)
    this.swap = new Uint8Array(cap)
    this.path = new Uint32Array(cap)
    this.toPath = new Uint32Array(cap)
    this.v = new Float32Array(cap)
    this.fade = new Float32Array(cap)
    this.pace = new Float32Array(cap)
    this.top = new Float32Array(cap)
    this.s = new Float64Array(cap)
    this.at = new Float64Array(cap)
    this.time = new Float64Array(cap)
    this.end = new Float64Array(cap)
  }

  /** Premier rang libre. */
  add(): number {
    let i = 0
    while (i < this.size && this.used[i]) i++
    if (i === this.used.length) this.grow()
    if (i === this.size) this.size++
    this.used[i] = 1
    this.show[i] = this.swap[i] = 0
    this.fade[i] = this.v[i] = this.pace[i] = 0
    this.path[i] = 0xffffffff
    return i
  }
  private grow() {
    const o = this as unknown as Record<string, unknown>
    for (const k of Object.keys(o)) {
      const a = o[k]
      if (!ArrayBuffer.isView(a)) continue
      const b = new (a.constructor as new (n: number) => Uint8Array)((a as Uint8Array).length * 2)
      b.set(a as Uint8Array)
      o[k] = b
    }
  }

  /** Là où le bus est sans doute rendu : il avance de moins en moins à mesure que la position vieillit. */
  target(i: number, now: number): number {
    const age = Math.max(0, now - this.time[i])
    return Math.min(this.end[i], this.at[i] + this.pace[i] * HORIZON * (1 - Math.exp(-age / HORIZON)))
  }

  /**
   * Nouvelle position : abscisse `s` sur `path` à l'heure `time`. `pace` : allure moyenne attendue (m/s), arrêts compris ; `top` : pointe
   * permise. `snap` : se placer tout de suite (bus invisible).
   */
  fix(i: number, path: number, s: number, time: number, pace: number, top: number, end: number, now: number, snap = false) {
    this.at[i] = s
    this.time[i] = time
    this.pace[i] = pace
    this.top[i] = top
    this.end[i] = end
    if (now - time > LOST) return
    const gap = this.target(i, now) - this.s[i]
    if (snap || this.path[i] === 0xffffffff || this.fade[i] === 0) this.place(i, path, now)
    else if (path !== this.path[i] || gap > AHEAD || gap < BEHIND) {
      this.toPath[i] = path
      this.swap[i] = 1
    } else this.swap[i] = 0
    this.show[i] = 1
  }
  /** Efface un bus qui n'est plus en service. */
  drop(i: number) {
    this.show[i] = 0
  }
  private place(i: number, path: number, now: number) {
    this.path[i] = path
    this.s[i] = this.target(i, now)
    this.v[i] = 0
    this.swap[i] = 0
  }

  /** Avance tous les bus de `dt` s jusqu'à l'instant `now` (s). Un bus effacé faute de nouvelles libère son rang. */
  step(now: number, dt: number) {
    for (let i = 0; i < this.size; i++) {
      if (!this.used[i]) continue
      if (now - this.time[i] > LOST) this.show[i] = 0
      const up = this.show[i] && !this.swap[i]
      const f = this.fade[i] + (up ? dt : -dt) / FADE
      this.fade[i] = f < 0 ? 0 : f > 1 ? 1 : f
      if (this.fade[i] === 0 && !up) {
        if (this.swap[i] && this.show[i]) this.place(i, this.toPath[i], now)
        else {
          this.used[i] = 0
          while (this.size > 0 && !this.used[this.size - 1]) this.size--
        }
        continue
      }
      // pendant un fondu de remplacement, la cible appartient déjà au nouveau tracé : le bus roule sur sa lancée
      if (this.swap[i]) {
        this.s[i] += this.v[i] * dt
        continue
      }
      for (let left = dt; left > 0; left -= 0.1) this.drive(i, now, left < 0.1 ? left : 0.1)
    }
  }
  /** Reprise après une pause (onglet caché, heure déplacée) : personne ne regardait, chaque bus reprend là où il est rendu. */
  resume(now: number) {
    for (let i = 0; i < this.size; i++) {
      if (!this.used[i]) continue
      if (now - this.time[i] > LOST) this.used[i] = 0
      else {
        this.place(i, this.swap[i] ? this.toPath[i] : this.path[i], now)
        this.fade[i] = this.show[i] = 1
      }
    }
    while (this.size > 0 && !this.used[this.size - 1]) this.size--
  }

  private drive(i: number, now: number, dt: number) {
    const age = now - this.time[i]
    const gap = this.target(i, now) - this.s[i]
    const rate = age > 0 ? this.pace[i] * Math.exp(-age / HORIZON) : this.pace[i]
    let want = rate + gap / CATCH
    // à moins d'une longueur, sans élan : on s'arrête plutôt que de ramper
    if (want < 0 || (gap < 4 && rate < 0.6)) want = 0
    if (want > this.top[i]) want = this.top[i]
    const v = this.v[i]
    const a = want - v
    this.v[i] = v + Math.max(-BRAKE * dt, Math.min(ACCEL * dt, a))
    this.s[i] = Math.min(Math.max(this.end[i], this.s[i]), this.s[i] + this.v[i] * dt)
  }
}
