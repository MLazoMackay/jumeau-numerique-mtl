/**
 * Coordonnées de la scène, identiques à pipeline/common/geo.py.
 * Local : lx = E - 300000, ly = N - 5040000 en MTM zone 8 (EPSG:2950), z = altitude.
 * three.js : x = lx (est), y = altitude, z = -ly (sud).
 */
export const ORIGIN_E = 300_000
export const ORIGIN_N = 5_040_000

const A = 6378137
const F = 1 / 298.257222101
const K0 = 0.9999
const FE = 304_800
const LON0 = (-73.5 * Math.PI) / 180
const N = F / (2 - F)
const AR = (A / (1 + N)) * (1 + N ** 2 / 4 + N ** 4 / 64)
const ALPHA = [N / 2 - (2 / 3) * N ** 2 + (5 / 16) * N ** 3, (13 / 48) * N ** 2 - (3 / 5) * N ** 3, (61 / 240) * N ** 3]
const BETA = [N / 2 - (2 / 3) * N ** 2 + (37 / 96) * N ** 3, (1 / 48) * N ** 2 + (1 / 15) * N ** 3, (17 / 480) * N ** 3]
const DELTA = [2 * N - (2 / 3) * N ** 2 - 2 * N ** 3, (7 / 3) * N ** 2 - (8 / 5) * N ** 3, (56 / 15) * N ** 3]
const E2N = (2 * Math.sqrt(N)) / (1 + N)

export function lonLatToLocal(lon: number, lat: number): [number, number] {
  const phi = (lat * Math.PI) / 180
  const dl = (lon * Math.PI) / 180 - LON0
  const s = Math.sin(phi)
  const t = Math.sinh(Math.atanh(s) - E2N * Math.atanh(E2N * s))
  const xi = Math.atan2(t, Math.cos(dl))
  const eta = Math.atanh(Math.sin(dl) / Math.sqrt(1 + t * t))
  let x = eta
  let y = xi
  ALPHA.forEach((a, i) => {
    const j = 2 * (i + 1)
    x += a * Math.cos(j * xi) * Math.sinh(j * eta)
    y += a * Math.sin(j * xi) * Math.cosh(j * eta)
  })
  return [FE + K0 * AR * x - ORIGIN_E, K0 * AR * y - ORIGIN_N]
}

export function localToLonLat(lx: number, ly: number): [number, number] {
  const xi = (ly + ORIGIN_N) / (K0 * AR)
  const eta = (lx + ORIGIN_E - FE) / (K0 * AR)
  let x = xi
  let e = eta
  BETA.forEach((b, i) => {
    const j = 2 * (i + 1)
    x -= b * Math.sin(j * xi) * Math.cosh(j * eta)
    e -= b * Math.cos(j * xi) * Math.sinh(j * eta)
  })
  const chi = Math.asin(Math.sin(x) / Math.cosh(e))
  let phi = chi
  DELTA.forEach((d, i) => (phi += d * Math.sin(2 * (i + 1) * chi)))
  return [((LON0 + Math.atan2(Math.sinh(e), Math.cos(x))) * 180) / Math.PI, (phi * 180) / Math.PI]
}

/** Repères utiles (lx, ly calculés à la demande). */
export const PLACES = {
  centreVille: [-73.5686, 45.5017],
  mile_end: [-73.6, 45.5235],
  stade: [-73.5516, 45.558],
  vieuxMontreal: [-73.5545, 45.5048],
} as const satisfies Record<string, readonly [number, number]>
