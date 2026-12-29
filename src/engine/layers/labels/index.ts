import * as THREE from 'three'
import type { Layer } from '../../types'

export default class LabelsLayer implements Layer {
  readonly id = 'labels'
  readonly object = new THREE.Group()
}
