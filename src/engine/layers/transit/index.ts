import * as THREE from 'three'
import type { Layer } from '../../types'

export default class TransitLayer implements Layer {
  readonly id = 'transit'
  readonly object = new THREE.Group()
}
