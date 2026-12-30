import type { TileData } from './codec'

/** Message du rejet d'une demande retirée de la file. */
export const ANNULE = 'annulé'

interface Job {
  id: number
  url: string
  priority: number
  /** rang du travailleur qui la traite */
  worker?: number
  resolve: (d: TileData) => void
  reject: (e: Error) => void
}

/** File de téléchargement partagée par toutes les couches : la tuile la plus prioritaire (valeur la plus basse) part en premier. */
export class TileLoader {
  private workers: Worker[] = []
  private load: number[] = []
  private queue = new Map<number, Job>()
  private active = new Map<number, Job>()
  private seq = 0
  private over = false
  constructor(
    count = Math.min(4, Math.max(2, (navigator.hardwareConcurrency || 4) - 2)),
    private perWorker = 12,
  ) {
    for (let i = 0; i < count; i++) {
      this.start(i)
      this.load.push(0)
    }
  }
  private start(i: number) {
    const w = (this.workers[i] = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' }))
    w.onmessage = (e: MessageEvent<{ id: number; data?: TileData; error?: string }>) => this.done(i, e.data)
    // Script non livré, faute de réseau : ce travailleur ne répondra jamais, un autre reprend ses demandes
    w.onerror = () => {
      w.terminate()
      setTimeout(() => {
        if (this.over) return
        this.start(i)
        for (const j of this.active.values()) if (j.worker === i) this.workers[i].postMessage({ id: j.id, url: j.url })
      }, 3000)
    }
  }
  get pending() {
    return this.queue.size + this.active.size
  }
  request(url: string, priority: number) {
    const id = ++this.seq
    const promise = new Promise<TileData>((resolve, reject) => this.queue.set(id, { id, url: new URL(url, document.baseURI).href, priority, resolve, reject }))
    return { id, promise }
  }
  reprioritize(id: number, p: number) {
    const j = this.queue.get(id)
    if (j) j.priority = p
  }
  /** Retire une demande de la file. Un téléchargement déjà parti va à son terme : l'interrompre ne ferait presque rien gagner. */
  cancel(id: number) {
    const q = this.queue.get(id)
    if (!q) return
    this.queue.delete(id)
    q.reject(new Error(ANNULE))
  }
  /** Remplit les emplacements libres. Appelé à chaque image et dès qu'une tuile arrive. */
  pump() {
    while (this.queue.size) {
      const w = this.load.indexOf(Math.min(...this.load))
      if (this.load[w] >= this.perWorker) return
      let best: Job | undefined
      for (const j of this.queue.values()) if (!best || j.priority < best.priority) best = j
      if (!best) return
      this.queue.delete(best.id)
      this.active.set(best.id, best)
      best.worker = w
      this.load[w]++
      this.workers[w].postMessage({ id: best.id, url: best.url })
    }
  }
  private done(w: number, m: { id: number; data?: TileData; error?: string }) {
    const j = this.active.get(m.id)
    this.load[w]--
    if (j) {
      this.active.delete(m.id)
      if (m.data) j.resolve(m.data)
      else j.reject(new Error(m.error))
    }
    this.pump()
  }
  dispose() {
    this.over = true
    this.workers.forEach((w) => w.terminate())
  }
}
