import { useEffect, useRef, useState } from 'react'
import type { Engine } from '../engine/Engine'
import { useApp } from '../state/store'
import { Depart } from './Depart'
import { locaux, parametres } from './lib/lien'
import { type Modules, moteur } from './lib/moteur'
import { Panne } from './Panne'

export let engine: Engine | null = null

/** Vue d'arrivée : le centre-ville depuis le fleuve, face au « nord » montréalais, le mont Royal au fond. */
export const ACCUEIL = { x: 120, y: 60, distance: 2600, heading: 303, pitch: 60 }

/** Lien complet de la vue courante. */
export const lienCourant = (m: Modules, e: Engine) => m.currentHash(e) + parametres(useApp.getState(), m.PRESET_SUN)

const webgl2 = () => {
  try {
    return !!document.createElement('canvas').getContext('webgl2')
  } catch {
    return false
  }
}

const cadre = { x: 0, y: 0, raf: 0 }
function appliquerCadre() {
  if (!engine) return
  const { clientWidth: w, clientHeight: h } = engine.el
  if (w && h) engine.rig.camera.setViewOffset(w, h, -cadre.x, cadre.y, w, h)
}
/** Même durée et même courbe que --duree et --glide dans styles.css : la carte glisse avec la zone libre, au pixel près. */
const DUREE = 280
export function glisse(x: number) {
  if (x >= 1) return 1
  let [a, b] = [0, 1]
  for (let i = 0; i < 24; i++) {
    const s = (a + b) / 2
    if (3 * (1 - s) ** 2 * s * 0.32 + s ** 3 < x) a = s
    else b = s
  }
  return 3 * (1 - a) ** 2 * a * 0.72 + 3 * (1 - a) * a ** 2 + a ** 3
}
/** Recentre la caméra dans la zone que les panneaux laissent libre, sans jamais redimensionner le canvas. Valeurs en pixels masqués. */
export function cadrer(gauche: number, bas: number) {
  cancelAnimationFrame(cadre.raf)
  const de = { x: cadre.x, y: cadre.y }
  const duree = matchMedia('(prefers-reduced-motion: reduce)').matches ? 1 : DUREE
  let t0 = 0
  let images = 0
  const pas = (t: number) => {
    // Une transition CSS compte son temps à partir de la deuxième image : la carte fait de même, sinon elle partirait devant
    if (images++ < 2) t0 = t
    const k = glisse((t - t0) / duree)
    cadre.x = de.x + (gauche / 2 - de.x) * k
    cadre.y = de.y + (bas / 2 - de.y) * k
    appliquerCadre()
    if (k < 1) cadre.raf = requestAnimationFrame(pas)
  }
  cadre.raf = requestAnimationFrame(pas)
}

/** Monte le moteur 3D. React ne redessine jamais la carte : tout passe par le store. */
export function MapView({ accueil }: { accueil: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  const [panne, setPanne] = useState<'webgl' | 'perdu' | 'erreur' | null>(null)
  useEffect(() => {
    let mort = false
    let e: Engine | null = null
    let lien = 0
    const ac = new AbortController()
    const ro = new ResizeObserver(appliquerCadre)
    moteur().then(async (m) => {
      if (mort) return
      if (!webgl2()) return setPanne('webgl')
      e = engine = new m.Engine(ref.current!)
      ;(window as unknown as { __mtl: Engine }).__mtl = e
      e.rig.set(ACCUEIL)
      m.applyHash(e, location.hash)
      appliquerCadre()
      ro.observe(ref.current!)
      const carte = e.renderer.domElement
      carte.addEventListener('webglcontextlost', () => setPanne('perdu'), { signal: ac.signal })
      // L'anneau de focus entoure toute la carte : un clic l'éteint, et seules les touches qui mènent à la carte ou la déplacent le rallument.
      // Un raccourci (Ctrl B, Espace) n'y change rien.
      carte.addEventListener('pointerdown', () => { carte.dataset.souris = '' }, { signal: ac.signal, capture: true })
      window.addEventListener('keydown', (t) => {
        if (!t.ctrlKey && !t.metaKey && !t.altKey && (t.key === 'Tab' || (t.target === carte && /^(Arrow|[+\-=_]$)/.test(t.key)))) delete carte.dataset.souris
      }, { signal: ac.signal, capture: true })
      window.addEventListener('hashchange', () => e && m.applyHash(e, location.hash), { signal: ac.signal })
      await m.registerLayers(e)
      if (mort) return
      await e.start()
      // L'adresse suit la vue, au plus une fois par seconde et seulement caméra au repos
      const garder = locaux(location.hash)
      lien = window.setInterval(() => {
        if (!e || e.rig.moving || document.hidden) return
        const h = lienCourant(m, e) + garder
        if (h !== location.hash) history.replaceState(null, '', h)
      }, 1000)
    }).catch((err) => {
      console.error(err)
      if (!mort) setPanne('erreur')
    })
    return () => {
      mort = true
      ac.abort()
      ro.disconnect()
      clearInterval(lien)
      e?.dispose()
      if (engine === e) engine = null
    }
  }, [])
  return (
    <>
      <div ref={ref} className="absolute inset-0" />
      {!panne ? accueil && <Depart /> : (
        <div className={`absolute inset-0 z-[1] ${panne === 'perdu' ? '' : 'bg-surface-2'}`}>
          <div className="scene"><Panne cause={panne} /></div>
        </div>
      )}
    </>
  )
}
