import * as THREE from 'three'

/**
 * Géométrie de base partagée par toutes les tuiles : un seul jeu de sommets et d'index, un intervalle d'index par
 * niveau de détail. Houppier : x, z en rayons, y de 0 (bas) à 1 (cime). Le vertex shader le met à l'échelle de l'arbre.
 *   position, normal : feuillu ou dôme ; aCone, aConeN : même sommet sur un conifère ; aPart : 0 houppier, 1 tronc, 2 massif
 */
export type Level = 'near' | 'mid' | 'far' | 'dome' | 'domeFar'
export interface BaseGeometry {
  attributes: Record<'position' | 'normal' | 'aCone' | 'aConeN' | 'aPart', THREE.BufferAttribute>
  index: THREE.BufferAttribute
  range: Record<Level, [start: number, count: number]>
}
type V3 = [number, number, number]
const D2R = Math.PI / 180
const norm = ([x, y, z]: V3): V3 => {
  const l = Math.hypot(x, y, z) || 1
  return [x / l, y / l, z / l]
}
/** Bruit fixe : les bosses du houppier doivent être les mêmes à chaque chargement. */
const rnd = (i: number) => {
  const s = Math.sin(i * 127.1 + 11.7) * 43758.5453
  return s - Math.floor(s)
}

let base: BaseGeometry | undefined

export function treeGeometry(): BaseGeometry {
  if (base) return base
  const pos: number[] = []
  const nor: number[] = []
  const cone: number[] = []
  const coneN: number[] = []
  const part: number[] = []
  const idx: number[] = []
  const range = {} as BaseGeometry['range']
  const push = (p: V3, n: V3, c: V3, cn: V3, k: number) => {
    pos.push(...p)
    nor.push(...norm(n))
    cone.push(...c)
    coneN.push(...norm(cn))
    part.push(k)
    return part.length - 1
  }

  /** Surface de révolution : cime, anneaux décalés d'un demi-pas, bas facultatif. cone[i] = [rayon, hauteur, pente de la normale]. */
  const revolve = (seg: number, polar: number[], cones: V3[], closed: boolean, bump: number, kind: 0 | 2) => {
    const dome = kind === 2
    // Dôme surbaissé, pour que les massifs voisins se fondent
    const height = (a: number) => (dome ? Math.cos(a * D2R) ** 0.55 : 0.5 + 0.5 * Math.cos(a * D2R))
    // Œuf : la plus grande largeur est un peu sous le milieu
    const radius = (a: number) => Math.sin(a * D2R) * (dome ? 1 : 1 - 0.1 * Math.cos(a * D2R))
    const up: V3 = [0, 1, 0]
    const top = push(up, up, up, up, kind)
    const rings = polar.map((a, r) => {
      const ring: number[] = []
      for (let i = 0; i < seg; i++) {
        const t = ((i + (r % 2) * 0.5) / seg) * 2 * Math.PI
        const [cx, cz] = [Math.cos(t), Math.sin(t)]
        const b = 1 + bump * (rnd(r * 31 + i) - 0.5) * 2
        const [cr, cy, cn] = cones[r]
        ring.push(push([cx * radius(a) * b, height(a) + (b - 1) * 0.25, cz * radius(a) * b], [cx * Math.sin(a * D2R), Math.cos(a * D2R), cz * Math.sin(a * D2R)], [cx * cr, cy, cz * cr], [cx, cn, cz], kind))
      }
      return ring
    })
    const fan = (c: number, ring: number[], flip: boolean) => ring.forEach((v, i) => {
      const w = ring[(i + 1) % seg]
      idx.push(...(flip ? [c, v, w] : [c, w, v]))
    })
    fan(top, rings[0], false)
    for (let r = 0; r + 1 < rings.length; r++) {
      const [A, B] = [rings[r], rings[r + 1]]
      for (let i = 0; i < seg; i++) {
        const j = (i + 1) % seg
        // L'anneau impair avance d'un demi-pas : les triangles restent réguliers dans les deux cas
        if (r % 2 === 0) idx.push(A[i], A[j], B[i], A[j], B[j], B[i])
        else idx.push(A[i], B[j], B[i], A[i], A[j], B[j])
      }
    }
    if (closed) fan(push([0, 0, 0], [0, -1, 0], [0, 0.05, 0], [0, -1, 0], kind), rings.at(-1)!, true)
  }
  const trunk = (seg: number) => {
    const a: number[] = []
    for (const y of [0, 1]) for (let i = 0; i < seg; i++) {
      const t = (i / seg) * 2 * Math.PI
      const p: V3 = [Math.cos(t) * (y ? 0.75 : 1), y, Math.sin(t) * (y ? 0.75 : 1)]
      const n: V3 = [p[0], 0.15, p[2]]
      a.push(push(p, n, p, n, 1))
    }
    for (let i = 0; i < seg; i++) {
      const j = (i + 1) % seg
      idx.push(a[i], a[seg + i], a[j], a[j], a[seg + i], a[seg + j])
    }
  }
  const level = (name: Level, make: () => void) => {
    const start = idx.length
    make()
    range[name] = [start, idx.length - start]
  }
  // Conifère : deux jupes puis la base, dans les mêmes anneaux que le houppier rond
  level('near', () => {
    revolve(12, [32, 62, 92, 122, 152], [[0.4, 0.64, 0.45], [0.27, 0.6, -0.35], [0.72, 0.3, 0.45], [0.52, 0.26, -0.35], [1, 0, 0.4]], true, 0.085, 0)
    trunk(5)
  })
  level('mid', () => {
    revolve(7, [48, 92, 138], [[0.36, 0.62, 0.45], [0.68, 0.32, 0.45], [1, 0, 0.3]], false, 0.05, 0)
    trunk(3)
  })
  level('far', () => revolve(5, [52, 118], [[0.45, 0.55, 0.45], [1, 0, 0.3]], false, 0, 0))
  level('dome', () => revolve(7, [42, 88], [[0.5, 0.5, 1], [1, 0, 1]], false, 0.06, 2))
  level('domeFar', () => revolve(6, [80], [[1, 0, 1]], false, 0, 2))

  const f = (a: number[], n: number) => new THREE.BufferAttribute(new Float32Array(a), n)
  base = {
    attributes: { position: f(pos, 3), normal: f(nor, 3), aCone: f(cone, 3), aConeN: f(coneN, 3), aPart: f(part, 1) },
    index: new THREE.BufferAttribute(new Uint16Array(idx), 1),
    range,
  }
  return base
}

/** Géométrie instanciée : sommets communs, instances propres. Les tampons communs survivent à dispose(). */
export function instanced(iP: THREE.InstancedBufferAttribute, iA: THREE.InstancedBufferAttribute, level: Level) {
  const b = treeGeometry()
  const g = new THREE.InstancedBufferGeometry()
  for (const [k, a] of Object.entries(b.attributes)) g.setAttribute(k, a)
  g.setIndex(b.index)
  g.setAttribute('iP', iP)
  g.setAttribute('iA', iA)
  g.instanceCount = iP.count
  setLevel(g, level)
  // Appelé avant l'écouteur de three : il ne libère alors que les tampons d'instances
  g.addEventListener('dispose', () => {
    for (const k of Object.keys(b.attributes)) g.deleteAttribute(k as 'position')
    g.setIndex(null)
  })
  return g
}

export function setLevel(g: THREE.BufferGeometry, level: Level) {
  const [start, count] = treeGeometry().range[level]
  g.setDrawRange(start, count)
}
