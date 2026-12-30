import type { Engine } from '../Engine'
import { Coupure } from '../tiles/codec'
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
        let layer: Layer | undefined
        // Un script non livré se redemande aussi. Certains navigateurs gardent l'échec en mémoire : on n'insiste pas sans fin.
        const read = () => load().catch((e: Error) => Promise.reject(/import/i.test(e.message) ? new Coupure(e.message) : e))
        await engine.persist(`Couche ${id}`, async () => void (layer = new (await read()).default()), 5)
        return layer
      }),
  )
  for (const l of found) if (l) engine.add(l)
}
