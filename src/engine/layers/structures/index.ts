import * as THREE from 'three'
import { cityMaterial } from '../../materials/city'
import { TileLayer } from '../../tiles/TileLayer'

/** Ponts, viaducs, voies surélevées et rails : un maillage par tuile. Données : pipeline/structures.py. */
export default class StructuresLayer extends TileLayer {
  constructor() {
    super({
      id: 'structures',
      rootLod: 2,
      refine: 2,
      // Plus loin, la couche `ground` (LOD 3) dessine les ponts à plat
      maxDistance: 14_000,
      cacheBytes: 12e6,
      build: (d, ctx) => {
        const g = new THREE.BufferGeometry()
        g.setAttribute('position', new THREE.BufferAttribute(d.arrays.position, 3))
        g.setAttribute('aClass', new THREE.BufferAttribute(d.arrays.aClass, 1))
        g.setIndex(new THREE.BufferAttribute(d.arrays.index, 1))
        g.computeBoundingSphere()
        const m = new THREE.Mesh(g, cityMaterial('ground'))
        const q = ctx.size / 32000
        m.scale.set(q, 1 / 64, q)
        m.castShadow = m.receiveShadow = true
        return m
      },
    })
  }
}
