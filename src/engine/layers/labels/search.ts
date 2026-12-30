import { fetchData } from '../../tiles/codec'

export type SearchKind = 'rue' | 'arrondissement' | 'ville' | 'quartier' | 'parc' | 'eau' | 'lieu' | 'station'
export interface SearchEntry {
  name: string
  kind: SearchKind
  /** mètres locaux, à passer à engine.flyTo({ x, y, distance }) */
  x: number
  y: number
  /** distance de caméra conseillée, m */
  distance: number
  /** mode de la station, puis arrondissement ou ville pour départager les homonymes */
  detail: string
}
interface File {
  k: SearchKind[]
  z: string[]
  l: [name: string, kind: number, x: number, y: number, distance: number, zone: number, mode?: string][]
}

let cache: Promise<SearchEntry[]> | undefined

/** Rues, quartiers, parcs, repères et stations, téléchargés au premier appel (environ 330 ko, 100 ko compressés). */
export async function searchIndex(dataUrl = './data'): Promise<SearchEntry[]> {
  cache ??= fetchData(`${dataUrl}/labels/recherche.json`)
    .then((r) => {
      if (!r.ok) throw new Error(`Index de recherche : ${r.status}`)
      return r.json() as Promise<File>
    })
    .then((f) => f.l.map(([name, kind, x, y, distance, zone, mode]) => ({ name, kind: f.k[kind], x, y, distance, detail: [mode, f.z[zone]].filter(Boolean).join(' · ') })))
  cache.catch(() => (cache = undefined))
  return cache
}
