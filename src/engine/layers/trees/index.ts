import * as THREE from 'three'
import type { Layer } from '../../types'

export default class TreesLayer implements Layer {
  readonly id = 'trees'
  readonly object = new THREE.Group()
}
