import type * as THREE from 'three'
import type { Selection } from '../state/store'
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

/** Clic de l'utilisateur sur la carte. */
export interface Pick {
  ray: THREE.Ray
  /** position dans le canvas, pixels CSS */
  x: number
  y: number
  width: number
  height: number
  camera: THREE.PerspectiveCamera
}

/** Contrat de toute couche du moteur. Une couche ne lit l'état de l'interface que par `engine.view` et le store. */
export interface Layer {
  readonly id: string
  readonly object: THREE.Object3D
  init?(engine: Engine): Promise<void> | void
  update?(f: Frame): void
  /** nombre de téléchargements en cours, pour les captures et l'indicateur de chargement */
  pending?(): number
  /** renvoie ce qui se trouve sous le clic et sa distance à la caméra, ou null */
  pick?(p: Pick): { distance: number; selection: Selection } | null
  /** augmente quand la géométrie fixe affichée change : ombres et occlusion sont alors refaites */
  readonly version?: number
  /** vrai si la couche projette des ombres qui bougent d'elles-mêmes */
  readonly moving?: boolean
  dispose?(): void
}
