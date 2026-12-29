import * as THREE from 'three'
import type { Engine } from '../../Engine'
import { cityMaterial } from '../../materials/city'
import { TileLayer } from '../../tiles/TileLayer'

export class BuildingLayer extends TileLayer {
  constructor() {
    super({
      id: 'buildings',
      build: ({ arrays: a, meta }, ctx) => {
        const g = new THREE.BufferGeometry()
        g.setAttribute('position', new THREE.BufferAttribute(a.position, 3))
        g.setAttribute('aClass', new THREE.BufferAttribute(a.aClass, 1))
        g.setAttribute('aSeed', new THREE.BufferAttribute(a.aSeed, 1))
        g.setAttribute('aH', new THREE.BufferAttribute(a.aH, 1))
        g.setIndex(new THREE.BufferAttribute(a.index as Uint32Array, 1))
        const q = ctx.size / 32000
        const r = ctx.size * 0.75
        const mid = ((meta.ymin + meta.ymax) / 2) * 64
        g.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, mid, 0), Math.max(r / q, (meta.ymax - meta.ymin) * 40))
        const m = new THREE.Mesh(g, cityMaterial('building'))
        m.scale.set(q, 1 / 64, q)
        m.castShadow = m.receiveShadow = true
        return m
      },
    })
  }
  override async init(e: Engine) {
    await super.init(e)
  }
}
