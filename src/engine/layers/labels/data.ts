import type { TileData, TileMeta } from '../../tiles/codec'
import { G_ECU_A, G_ECU_R, type GlyphAtlas, type Shaped } from './font'
import type { PointLabel } from './types'

/** Styles de texte. L'ordre sert d'index dans les tableaux d'uniformes du nuanceur. */
export const STYLE = {
  autoroute: 0, artere: 1, collectrice: 2, locale: 3, sentier: 4, cours: 5,
  ville: 6, arrondissement: 7, quartier: 8, parc: 9, eau: 10, lieu: 11, station: 12, ecuA: 13, ecuR: 14, brut: 15,
} as const
export type StyleName = keyof typeof STYLE

interface StyleDef {
  /** taille du texte, px CSS */
  px: number
  /** priorité de base */
  prio: number
  tracking?: number
  wrap?: number
  caps?: boolean
  /** marge de collision, px */
  pad: number
  toggle: 'rues' | 'lieux' | 'stations'
}
export const STYLES: StyleDef[] = []
const def = (n: StyleName, d: StyleDef) => (STYLES[STYLE[n]] = d)
def('autoroute', { px: 12.5, prio: 260, pad: 5, toggle: 'rues' })
def('artere', { px: 13, prio: 250, pad: 5, toggle: 'rues' })
def('collectrice', { px: 12, prio: 170, pad: 4, toggle: 'rues' })
def('locale', { px: 11.5, prio: 120, pad: 4, toggle: 'rues' })
def('sentier', { px: 11, prio: 60, pad: 4, toggle: 'rues' })
def('cours', { px: 15, prio: 300, tracking: 0.05, pad: 8, toggle: 'lieux' })
def('ville', { px: 16, prio: 700, tracking: 0.005, wrap: 16, pad: 9, toggle: 'lieux' })
def('arrondissement', { px: 13.5, prio: 600, tracking: 0.09, wrap: 15, caps: true, pad: 9, toggle: 'lieux' })
def('quartier', { px: 11.5, prio: 380, tracking: 0.075, wrap: 14, caps: true, pad: 7, toggle: 'lieux' })
def('parc', { px: 12, prio: 200, wrap: 16, pad: 6, toggle: 'lieux' })
def('eau', { px: 13.5, prio: 240, tracking: 0.03, wrap: 14, pad: 8, toggle: 'lieux' })
def('lieu', { px: 12, prio: 280, wrap: 18, pad: 6, toggle: 'lieux' })
def('station', { px: 12, prio: 420, wrap: 18, pad: 4, toggle: 'stations' })
def('ecuA', { px: 23, prio: 460, pad: 7, toggle: 'rues' })
def('ecuR', { px: 20, prio: 190, pad: 7, toggle: 'rues' })
def('brut', { px: 12, prio: 0, pad: 0, toggle: 'lieux' })

/** Classe d'ancre du pipeline (pipeline/labels.py, C_*) vers style. */
export const LINE_STYLE = [STYLE.autoroute, STYLE.artere, STYLE.collectrice, STYLE.locale, STYLE.sentier, STYLE.cours]

/**
 * Lot d'étiquettes, en tableaux parallèles. `slot` vaut -1 ou l'emplacement actif de l'étiquette.
 * Les tracés (`pts`) sont en repère three.js : x est, y altitude, z sud ; `arc` est l'abscisse curviligne.
 */
export interface Batch {
  line: boolean
  /** vrai : `far` est une profondeur (tuiles) ; faux : une distance caméra-cible (lieux, stations) */
  byDepth: boolean
  n: number
  x: Float32Array
  y: Float32Array
  z: Float32Array
  far: Float32Array
  near: Float32Array
  prio: Float32Array
  px: Float32Array
  style: Uint8Array
  shape: Shaped[]
  slot: Int16Array
  /** tracés seulement */
  pts: Float32Array
  arc: Float32Array
  start: Uint32Array
  /** points seulement */
  id?: string[]
  colors?: (Uint8Array | null)[]
}

const alloc = (n: number, line: boolean): Batch => ({
  line, byDepth: false, n, x: new Float32Array(n), y: new Float32Array(n), z: new Float32Array(n), far: new Float32Array(n), near: new Float32Array(n),
  prio: new Float32Array(n), px: new Float32Array(n), style: new Uint8Array(n), shape: new Array<Shaped>(n), slot: new Int16Array(n).fill(-1),
  pts: EMPTY, arc: EMPTY, start: NONE,
})
const EMPTY = new Float32Array(0)
const NONE = new Uint32Array(1)

export function shapeFor(atlas: GlyphAtlas, text: string, style: number) {
  const s = STYLES[style]
  return atlas.layout(s.caps ? text.toLocaleUpperCase('fr-CA') : text, s.tracking ?? 0, s.wrap ?? 0)
}

export interface LabelMeta extends TileMeta {
  q: number
  noms: string[]
  ecus: string[]
}

/** Tuile décodée vers lots prêts à placer : les tracés, puis les écussons. */
export function tileBatches(d: TileData, cx: number, cy: number, atlas: GlyphAtlas): Batch[] {
  const m = d.meta as LabelMeta
  const a = d.arrays
  const out: Batch[] = []
  const n = a.nom.length
  if (n) {
    const b = alloc(n, true)
    const pos = a.pos
    const total = pos.length / 3
    b.pts = new Float32Array(total * 3)
    b.arc = new Float32Array(total)
    b.start = new Uint32Array(n + 1)
    for (let i = 0; i < total; i++) {
      b.pts[i * 3] = cx + pos[i * 3] * m.q
      b.pts[i * 3 + 1] = pos[i * 3 + 2] * 0.1
      b.pts[i * 3 + 2] = -(cy + pos[i * 3 + 1] * m.q)
    }
    let s = 0
    for (let i = 0; i < n; i++) {
      b.start[i] = s
      const e = s + a.n[i]
      b.arc[s] = 0
      for (let k = s + 1; k < e; k++) b.arc[k] = b.arc[k - 1] + Math.hypot(b.pts[k * 3] - b.pts[k * 3 - 3], b.pts[k * 3 + 2] - b.pts[k * 3 - 1])
      const mid = b.arc[e - 1] / 2
      let k = s + 1
      while (k < e - 1 && b.arc[k] < mid) k++
      const t = (mid - b.arc[k - 1]) / (b.arc[k] - b.arc[k - 1] || 1)
      const lerp = (o: number) => b.pts[k * 3 - 3 + o] + (b.pts[k * 3 + o] - b.pts[k * 3 - 3 + o]) * t
      b.x[i] = lerp(0)
      b.y[i] = lerp(1)
      b.z[i] = lerp(2)
      const st = (b.style[i] = LINE_STYLE[a.classe[i]])
      b.shape[i] = shapeFor(atlas, m.noms[a.nom[i]], st)
      b.px[i] = STYLES[st].px
      b.far[i] = a.d[i]
      b.prio[i] = STYLES[st].prio
      s = e
    }
    b.start[n] = s
    b.byDepth = true
    out.push(b)
  }
  const e = a.eref.length
  if (e) {
    const b = alloc(e, false)
    b.byDepth = true
    for (let i = 0; i < e; i++) {
      const ref = m.ecus[a.eref[i]]
      const st = ref[0] === 'A' ? STYLE.ecuA : STYLE.ecuR
      b.x[i] = cx + a.epos[i * 3] * m.q
      b.y[i] = a.epos[i * 3 + 2] * 0.1
      b.z[i] = -(cy + a.epos[i * 3 + 1] * m.q)
      b.style[i] = st
      b.px[i] = STYLES[st].px
      b.shape[i] = atlas.layout(ref.slice(1))
      b.far[i] = a.ed[i]
      b.prio[i] = STYLES[st].prio
    }
    out.push(b)
  }
  return out
}
export const shieldGlyph = (style: number) => (style === STYLE.ecuA ? G_ECU_A : G_ECU_R)

const rgb = (h: string) => {
  const v = parseInt(h.replace('#', '').padStart(6, '0').slice(0, 6), 16)
  return [v >> 16, (v >> 8) & 255, v & 255] as const
}

/** Points fournis par une autre couche (stations) : contrat public de types.ts. */
export function pointBatch(labels: PointLabel[], atlas: GlyphAtlas): Batch {
  const b = alloc(labels.length, false)
  b.id = labels.map((l) => l.id)
  b.colors = labels.map((l) => {
    if (!l.colors?.length) return null
    const c = new Uint8Array(l.colors.length * 3)
    l.colors.forEach((h, i) => c.set(rgb(h), i * 3))
    return c
  })
  labels.forEach((l, i) => {
    const st = STYLE[l.kind]
    b.x[i] = l.x
    b.y[i] = l.z
    b.z[i] = -l.y
    b.style[i] = st
    b.px[i] = STYLES[st].px
    b.shape[i] = shapeFor(atlas, l.text, st)
    b.near[i] = l.minDistance ?? 0
    b.far[i] = l.maxDistance ?? 12_000
    // Les priorités d'une autre couche départagent ses propres points, sans déborder sur les autres genres
    b.prio[i] = STYLES[st].prio + Math.max(0, Math.min(100, l.priority)) * 0.5
  })
  return b
}

/** Ligne de lieux.json, écrite par pipeline/labels.py. */
export interface Lieu {
  t: string
  k: 'ville' | 'arrondissement' | 'quartier' | 'parc' | 'eau' | 'ile' | 'mont' | 'pont'
  x: number
  y: number
  z: number
  a: number
  b: number
  p: number
  r: number
}
const KIND: Record<Lieu['k'], number> = {
  ville: STYLE.ville, arrondissement: STYLE.arrondissement, quartier: STYLE.quartier, parc: STYLE.parc, eau: STYLE.eau,
  ile: STYLE.lieu, mont: STYLE.lieu, pont: STYLE.lieu,
}
export function lieuxBatch(l: Lieu[], atlas: GlyphAtlas): Batch {
  const b = alloc(l.length, false)
  l.forEach((o, i) => {
    const st = KIND[o.k]
    b.x[i] = o.x
    b.y[i] = o.z + (o.k === 'pont' ? 18 : 0)
    b.z[i] = -o.y
    b.style[i] = st
    b.px[i] = STYLES[st].px + (o.k === 'ville' ? [-1, 2, 6, 9][o.r] : o.k === 'eau' ? o.r * 3 : o.k === 'mont' ? 2 : 0)
    b.shape[i] = shapeFor(atlas, o.t, st)
    b.near[i] = o.a
    b.far[i] = o.b
    b.prio[i] = o.p
  })
  return b
}
