import type { Engine } from '../Engine'
import type { Layer } from '../types'

/** Ordre d'ajout des couches. Une couche = un dossier dont index.ts exporte la classe par défaut. */
const LAYERS: Record<string, () => Promise<{ default: new () => Layer }>> = {
  ground: () => import('./ground'),
  structures: () => import('./structures'),
  buildings: () => import('./buildings'),
  landmarks: () => import('./landmarks'),
  trees: () => import('./trees'),
  labels: () => import('./labels'),
  transit: () => import('./transit'),
}

/** Une couche défaillante est signalée sans empêcher les autres. `#...&couches=ground,trees` limite le chargement. */
export async function registerLayers(engine: Engine) {
  const only = new URLSearchParams(location.hash.slice(1)).get('couches')?.split(',')
  const found = await Promise.all(
    Object.entries(LAYERS)
      .filter(([id]) => !only || only.includes(id))
      .map(async ([id, load]) => {
        try {
          return new (await load()).default()
        } catch (e) {
          console.error(`Couche ${id}`, e)
          return null
        }
      }),
  )
  for (const l of found) if (l) engine.add(l)
}
