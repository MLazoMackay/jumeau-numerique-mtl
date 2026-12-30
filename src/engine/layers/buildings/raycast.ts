import type { TypedArray } from '../../tiles/codec'

/** Rayon exprimé dans le repère quantifié de la tuile. `t` reste celui du rayon d'origine (transformation affine). */
export interface LocalRay {
  ox: number
  oy: number
  oz: number
  dx: number
  dy: number
  dz: number
}

/** Le rayon touche-t-il la boîte [x0, y0, z0, x1, y1, z1] avant `max` ? */
export function hitsBox(r: LocalRay, b: ArrayLike<number>, max = Infinity) {
  let a = 0
  let z = max
  const o = [r.ox, r.oy, r.oz]
  const d = [r.dx, r.dy, r.dz]
  for (let i = 0; i < 3; i++) {
    if (Math.abs(d[i]) < 1e-12) {
      if (o[i] < b[i] || o[i] > b[i + 3]) return false
      continue
    }
    const u = (b[i] - o[i]) / d[i]
    const v = (b[i + 3] - o[i]) / d[i]
    a = Math.max(a, Math.min(u, v))
    z = Math.min(z, Math.max(u, v))
  }
  return a <= z
}

/** Triangle le plus proche vu de face (Möller-Trumbore). Renvoie sa position dans `index` et sa distance, ou null. */
export function raycast(r: LocalRay, position: TypedArray, index: TypedArray, max = Infinity): { at: number; t: number } | null {
  let at = -1
  let best = max
  const { ox, oy, oz, dx, dy, dz } = r
  for (let i = 0; i < index.length; i += 3) {
    const a = index[i] * 3
    const b = index[i + 1] * 3
    const c = index[i + 2] * 3
    const ax = position[a], ay = position[a + 1], az = position[a + 2]
    const ux = position[b] - ax, uy = position[b + 1] - ay, uz = position[b + 2] - az
    const vx = position[c] - ax, vy = position[c + 1] - ay, vz = position[c + 2] - az
    const px = dy * vz - dz * vy, py = dz * vx - dx * vz, pz = dx * vy - dy * vx
    const det = ux * px + uy * py + uz * pz
    if (det <= 1e-9) continue
    const sx = ox - ax, sy = oy - ay, sz = oz - az
    const u = sx * px + sy * py + sz * pz
    if (u < 0 || u > det) continue
    const qx = sy * uz - sz * uy, qy = sz * ux - sx * uz, qz = sx * uy - sy * ux
    const v = dx * qx + dy * qy + dz * qz
    if (v < 0 || u + v > det) continue
    const t = (vx * qx + vy * qy + vz * qz) / det
    if (t > 0 && t < best) {
      best = t
      at = i
    }
  }
  return at < 0 ? null : { at, t: best }
}

/** Bâtiment qui possède la position `at` de l'index. `end` : fins cumulées, croissantes. */
export function ownerOf(end: TypedArray, at: number) {
  let lo = 0
  let hi = end.length - 1
  while (lo < hi) {
    const m = (lo + hi) >> 1
    if (end[m] > at) hi = m
    else lo = m + 1
  }
  return lo
}
