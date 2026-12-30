/** Lecture du conteneur MTT1. Miroir de pipeline/common/tiles.py : toute modification se fait des deux côtés. */
export type TypedArray = Int8Array | Uint8Array | Int16Array | Uint16Array | Int32Array | Uint32Array | Float32Array
export interface TileMeta {
  ymin: number
  ymax: number
  [k: string]: unknown
}
export interface TileData<M = TileMeta> {
  meta: M
  /** tableaux plats ; le nombre de composantes par item est dans sizes */
  arrays: Record<string, TypedArray>
  sizes: Record<string, number>
}
interface Desc {
  t: 'i1' | 'u1' | 'i2' | 'u2' | 'i4' | 'u4' | 'f4'
  n: number
  s: number
  o: number
  l: number
  e: 0 | 1
}
const CTOR = { i1: Int8Array, u1: Uint8Array, i2: Int16Array, u2: Uint16Array, i4: Int32Array, u4: Uint32Array, f4: Float32Array }

export function decode<M = TileMeta>(buf: ArrayBuffer): TileData<M> {
  const dv = new DataView(buf)
  if (dv.getUint32(0, true) !== 0x3154544d) throw new Error('Tuile invalide : signature MTT1 absente')
  const hl = dv.getUint32(4, true)
  const head = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, hl))) as { meta: M; arrays: Record<string, Desc> }
  const arrays: Record<string, TypedArray> = {}
  const sizes: Record<string, number> = {}
  for (const [name, d] of Object.entries(head.arrays)) {
    const off = 8 + hl + d.o
    sizes[name] = d.s
    arrays[name] = d.e ? undelta(new Uint8Array(buf, off, d.l), d) : new CTOR[d.t](buf.slice(off, off + d.l))
  }
  return { meta: head.meta, arrays, sizes }
}

function undelta(raw: Uint8Array, d: Desc): TypedArray {
  const out = new CTOR[d.t](d.n)
  const { n, s } = d
  const w = out.BYTES_PER_ELEMENT
  if (w === 1) {
    for (let i = 0; i < n; i++) out[i] = raw[i] + (i >= s ? out[i - s] : 0)
  } else if (w === 2) {
    for (let i = 0; i < n; i++) {
      const v = raw[i] | (raw[n + i] << 8)
      out[i] = ((v >>> 1) ^ -(v & 1)) + (i >= s ? out[i - s] : 0)
    }
  } else {
    for (let i = 0; i < n; i++) {
      const v = (raw[i] | (raw[n + i] << 8) | (raw[2 * n + i] << 16) | (raw[3 * n + i] << 24)) >>> 0
      out[i] = ((v >>> 1) ^ -(v & 1)) + (i >= s ? out[i - s] : 0)
    }
  }
  return out
}

/** Version des données, donnée par la publication (.github/workflows/pages.yml). Absente en développement. */
const VERSION = import.meta.env?.VITE_DONNEES as string | undefined

/** Le réseau ou le serveur n'a pas livré le fichier : un nouvel essai peut réussir. Une absence (404) ou un fichier illisible n'en est pas une. */
export class Coupure extends Error {}

/**
 * Lit en entier un fichier de public/data. Son adresse porte la version des données : le navigateur ressert sa copie sans rien
 * redemander. Lance `Coupure` si le réseau lâche, même au milieu du fichier, ou si le serveur est en panne.
 */
export async function fetchData(url: string, signal?: AbortSignal) {
  const get = async (u: string, cache?: RequestCache) => {
    try {
      const r = await fetch(u, { signal, cache })
      return r.ok ? new Response(await r.arrayBuffer(), r) : r
    } catch (e) {
      throw signal?.aborted ? e : new Coupure(`${url} : ${e}`)
    }
  }
  const u = VERSION ? `${url}?v=${VERSION}` : url
  let r = await get(u, VERSION ? 'force-cache' : undefined)
  // Une absence gardée en cache (déploiement en cours) ne doit pas être resservie
  if (VERSION && !r.ok) r = await get(u, 'reload')
  if (r.status >= 500 || r.status === 429) throw new Coupure(`${r.status} ${url}`)
  return r
}

/** Télécharge puis décompresse (gzip dans le fichier, indépendamment de l'hébergeur). */
export async function fetchTile<M = TileMeta>(url: string, signal?: AbortSignal): Promise<TileData<M>> {
  const r = await fetchData(url, signal)
  if (!r.ok || !r.body) throw new Error(`${r.status} ${url}`)
  const raw = await r.arrayBuffer()
  const b = new Uint8Array(raw, 0, 2)
  // Certains serveurs décompressent déjà les fichiers gzip : on vérifie la signature.
  if (b[0] !== 0x1f || b[1] !== 0x8b) return decode<M>(raw)
  const s = new Blob([raw]).stream().pipeThrough(new DecompressionStream('gzip'))
  return decode<M>(await new Response(s).arrayBuffer())
}
