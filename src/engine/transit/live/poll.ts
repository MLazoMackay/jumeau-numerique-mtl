import type { Answer, Endpoint, Read } from './read'

/** Attente la plus longue entre deux essais, ms. */
const SLOWEST = 60_000

/**
 * Consultation régulière d'une adresse du relais, menée par les images du moteur : onglet caché, plus d'images, donc plus de demandes.
 * `every` est la durée pendant laquelle le relais ressert la même copie : on revient juste après.
 */
export class Poll<K extends Endpoint> {
  last: Answer<K> | null = null
  /** heure de réception, ms */
  got = 0
  /** échecs et copies répétées de suite */
  fails = 0
  /** vrai si la dernière demande a échoué */
  down = false
  private next = 0
  private busy = false

  constructor(private kind: K, private every: number, private base: string, private read: Read, private onAnswer: (a: Answer<K>) => void, private clock: () => number = Date.now) {}

  /** À appeler à chaque image tant que la donnée est utile. */
  tick() {
    const now = this.clock()
    // Horloge reculée : ne pas attendre des heures
    if (this.next > now + SLOWEST + this.every) this.next = 0
    if (this.busy || now < this.next) return
    this.busy = true
    this.read(this.kind, `${this.base}/${this.kind}`).then(
      (a) => {
        this.down = false
        const again = a.recu === this.last?.recu
        this.fails = again ? this.fails + 1 : 0
        if (!again) {
          this.last = a
          this.onAnswer(a)
        }
        // Lue après onAnswer, qui peut corriger l'horloge. Une nouvelle copie sera prête `every` ms après celle-ci
        const t = this.clock()
        if (!again) this.got = t
        this.next = again ? t + this.wait() : Math.max(t + this.every / 3, Math.min(t, a.recu) + this.every + 1000)
      },
      (e: Error) => {
        if (!this.down) console.warn(`Relais /${this.kind} :`, e.message)
        this.down = true
        this.fails++
        this.next = this.clock() + this.wait()
      },
    ).finally(() => (this.busy = false))
  }
  /** 5, 10, 20, 40, puis 60 s pour les positions. */
  private wait() {
    return Math.min(SLOWEST, (this.every / 3) * 2 ** Math.min(8, this.fails - 1))
  }
  /** Redemande dès la prochaine image, si la dernière réponse a plus de `age` ms. */
  hurry(age = 0) {
    if (this.clock() - this.got > age) this.next = Math.min(this.next, this.clock())
  }
}
