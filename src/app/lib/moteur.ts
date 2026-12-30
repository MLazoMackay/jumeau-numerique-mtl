import { useEffect, useRef, useState } from 'react'
import type { Engine } from '../../engine/Engine'
import { engine } from '../Map'

/**
 * Le moteur 3D (et three) se charge après l'interface : la coquille s'affiche tout de suite.
 * L'interface lit ici ce dont elle a besoin (soleils et palettes des ambiances) sans importer three elle-même.
 */
const charger = async () => {
  const [{ Engine }, { applyHash, currentHash }, { registerLayers }, { PRESET_SUN }, { MOODS }] = await Promise.all([
    import('../../engine/Engine'), import('../../engine/hash'), import('../../engine/layers'), import('../../engine/lighting/Lighting'), import('../../engine/lighting/palette'),
  ])
  return { Engine, applyHash, currentHash, registerLayers, PRESET_SUN, MOODS }
}
export type Modules = Awaited<ReturnType<typeof charger>>
let promesse: Promise<Modules> | undefined
let pret: Modules | null = null
export const moteur = () => (promesse ??= charger().then((m) => (pret = m)))

export function useMoteur() {
  const [m, setM] = useState(pret)
  useEffect(() => {
    let monte = true
    if (!m) moteur().then((x) => monte && setM(x), () => {})
    return () => { monte = false }
  }, [m])
  return m
}

/** Appelle `f` à chaque image, hors de React. `f` compare avant d'écrire dans le DOM. */
export function useImage(f: (e: Engine) => void) {
  const ref = useRef(f)
  ref.current = f
  useEffect(() => {
    let id = 0
    const t = () => {
      id = requestAnimationFrame(t)
      if (engine) ref.current(engine)
    }
    t()
    return () => cancelAnimationFrame(id)
  }, [])
}
