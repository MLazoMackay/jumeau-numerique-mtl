import * as THREE from 'three'

/**
 * Atlas de glyphes en champ de distance (SDF), dessiné dans le navigateur avec Inter variable.
 * Chaque glyphe occupe une case carrée : centre de la chasse au milieu de la case, ligne de base à BASE.
 * Les glyphes sont ajoutés à la demande ; les quatre premiers sont des formes (pastille, écussons).
 */
export const CELL = 84
export const FS = 48
export const RADIUS = 12
export const BASE = 26 // du bas de la case à la ligne de base, px
const COLS = 16
const ROWS = 14
export const ATLAS_W = COLS * CELL
export const ATLAS_H = ROWS * CELL
export const G_DOT = 0
export const G_ECU_A = 1
export const G_ECU_A_TOP = 2
export const G_ECU_R = 3
const WEIGHT = 600
const FAMILY = "'Inter Variable', Inter, system-ui, sans-serif"
/** Caractères préchargés : ceux des noms français d'ici. Les autres arrivent à la demande. */
export const CHARSET = " ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789ÀÂÇÉÈÊËÎÏÔÙÛÜàâçéèêëîïôöùûüœŒ'’-–.,()/&:°"

/** Texte mis en page une fois pour toutes, en cadratins, centré sur (0, 0). */
export interface Shaped {
  n: number
  code: Uint8Array
  x: Float32Array
  y: Float32Array
  /** largeur totale et nombre de lignes */
  w: number
  lines: number
}

export class GlyphAtlas {
  readonly texture: THREE.DataTexture
  private data = new Uint8Array(ATLAS_W * ATLAS_H)
  private index = new Map<string, number>()
  private adv = new Float32Array(COLS * ROWS)
  private kern = new Float32Array(65536).fill(NaN)
  private next = 4
  private cv = document.createElement('canvas')
  private cx: CanvasRenderingContext2D
  private f = new Float64Array(CELL)
  private v = new Uint16Array(CELL)
  private z = new Float64Array(CELL + 1)
  private outer = new Float64Array(CELL * CELL)
  private inner = new Float64Array(CELL * CELL)
  private chars: string[] = []
  private cache = new Map<string, Shaped>()

  constructor() {
    this.cv.width = this.cv.height = CELL
    this.cx = this.cv.getContext('2d', { willReadFrequently: true })!
    this.texture = new THREE.DataTexture(this.data, ATLAS_W, ATLAS_H, THREE.RedFormat, THREE.UnsignedByteType)
    this.texture.minFilter = this.texture.magFilter = THREE.LinearFilter
    this.texture.generateMipmaps = false
    this.texture.unpackAlignment = 1
  }

  /** À attendre avant de mettre du texte en page : sinon le canvas dessinerait avec la police de secours. */
  async load() {
    // Sans l'espace : tous les sous-ensembles de la police le contiennent, et le navigateur les téléchargerait tous
    await document.fonts.load(`${WEIGHT} ${FS}px 'Inter Variable'`, CHARSET.trim()).catch(() => undefined)
    this.shape(G_DOT, (c, m) => c.arc(m, m, 28, 0, 7))
    this.shape(G_ECU_A, (c) => ecusson(c))
    this.shape(G_ECU_A_TOP, (c) => ecusson(c), CELL * 0.35)
    this.shape(G_ECU_R, (c, m) => c.roundRect(m - 27, m - 25, 54, 50, 11))
    for (const ch of CHARSET) this.glyph(ch)
  }

  private shape(i: number, path: (c: CanvasRenderingContext2D, mid: number) => void, clip = CELL) {
    const c = this.cx
    c.clearRect(0, 0, CELL, CELL)
    c.save()
    c.beginPath()
    c.rect(0, 0, CELL, clip)
    c.clip()
    c.beginPath()
    path(c, CELL / 2)
    c.fillStyle = '#fff'
    c.fill()
    c.restore()
    this.sdf(i)
  }

  private glyph(ch: string) {
    let i = this.index.get(ch)
    if (i !== undefined) return i
    i = this.next < COLS * ROWS ? this.next++ : this.index.get('-')!
    this.index.set(ch, i)
    this.chars[i] = ch
    const c = this.cx
    c.font = `${WEIGHT} ${FS}px ${FAMILY}`
    c.textBaseline = 'alphabetic'
    c.textAlign = 'left'
    const w = c.measureText(ch).width
    this.adv[i] = w / FS
    c.clearRect(0, 0, CELL, CELL)
    c.fillStyle = '#fff'
    c.fillText(ch, (CELL - w) / 2, CELL - BASE)
    this.sdf(i)
    return i
  }

  private pair(a: number, b: number) {
    const k = a * 256 + b
    if (Number.isNaN(this.kern[k])) {
      const c = this.cx
      c.font = `${WEIGHT} ${FS}px ${FAMILY}`
      this.kern[k] = c.measureText(this.chars[a] + this.chars[b]).width / FS - this.adv[a] - this.adv[b]
    }
    return this.kern[k]
  }

  /** Transformée de distance exacte (Felzenszwalb), lissée par la couverture des bords. */
  private sdf(i: number) {
    const px = this.cx.getImageData(0, 0, CELL, CELL).data
    const { outer, inner } = this
    for (let k = 0; k < CELL * CELL; k++) {
      const a = px[k * 4 + 3] / 255
      const d = 0.5 - a
      outer[k] = a >= 1 ? 0 : a <= 0 ? 1e12 : Math.max(0, d) ** 2
      inner[k] = a >= 1 ? 1e12 : a <= 0 ? 0 : Math.max(0, -d) ** 2
    }
    this.edt(outer)
    this.edt(inner)
    const ox = (i % COLS) * CELL
    const oy = ((i / COLS) | 0) * CELL
    for (let y = 0; y < CELL; y++)
      for (let x = 0; x < CELL; x++) {
        const k = y * CELL + x
        const d = Math.sqrt(inner[k]) - Math.sqrt(outer[k])
        // Ligne 0 de la texture = bas de la case
        this.data[(oy + CELL - 1 - y) * ATLAS_W + ox + x] = Math.max(0, Math.min(255, Math.round(127.5 + (d / RADIUS) * 127.5)))
      }
    this.texture.needsUpdate = true
  }

  private edt(g: Float64Array) {
    for (let x = 0; x < CELL; x++) this.line(g, x, CELL)
    for (let y = 0; y < CELL; y++) this.line(g, y * CELL, 1)
  }
  private line(g: Float64Array, o: number, step: number) {
    const { f, v, z } = this
    for (let q = 0; q < CELL; q++) f[q] = g[o + q * step]
    let k = 0
    v[0] = 0
    z[0] = -Infinity
    z[1] = Infinity
    for (let q = 1; q < CELL; q++) {
      let s = 0
      do {
        const r = v[k]
        s = (f[q] - f[r] + q * q - r * r) / (q - r) / 2
      } while (s <= z[k] && --k > -1)
      k++
      v[k] = q
      z[k] = s
      z[k + 1] = Infinity
    }
    for (let q = 0, j = 0; q < CELL; q++) {
      while (z[j + 1] < q) j++
      const r = v[j]
      g[o + q * step] = f[r] + (q - r) * (q - r)
    }
  }

  /** Met un texte en page. `tracking` en cadratins ; `wrap` = longueur visée d'une ligne en caractères. */
  layout(text: string, tracking = 0, wrap = 0): Shaped {
    const key = `${tracking}|${wrap}|${text}`
    const hit = this.cache.get(key)
    if (hit) return hit
    const lines = wrap ? wrapText(text, wrap) : [text]
    const n = lines.reduce((s, l) => s + [...l].filter((c) => c !== ' ').length, 0)
    const out: Shaped = { n, code: new Uint8Array(n), x: new Float32Array(n), y: new Float32Array(n), w: 0, lines: lines.length }
    let k = 0
    lines.forEach((l, li) => {
      const start = k
      let pen = 0
      let prev = -1
      for (const ch of l) {
        const g = this.glyph(ch)
        if (prev >= 0) pen += this.pair(prev, g) + tracking
        if (ch !== ' ') {
          out.code[k] = g
          out.x[k] = pen + this.adv[g] / 2
          out.y[k++] = ((lines.length - 1) / 2 - li) * 1.14 - 0.36
        }
        pen += this.adv[g]
        prev = g
      }
      for (let j = start; j < k; j++) out.x[j] -= pen / 2
      out.w = Math.max(out.w, pen)
    })
    this.cache.set(key, out)
    return out
  }

  dispose() {
    this.texture.dispose()
  }
}

/** Écusson d'autoroute du Québec, simplifié : épaules arrondies, pointe en bas. */
function ecusson(c: CanvasRenderingContext2D) {
  const m = CELL / 2
  c.moveTo(m - 25, 15)
  c.quadraticCurveTo(m - 12, 19, m, 13)
  c.quadraticCurveTo(m + 12, 19, m + 25, 15)
  c.quadraticCurveTo(m + 31, 26, m + 29, 40)
  c.quadraticCurveTo(m + 26, 62, m, 71)
  c.quadraticCurveTo(m - 26, 62, m - 29, 40)
  c.quadraticCurveTo(m - 31, 26, m - 25, 15)
  c.closePath()
}

/** Coupe aux espaces et après les tirets demi-cadratins, en lignes équilibrées d'environ `max` caractères. */
export function wrapText(text: string, max: number): string[] {
  if (text.length <= max * 1.25) return [text]
  const parts = text.split(/(?<=–)|\s+/).filter(Boolean)
  const target = text.length / Math.ceil(text.length / max)
  const out: string[] = []
  let line = ''
  for (const p of parts) {
    const j = line ? (line.endsWith('–') ? line + p : `${line} ${p}`) : p
    if (line && j.length > max * 1.25 && line.length > 3) {
      out.push(line)
      line = p
    } else if (line && line.length >= target - 1 && out.length < 3) {
      out.push(line)
      line = p
    } else line = j
  }
  if (line) out.push(line)
  return out
}
