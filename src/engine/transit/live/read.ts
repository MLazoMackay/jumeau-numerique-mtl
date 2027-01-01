import { readTripUpdates, readVehicles, type TripUpdates, type Vehicles } from './proto'
import { readStatus, type ServiceStatus } from './status'

/** Adresses du relais. Contrat : relais/LISEZMOI.md. */
export interface Contents {
  bus: Vehicles
  trajets: TripUpdates
  etat: ServiceStatus
}
export type Endpoint = keyof Contents
export interface Answer<K extends Endpoint = Endpoint> {
  /** heure de la réponse de la STM, ms epoch */
  recu: number
  /** vrai si la réponse vient du simulateur (scripts/relais-essai.mjs) : elle n'est jamais présentée comme réelle */
  sim: boolean
  data: Contents[K]
}
export type Read = <K extends Endpoint>(kind: K, url: string) => Promise<Answer<K>>

const DECODE: { [K in Endpoint]: (r: Response, recu: number) => Promise<Contents[K]> } = {
  bus: async (r) => readVehicles(new Uint8Array(await r.arrayBuffer())),
  trajets: async (r) => readTripUpdates(new Uint8Array(await r.arrayBuffer())),
  etat: async (r, recu) => readStatus(await r.json(), recu / 1000),
}

/** Demande et décode une réponse du relais. Requête simple, sans en-tête : pas de requête préalable. */
export const read: Read = async (kind, url) => {
  const r = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(12_000) })
  if (!r.ok) {
    const e = (await r.json().catch(() => null)) as { erreur?: string } | null
    throw new Error(`${r.status} ${e?.erreur ?? ''}`.trim())
  }
  const recu = Number(r.headers.get('x-recu')) || Date.now()
  return { recu, sim: r.headers.has('x-simulateur'), data: await DECODE[kind](r, recu) }
}

/** La même lecture hors du fil principal : les heures prévues pèsent des centaines de Ko. Le fil n'est lancé qu'à la première demande. */
export function workerRead(): { read: Read; dispose: () => void } {
  let w: Worker | null = null
  let seq = 0
  const waiting = new Map<number, { resolve: (a: never) => void; reject: (e: Error) => void }>()
  const fail = (e: Error) => {
    w?.terminate()
    w = null
    for (const j of waiting.values()) j.reject(e)
    waiting.clear()
  }
  const start = () => {
    w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
    w.onmessage = (e: MessageEvent<{ id: number; answer?: Answer; error?: string }>) => {
      const j = waiting.get(e.data.id)
      waiting.delete(e.data.id)
      if (e.data.answer) j?.resolve(e.data.answer as never)
      else j?.reject(new Error(e.data.error))
    }
    w.onerror = () => fail(new Error('Lecteur du temps réel non chargé'))
    return w
  }
  return {
    read: (kind, url) => new Promise((resolve, reject) => {
      const id = ++seq
      waiting.set(id, { resolve, reject })
      ;(w ?? start()).postMessage({ id, kind, url })
    }),
    dispose: () => fail(new Error('Fermé')),
  }
}
