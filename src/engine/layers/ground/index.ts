import * as THREE from 'three'
import type { Engine } from '../../Engine'
import { TileLayer } from '../../tiles/TileLayer'
import { groundMaterial, loadRelief } from './material'

/** Sol : une partition plane par tuile, un appel de dessin chacune. Données : pipeline/ground. */
export default class GroundLayer extends TileLayer {
  constructor() {
    super({
      id: 'ground',
      refine: 1.7,
      cacheBytes: 45e6,
      build: (d, ctx) => {
        const g = new THREE.BufferGeometry()
        g.setAttribute('position', new THREE.BufferAttribute(d.arrays.position, 3))
        g.setAttribute('aClass', new THREE.BufferAttribute(d.arrays.aClass, 1))
        g.setIndex(new THREE.BufferAttribute(d.arrays.index, 1))
        // Les données ne servent qu'une fois : le GPU en garde la seule copie
        for (const a of [g.attributes.position, g.attributes.aClass, g.index!]) (a as THREE.BufferAttribute).onUpload(release)
        const q = ctx.size / 32000
        const { ymin, ymax } = d.meta
        const mid = ((ymin + ymax) / 2) * 64
        g.boundingBox = new THREE.Box3(new THREE.Vector3(-16000, ymin * 64, -16000), new THREE.Vector3(16000, ymax * 64, 16000))
        const r = Math.hypot(ctx.size * 0.7072, (ymax - ymin) / 2) / q // q >= 1/64 : la plus grande échelle du mesh
        g.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, mid, 0), r)
        const m = new THREE.Mesh(g, groundMaterial())
        m.scale.set(q, 1 / 64, q)
        m.receiveShadow = true
        return m
      },
    })
  }

  override async init(engine: Engine) {
    loadRelief(engine)
    await super.init(engine)
  }
}

function release(this: THREE.BufferAttribute) {
  ;(this as { array: unknown }).array = new (this.array.constructor as Uint8ArrayConstructor)(0)
}
