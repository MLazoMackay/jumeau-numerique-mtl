import type { Engine } from '../Engine'
import { BuildingLayer } from './buildings'

/** Ordre d'ajout des couches. Chaque couche vit dans son propre dossier et s'enregistre ici. */
export async function registerLayers(engine: Engine) {
  engine.add(new BuildingLayer())
}
