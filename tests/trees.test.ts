import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { drawn, KEEP1, keepClumps, keepTrees, shown } from '../src/engine/layers/trees/fade'
import { type Level, treeGeometry } from '../src/engine/layers/trees/geometry'
import { pickTree } from '../src/engine/layers/trees/pick'

describe('densité des arbres selon la distance', () => {
  it('montre tout de près et ne remonte jamais en s’éloignant', () => {
    expect(shown(keepTrees(0), 1)).toBe(1)
    expect(shown(keepClumps(0), 1)).toBe(1)
    for (let d = 0; d < 9000; d += 50) expect(keepTrees(d + 50)).toBeLessThanOrEqual(keepTrees(d))
  })
  it('a retiré, avant le passage au LOD 1, tous les arbres que ce niveau ne contient pas', () => {
    for (let r = KEEP1; r <= 1; r += 0.01) expect(shown(keepTrees(2400), r)).toBeCloseTo(0, 6)
  })
  it('ne coupe aucune instance encore visible', () => {
    const n = 997
    for (const [span, d0] of [[1, 0], [KEEP1, 2400]])
      for (let d = d0; d < 5000; d += 170) {
        const k = keepTrees(d)
        const count = drawn(n, k, span)
        for (let i = count; i < n; i++) expect(shown(k, (span * (i + 0.5)) / n)).toBeLessThan(0.02)
      }
  })
})

describe('géométrie des arbres', () => {
  const g = treeGeometry()
  const tri = (l: Level) => g.range[l][1] / 3
  it('respecte le budget de triangles', () => {
    expect(tri('near')).toBeGreaterThanOrEqual(80)
    expect(tri('near')).toBeLessThanOrEqual(150)
    expect(tri('mid')).toBeLessThanOrEqual(45)
    expect(tri('far')).toBeLessThanOrEqual(16)
    expect(tri('dome')).toBeLessThanOrEqual(24)
  })
  it.each(['position', 'aCone'] as const)('tourne toutes les faces vers l’extérieur (%s)', (name) => {
    const p = g.attributes[name]
    const nor = g.attributes[name === 'position' ? 'normal' : 'aConeN']
    const [a, b, c, n, m] = Array.from({ length: 5 }, () => new THREE.Vector3())
    for (let i = 0; i < g.index.count; i += 3) {
      const [x, y, z] = [0, 1, 2].map((k) => g.index.getX(i + k))
      a.fromBufferAttribute(p, x)
      b.fromBufferAttribute(p, y).sub(a)
      c.fromBufferAttribute(p, z).sub(a)
      m.set(0, 0, 0)
      for (const v of [x, y, z]) m.add(n.fromBufferAttribute(nor, v))
      expect(b.cross(c).dot(m)).toBeGreaterThan(-1e-4)
    }
  })
})

describe('sélection d’un arbre', () => {
  it('nomme le premier houppier traversé', () => {
    const mesh = new THREE.Mesh()
    mesh.scale.set(1 / 64, 1 / 64, 1 / 64)
    // Deux arbres de 10 m à 100 m et 140 m au nord de la caméra, altitude 20 m
    mesh.userData = { n: 2, P: new Int16Array([0, 20 * 64, -140 * 64, 1, 0, 20 * 64, -100 * 64, 1]), A: new Uint8Array([50, 30, 0, 0, 50, 30, 0, 255]), species: new Uint16Array([1, 2]), dhp: new Uint8Array([10, 35]), clump: false }
    const object = new THREE.Group()
    object.position.set(500, 0, -500)
    object.add(mesh)
    const ray = new THREE.Ray(new THREE.Vector3(500, 26, -500), new THREE.Vector3(0, 0, -1))
    const tiles = [{ lod: 0, size: 500, tx: 0, ty: 0, key: '0_0', object }]
    const p = { ray, x: 0, y: 0, width: 1, height: 1, camera: new THREE.PerspectiveCamera() }
    const hit = pickTree(p, tiles, ['Érable rouge', 'Orme d’Amérique'])!
    expect(hit.selection.title).toBe('Orme d’Amérique')
    expect(hit.distance).toBeGreaterThan(95)
    expect(hit.distance).toBeLessThan(100)
    // Densité réduite : le plus proche, de rang 1, n'est plus à l'écran, et on touche celui qui est derrière
    expect(pickTree(p, tiles, ['Érable rouge', 'Orme d’Amérique'], 1, 0.5)!.selection.title).toBe('Érable rouge')
    expect(pickTree(p, tiles, [], 1, 0)).toBeNull()
    ray.direction.set(0, 1, 0)
    expect(pickTree(p, tiles, [])).toBeNull()
  })
})
