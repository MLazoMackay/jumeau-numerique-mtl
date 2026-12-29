import { useEffect, useRef } from 'react'
import { applyHash } from '../engine/hash'
import { Engine } from '../engine/Engine'
import { registerLayers } from '../engine/layers'

export let engine: Engine | null = null

/** Monte le moteur 3D. React ne redessine jamais la carte : tout passe par le store. */
export function MapView() {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const e = new Engine(ref.current!)
    engine = e
    ;(window as unknown as { __mtl: Engine }).__mtl = e
    applyHash(e, location.hash)
    let dead = false
    void registerLayers(e).then(() => { if (!dead) return e.start() })
    return () => {
      dead = true
      e.dispose()
      engine = null
    }
  }, [])
  return <div ref={ref} className="absolute inset-0" />
}
