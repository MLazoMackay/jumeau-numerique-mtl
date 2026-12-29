import type * as THREE from 'three'
import type { Engine } from './Engine'

/** Transmis à chaque couche, une fois par image. */
export interface Frame {
  /** secondes réelles écoulées depuis l'image précédente, bornées à 0,1 */
  dt: number
  /** heure simulée (ms epoch), celle qui pilote le soleil réel et les véhicules */
  simTime: number
  camera: THREE.PerspectiveCamera
  /** distance caméra-cible en mètres : la mesure de zoom de toute l'app */
  distance: number
  engine: Engine
}

/** Contrat de toute couche du moteur. Une couche ne lit l'état de l'interface que par `engine.view`. */
export interface Layer {
  readonly id: string
  readonly object: THREE.Object3D
  init?(engine: Engine): Promise<void> | void
  update?(f: Frame): void
  /** nombre de téléchargements en cours, pour les captures et l'indicateur de chargement */
  pending?(): number
  dispose?(): void
}
