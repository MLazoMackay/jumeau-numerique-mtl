import * as THREE from 'three'
import { mergeGeometries, toCreasedNormals } from 'three/addons/utils/BufferGeometryUtils.js'

/**
 * Caisses des véhicules, construites en code. Repère d'une voiture : +z vers l'avant, y = 0 sur le rail ou la chaussée,
 * origine au centre. Peu de facettes : fenêtres, portes et livrées sont peintes par le nuanceur (livery.ts).
 * Attribut `aPart` : x = pièce (PART), y = distance à l'avant du véhicule entier (m), z = longueur du véhicule entier (m).
 */
export const PART = { body: 0, wheel: 1, grey: 2, under: 3, white: 4 } as const

type P2 = [x: number, y: number]
/** Section : contour fermé, sens antihoraire vu de l'avant, coins arrondis. */
function section(w: number, y0: number, y1: number, top: number, bottom: number, topSteps = 3): P2[] {
  const out: P2[] = []
  const h = w / 2
  const arc = (cx: number, cy: number, r: number, a0: number, n: number) => {
    for (let i = 0; i <= n; i++) {
      const a = a0 + ((Math.PI / 2) * i) / n
      out.push([cx + r * Math.cos(a), cy + r * Math.sin(a)])
    }
  }
  arc(h - bottom, y0 + bottom, bottom, -Math.PI / 2, 1)
  arc(h - top, y1 - top, top, 0, topSteps)
  arc(-h + top, y1 - top, top, Math.PI / 2, topSteps)
  arc(-h + bottom, y0 + bottom, bottom, Math.PI, 1)
  return out
}

interface Ring {
  z: number
  /** échelle de la largeur */
  w?: number
  /** abaissement du toit à cet endroit, m */
  drop?: number
  /** recul de la face selon la hauteur, m */
  lean?: (y: number) => number
}
/** Tend une peau entre des anneaux de même section, de l'arrière vers l'avant, et ferme les bouts. */
function loft(sec: P2[], rings: Ring[]): THREE.BufferGeometry {
  const n = sec.length
  const pos: number[] = []
  const yMax = Math.max(...sec.map((p) => p[1]))
  const yMid = (yMax + Math.min(...sec.map((p) => p[1]))) / 2
  const at = (r: Ring, i: number): [number, number, number] => {
    const [x, y] = sec[i % n]
    const yy = y > yMid ? y - (r.drop ?? 0) * ((y - yMid) / (yMax - yMid)) : y
    return [x * (r.w ?? 1), yy, r.z + (r.lean?.(yy) ?? 0)]
  }
  for (let k = 0; k + 1 < rings.length; k++) {
    for (let i = 0; i < n; i++) {
      const a = at(rings[k], i)
      const b = at(rings[k], i + 1)
      const c = at(rings[k + 1], i + 1)
      const d = at(rings[k + 1], i)
      pos.push(...a, ...b, ...c, ...a, ...c, ...d)
    }
  }
  for (const [r, front] of [[rings[0], false], [rings[rings.length - 1], true]] as const) {
    const c: [number, number, number] = [0, yMid, r.z + (r.lean?.(yMid) ?? 0) + (front ? 0.04 : -0.04)]
    for (let i = 0; i < n; i++) {
      const a = at(r, i)
      const b = at(r, i + 1)
      pos.push(...c, ...(front ? a : b), ...(front ? b : a))
    }
  }
  const g = new THREE.BufferGeometry()
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3))
  return toCreasedNormals(g, 0.65)
}

function box(w: number, h: number, l: number, x: number, y: number, z: number): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(w, h, l).toNonIndexed()
  g.translate(x, y + h / 2, z)
  g.deleteAttribute('uv')
  return g
}
/** Caisson de toit aux bouts biseautés. */
function fairing(w: number, h: number, l: number, y: number, z: number, bevel = 0.35) {
  return loft(section(w, y - 0.1, y + h, Math.min(0.12, h * 0.6), 0.02, 1), [
    { z: z - l / 2, drop: h * 0.8 }, { z: z - l / 2 + bevel }, { z: z + l / 2 - bevel }, { z: z + l / 2, drop: h * 0.8 },
  ])
}
function wheel(r: number, w: number, x: number, z: number, steps = 12) {
  const g = new THREE.CylinderGeometry(r, r, w, steps).toNonIndexed()
  g.rotateZ(Math.PI / 2)
  g.translate(x, r, z)
  g.deleteAttribute('uv')
  return g
}

/** Assemble les pièces ; `front` = distance de l'avant du véhicule entier à l'avant de cette voiture. */
function assemble(parts: [THREE.BufferGeometry, number][], length: number, front = 0, total = length) {
  for (const [g, part] of parts) {
    const p = g.getAttribute('position')
    const a = new Float32Array(p.count * 3)
    for (let i = 0; i < p.count; i++) a.set([part, front + length / 2 - p.getZ(i), total], i * 3)
    g.setAttribute('aPart', new THREE.BufferAttribute(a, 3))
  }
  const out = mergeGeometries(parts.map((p) => p[0]))
  out.computeBoundingSphere()
  return out
}
const slope = (from: number, k: number) => (y: number) => -Math.max(0, y - from) * k

export const BUS = { length: 12.2, width: 2.59, height: 3.05 }
/** Articulé : deux caisses reliées par un soufflet. */
export const ARTIC = { front: 10.9, rear: 7.6, gap: 0.4, total: 18.9 }

function busWheels(axles: number[]): [THREE.BufferGeometry, number][] {
  return axles.flatMap((z) => [-1, 1].map((s) => [wheel(0.49, 0.3, s * (BUS.width / 2 - 0.13), z), PART.wheel] as [THREE.BufferGeometry, number]))
}
const busSection = () => section(BUS.width, 0.32, BUS.height, 0.26, 0.06)
/** Nez de bus : pare-brise bombé et incliné. */
const busNose = (z: number): Ring[] => [{ z: z - 0.42 }, { z: z - 0.1, w: 0.965, drop: 0.05, lean: slope(1.15, 0.16) }, { z, w: 0.86, drop: 0.14, lean: slope(1.15, 0.19) }]
const busTail = (z: number): Ring[] => [{ z, w: 0.95, drop: 0.08 }, { z: z + 0.12 }]

function bus() {
  const L = BUS.length
  return assemble([
    [loft(busSection(), [...busTail(-L / 2), ...busNose(L / 2)]), PART.body],
    [fairing(1.9, 0.26, 3.2, BUS.height, -0.6), PART.white],
    [fairing(1.7, 0.2, 1.7, BUS.height, -L / 2 + 1.3), PART.white],
    ...busWheels([L / 2 - 2.88, L / 2 - 9.1]),
  ], L)
}
function articFront() {
  const L = ARTIC.front
  return assemble([
    [loft(busSection(), [{ z: -L / 2 }, ...busNose(L / 2)]), PART.body],
    [loft(section(2.3, 0.5, 2.95, 0.1, 0.05, 1), [{ z: -L / 2 - 0.7 }, { z: -L / 2 + 0.1 }]), PART.under],
    [fairing(1.9, 0.26, 3, BUS.height, 0.2), PART.white],
    ...busWheels([L / 2 - 2.88, L / 2 - 8.6]),
  ], L, 0, ARTIC.total)
}
function articRear() {
  const L = ARTIC.rear
  return assemble([
    [loft(busSection(), [...busTail(-L / 2), { z: L / 2 }]), PART.body],
    [fairing(1.7, 0.22, 2.4, BUS.height, -1.8), PART.white],
    ...busWheels([-L / 2 + 3.1]),
  ], L, ARTIC.total - L, ARTIC.total)
}

const bogies = (at: number, w: number): [THREE.BufferGeometry, number][] => [-at, at].map((z) => [box(w, 0.62, 2.7, 0, 0.08, z), PART.under])

export const AZUR = { mid: 16.81, end: 17.39, width: 2.51, height: 3.71 }
const metroSection = (w: number, h: number) => section(w, 0.5, h, 0.5, 0.12, 3)
function azurMid() {
  const L = AZUR.mid - 0.25
  return assemble([[loft(metroSection(2.51, 3.71), [{ z: -L / 2 }, { z: L / 2 }]), PART.body], [box(2.1, 2.5, 0.5, 0, 0.7, -L / 2 - 0.12), PART.under], ...bogies(5.6, 2)], L)
}
function azurEnd() {
  const L = AZUR.end - 0.12
  const f = L / 2
  return assemble([
    [loft(metroSection(2.51, 3.71), [{ z: -f }, { z: f - 1.1 }, { z: f - 0.45, w: 0.95, drop: 0.1, lean: slope(1.3, 0.1) }, { z: f, w: 0.8, drop: 0.32, lean: slope(1.2, 0.26) }]), PART.body],
    ...bogies(5.6, 2),
  ], L)
}
export const MR73 = { mid: 16.9, width: 2.5, height: 3.6 }
function mr73Mid() {
  const L = MR73.mid - 0.4
  return assemble([[loft(metroSection(2.5, 3.6), [{ z: -L / 2 }, { z: L / 2 }]), PART.body], [box(1.2, 2.2, 0.6, 0, 0.8, -L / 2 - 0.2), PART.under], ...bogies(5.6, 2)], L)
}
function mr73End() {
  const L = MR73.mid - 0.2
  const f = L / 2
  return assemble([
    [loft(metroSection(2.5, 3.6), [{ z: -f }, { z: f - 0.5 }, { z: f - 0.1, w: 0.96, drop: 0.06, lean: slope(1.5, 0.05) }, { z: f, w: 0.88, drop: 0.14, lean: slope(1.5, 0.08) }]), PART.body],
    ...bogies(5.6, 2),
  ], L)
}

export const REM = { car: 19.05, width: 2.94, height: 3.55 }
/** Une voiture de REM a toujours une cabine à un bout : deux voitures dos à dos forment une rame de 38 m. */
function rem() {
  const L = REM.car - 0.1
  const f = L / 2
  return assemble([
    [loft(section(REM.width, 0.32, REM.height, 0.42, 0.08), [
      { z: -f }, { z: f - 1.7 }, { z: f - 0.8, w: 0.965, lean: slope(0.9, 0.1) }, { z: f - 0.18, w: 0.87, drop: 0.22, lean: slope(0.9, 0.3) }, { z: f, w: 0.8, drop: 0.3, lean: slope(0.9, 0.34) },
    ]), PART.body],
    [box(2.5, 2.7, 0.5, 0, 0.5, -f - 0.1), PART.under],
    [fairing(1.9, 0.28, 3.6, REM.height, f - 4.4, 0.2), PART.grey],
    [fairing(1.9, 0.3, 1.7, REM.height, -1.2, 0.15), PART.grey],
    [fairing(1.9, 0.3, 1.7, REM.height, -3.5, 0.15), PART.grey],
    // pantographe replié en V : deux bras et l'archet
    [box(0.1, 0.08, 1.5, 0, REM.height + 0.42, -6.6).rotateX(0), PART.under],
    [box(1.5, 0.07, 0.12, 0, REM.height + 0.75, -7.3), PART.under],
    [box(0.1, 0.4, 0.1, 0, REM.height + 0.4, -7.3), PART.under],
    [box(1, 0.35, 0.8, 0, REM.height - 0.05, -6.1), PART.under],
    ...bogies(6.2, 2.3),
  ], L)
}

export const EXO = { coach: 25.91, loco: 21.8, width: 3.05, height: 4.42 }
const coachSection = () => section(EXO.width, 0.45, EXO.height, 0.62, 0.1)
function coach() {
  const L = EXO.coach - 0.6
  return assemble([[loft(coachSection(), [{ z: -L / 2 }, { z: L / 2 }]), PART.body], [box(1.3, 2.3, 0.9, 0, 1.1, -L / 2 - 0.3), PART.under], ...bogies(9.6, 2.5)], L)
}
function cab() {
  const L = EXO.coach - 0.4
  const f = L / 2
  return assemble([
    [loft(coachSection(), [{ z: -f }, { z: f - 0.9 }, { z: f - 0.2, w: 0.95, drop: 0.12, lean: slope(1.7, 0.09) }, { z: f, w: 0.84, drop: 0.24, lean: slope(1.7, 0.13) }]), PART.body],
    [box(1.8, 0.2, 0.5, 0, EXO.height - 0.12, f - 1.3), PART.under],
    ...bogies(9.6, 2.5),
  ], L)
}
/** Locomotive diesel générique : capot plus étroit derrière une cabine large, prises d'air sur le toit. */
function loco() {
  const L = EXO.loco - 0.5
  const f = L / 2
  return assemble([
    [loft(section(2.95, 0.55, 4.25, 0.5, 0.1), [{ z: -f, w: 0.95, drop: 0.15 }, { z: -f + 0.3 }, { z: f - 2 }, { z: f - 0.9, w: 0.97, drop: 0.1, lean: slope(2, 0.35) }, { z: f, w: 0.84, drop: 0.55, lean: slope(1.9, 0.62) }]), PART.body],
    [fairing(1.9, 0.22, 3.4, 4.25, -f + 3.2, 0.2), PART.grey],
    [fairing(1.7, 0.18, 4.2, 4.25, 0.6, 0.2), PART.grey],
    [box(2.5, 0.55, 4.6, 0, 0.3, 0), PART.under],
    ...bogies(7, 2.6),
  ], L)
}

export const BUILD = { bus, articFront, articRear, azurMid, azurEnd, mr73Mid, mr73End, rem, coach, cab, loco }
export type CarKind = keyof typeof BUILD
