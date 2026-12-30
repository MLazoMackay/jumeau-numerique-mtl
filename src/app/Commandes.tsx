import { House, Maximize, Minimize, Minus, Plus } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useApp } from '../state/store'
import { useImage } from './lib/moteur'
import { NORD_MTL } from './lib/soleil'
import { ACCUEIL, engine } from './Map'
import { Partage } from './Partage'
import { BoutonIcone } from './ui/controles'

/** Zoom centré sur la cible de la caméra, donc sur le milieu de la zone libre et non du canvas. */
function zoomer(f: number) {
  if (engine) engine.rig.goal.distance *= f
}

/** Aiguille vers le nord vrai, et un point sur le « nord » montréalais. Un clic oriente vers l'un, puis vers l'autre. */
function Boussole() {
  const g = useRef<SVGGElement>(null)
  const vu = useRef(NaN)
  const auNord = useApp((s) => s.live.heading < 1 || s.live.heading > 359)
  useImage((e) => {
    const h = Math.round(e.rig.now.heading * 10) / 10
    if (h === vu.current) return
    vu.current = h
    g.current?.setAttribute('transform', `rotate(${-h})`)
  })
  return (
    <BoutonIcone nom={auNord ? 'Orienter vers le nord de Montréal' : 'Orienter vers le nord vrai'} cote="left" onClick={() => engine?.flyTo({ heading: auNord ? NORD_MTL : 0 }, 0.7)}>
      <svg viewBox="-16 -16 32 32" width="32" height="32" aria-hidden="true">
        <g ref={g}>
          <circle r="14.5" fill="none" stroke="var(--line)" strokeWidth="1.5" />
          <circle r="2" cy="-14.5" transform={`rotate(${NORD_MTL})`} fill="var(--edge)" />
          <path d="M0 -10 3.8 0H-3.8Z" fill="var(--nord)" />
          <path d="M0 10 3.8 0H-3.8Z" fill="var(--edge)" />
        </g>
      </svg>
    </BoutonIcone>
  )
}

function Inclinaison() {
  const plat = useApp((s) => s.live.pitch < 8)
  return (
    <BoutonIcone nom={plat ? 'Voir en relief' : 'Voir du dessus'} cote="left" onClick={() => engine?.flyTo({ pitch: plat ? ACCUEIL.pitch : 0 }, 0.8)} className="text-note font-bold">
      {plat ? '3D' : '2D'}
    </BoutonIcone>
  )
}

function PleinEcran() {
  const [oui, setOui] = useState(false)
  useEffect(() => {
    const f = () => setOui(!!document.fullscreenElement)
    document.addEventListener('fullscreenchange', f)
    return () => document.removeEventListener('fullscreenchange', f)
  }, [])
  if (!document.fullscreenEnabled) return null
  return (
    <BoutonIcone nom={oui ? 'Quitter le plein écran' : 'Plein écran'} cote="left" onClick={() => void (oui ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => {})} className="secondaire max-md:hidden">
      {oui ? <Minimize size={18} strokeWidth={1.75} /> : <Maximize size={18} strokeWidth={1.75} />}
    </BoutonIcone>
  )
}

/** Carte flottante en bas à droite ; sur téléphone, sous la recherche, avec le partage que le rail n'offre pas. */
export function Commandes() {
  return (
    <div role="group" aria-label="Commandes de la carte" className="commandes flotte flex flex-col p-1">
      <Boussole />
      <BoutonIcone nom="Zoom avant" cote="left" onClick={() => zoomer(0.6)} className="max-md:hidden"><Plus size={20} strokeWidth={1.75} /></BoutonIcone>
      <BoutonIcone nom="Zoom arrière" cote="left" onClick={() => zoomer(1 / 0.6)} className="max-md:hidden"><Minus size={20} strokeWidth={1.75} /></BoutonIcone>
      <Inclinaison />
      <hr className="secondaire mx-1.5 my-1 border-line" />
      <BoutonIcone nom="Vue initiale" cote="left" onClick={() => engine?.flyTo(ACCUEIL)} className="secondaire"><House size={18} strokeWidth={1.75} /></BoutonIcone>
      <PleinEcran />
      <div className="md:hidden"><Partage cote="left" bouton={(p) => <BoutonIcone nom={'Partager\u00A0: copier le lien de cette vue'} cote="left" {...p} />} /></div>
    </div>
  )
}
