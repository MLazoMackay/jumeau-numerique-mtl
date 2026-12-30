import { Tooltip } from '@base-ui/react/tooltip'
import { useEffect, useLayoutEffect } from 'react'
import { useApp } from '../state/store'
import { Commandes } from './Commandes'
import { occupe } from './lib/clavier'
import { basculerPanneau, ouvrirPanneau } from './lib/panneau'
import { restaurer } from './lib/prefs'
import { cadrer, MapView } from './Map'
import { Garde } from './Panne'
import { PANNEAUX } from './panels'
import { Pied } from './Pied'
import { Rail, Tiroir } from './Rail'
import { Recherche } from './Recherche'
import { FicheSelection, RappelSuivi } from './Selection'
import { BarreTemps, basculerLecture } from './Temps'

restaurer(PANNEAUX.map((p) => p.id))
/** `&ui=0` dans le lien : la carte seule, avec son attribution. Pour les captures et l'intégration dans une autre page. */
const SEULE = /[#&]ui=0/.test(location.hash)

/** Le thème suit la lumière de la scène, sauf choix contraire. */
function Theme() {
  const sombre = useApp((s) => (s.ui.theme === 'auto' ? s.live.dark : s.ui.theme === 'sombre'))
  useEffect(() => {
    document.documentElement.dataset.theme = sombre ? 'sombre' : 'clair'
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', sombre ? '#1B2130' : '#FCFDFE')
  }, [sombre])
  return null
}

/** Largeurs du rail et du panneau, les mêmes que --rail et --panneau dans styles.css. */
const RAIL = 56
const PANNEAU = 320

/** Garde la cible de la caméra au milieu de ce que l'interface laisse voir. Avant la peinture : la zone libre part en même temps que le tiroir. */
function Cadrage() {
  const ouvert = useApp((s) => s.ui.panel !== null)
  useLayoutEffect(() => {
    document.documentElement.dataset.panneau = ouvert ? 'ouvert' : 'ferme'
    const f = () => {
      if (innerWidth >= 768) cadrer(ouvert ? RAIL + PANNEAU : RAIL, 0)
      else cadrer(0, 56 + (ouvert ? innerHeight * 0.48 : 100))
    }
    f()
    addEventListener('resize', f)
    return () => removeEventListener('resize', f)
  }, [ouvert])
  return null
}

function Raccourcis() {
  useEffect(() => {
    const f = (e: KeyboardEvent) => {
      if (e.repeat || e.defaultPrevented) return
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'b' && !occupe(e)) {
        e.preventDefault()
        return basculerPanneau()
      }
      // Les autres seulement quand rien n'a le focus, ou la carte : jamais à la place d'un contrôle
      const a = document.activeElement
      if (a !== document.body && !(a instanceof HTMLCanvasElement)) return
      if (e.key === 'Escape') ouvrirPanneau(null)
      if (e.key !== ' ') return
      e.preventDefault()
      basculerLecture()
    }
    addEventListener('keydown', f)
    return () => removeEventListener('keydown', f)
  }, [])
  return null
}

function Interface() {
  return (
    <div data-ui className="contents">
      <Rail />
      <Tiroir />
      <div className="scene">
        <div className="tete">
          <Recherche />
          <RappelSuivi />
        </div>
        <FicheSelection />
        <BarreTemps />
        <Commandes />
        <Pied />
      </div>
      <Cadrage />
      <Raccourcis />
    </div>
  )
}

export function App() {
  return (
    <main className="relative h-full w-full overflow-hidden">
      <Theme />
      <MapView accueil={!SEULE} />
      <Garde>
        <Tooltip.Provider delay={450}>
          {SEULE ? <div data-ui><Pied seul /></div> : <Interface />}
        </Tooltip.Provider>
      </Garde>
    </main>
  )
}
