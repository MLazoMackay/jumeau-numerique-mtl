import * as THREE from 'three'
import type { Layer } from '../../types'

export default class GroundLayer implements Layer {
  readonly id = 'ground'
  readonly object = new THREE.Group()
}
