import * as THREE from 'three'
import type { Layer } from '../../types'

export default class StructuresLayer implements Layer {
  readonly id = 'structures'
  readonly object = new THREE.Group()
}
