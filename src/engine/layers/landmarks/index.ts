import * as THREE from 'three'
import type { Layer } from '../../types'

export default class LandmarksLayer implements Layer {
  readonly id = 'landmarks'
  readonly object = new THREE.Group()
}
