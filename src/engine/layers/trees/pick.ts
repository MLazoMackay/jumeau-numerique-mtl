import type * as THREE from 'three'
import type { Selection } from '../../../state/store'
import type { TileCtx } from '../../tiles/TileLayer'
import type { Pick } from '../../types'
import { drawn, keepTrees, shown } from './fade'
import type { TreeTile } from './index'

const SOURCE = ['Inventaire des arbres publics', 'OpenStreetMap', 'Relevé LiDAR 2023']
const TYPE = ['Feuillu', 'Conifère', 'Arbre colonnaire']
/** Au-delà, un arbre est trop petit à l'écran pour être visé */
const REACH = 1200

/** Premier houppier traversé par le rayon, parmi les arbres du LOD 0 que la densité laisse à l'écran. Le houppier est assimilé à un ellipsoïde. */
export function pickTree(p: Pick, tiles: (TileCtx & { object?: THREE.Object3D })[], species: string[], detail = 1, density = 1): { distance: number; selection: Selection } | null {
  const { origin: o, direction: d } = p.ray
  let best = REACH
  let hit: { t: TreeTile; i: number; key: string } | null = null
  for (const n of tiles) {
    if (n.lod !== 0 || !n.object) continue
    for (const m of n.object.children) {
      const t = m.userData as TreeTile & { clump: boolean }
      if (t.clump) continue
      const q = m.scale.x
      // Rangs triés : au-delà, la densité réduit l'arbre à rien
      const n1 = drawn(t.n, density, 1)
      for (let i = 0; i < n1; i++) {
        const h = t.A[i * 4] * 0.2
        const r = Math.max(1, t.A[i * 4 + 1] * 0.1)
        // Repère où l'ellipsoïde est une sphère de rayon 1
        const ry = Math.max(1, h * 0.42)
        const x = (o.x - n.object.position.x - t.P[i * 4] * q) / r
        const y = (o.y - t.P[i * 4 + 1] / 64 - h + ry) / ry
        const z = (o.z - n.object.position.z - t.P[i * 4 + 2] * q) / r
        const dx = d.x / r
        const dy = d.y / ry
        const dz = d.z / r
        const a = dx * dx + dy * dy + dz * dz
        const b = x * dx + y * dy + z * dz
        const disc = b * b - a * (x * x + y * y + z * z - 1)
        if (disc < 0) continue
        const s = (-b - Math.sqrt(disc)) / a
        if (s > 0 && s < best && shown(keepTrees(s / detail) * density, t.A[i * 4 + 3] / 255) > 0.3) {
          best = s
          hit = { t, i, key: n.key }
        }
      }
    }
  }
  if (!hit) return null
  const { t, i, key } = hit
  const k = t.A[i * 4 + 2]
  const name = species[(t.species?.[i] ?? 0) - 1]
  const dhp = t.dhp?.[i] ?? 0
  const lines = [{ label: 'Hauteur', value: `${Math.round(t.A[i * 4] * 0.2)} m` }]
  if (dhp) lines.push({ label: 'Diamètre du tronc', value: `${dhp} cm` })
  if (name) lines.push({ label: 'Type', value: TYPE[k & 3] })
  lines.push({ label: 'Source', value: SOURCE[(k >> 2) & 3] })
  return { distance: best, selection: { kind: 'arbre', id: `arbre-${key}-${i}`, title: name ?? TYPE[k & 3], lines } }
}
