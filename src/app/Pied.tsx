import { useRef } from 'react'
import { useApp } from '../state/store'
import { distance, echelle } from './lib/format'
import { useImage } from './lib/moteur'
import { Sources } from './Sources'

/** Échelle au centre de la vue, écrite directement dans le DOM pour suivre le zoom sans rendu React. */
function Echelle() {
  const boite = useRef<HTMLSpanElement>(null)
  const barre = useRef<HTMLSpanElement>(null)
  const texte = useRef<HTMLSpanElement>(null)
  const vu = useRef(0)
  useImage((e) => {
    const c = e.rig.camera
    const mpp = (2 * e.rig.now.distance * Math.tan((c.fov * Math.PI) / 360)) / e.el.clientHeight
    if (Math.abs(mpp / vu.current - 1) < 0.004 || !barre.current) return
    vu.current = mpp
    boite.current!.hidden = false
    const { longueur, pixels } = echelle(mpp, 88)
    barre.current.style.width = `${pixels.toFixed(1)}px`
    const t = distance(longueur)
    if (texte.current!.textContent !== t) texte.current!.textContent = t
  })
  return (
    <span ref={boite} hidden className="flex shrink-0 items-center gap-1.5 [&[hidden]]:hidden" title="Échelle au centre de la vue">
      <span ref={barre} className="barre h-1.5 border-[1.5px] border-t-0 border-current" />
      <span ref={texte} className="whitespace-nowrap" />
    </span>
  )
}

/** Dernière ligne de la carte, sous tout ce qui flotte : où l'on est et l'échelle à gauche, l'attribution toujours visible à droite. */
export function Pied({ seul = false }: { seul?: boolean }) {
  const lieu = useApp((s) => s.live.place)
  return (
    <div className="pied pointer-events-none! flex items-center justify-between gap-4 text-axis text-ink">
      {seul ? <span /> : (
        <div className="flex min-w-0 items-center gap-2.5">
          {lieu && <span className="max-w-44 truncate font-semibold @max-[720px]/scene:hidden">{lieu}</span>}
          <Echelle />
        </div>
      )}
      <Sources>
        <button type="button" className={`pointer-events-auto relative rounded-sm before:absolute before:-inset-x-1 before:-inset-y-1.5 hover:underline ${seul ? 'min-w-0 text-right' : 'shrink-0'}`} aria-label="Sources et licences">
          <span className="@max-[640px]/scene:hidden">© OpenStreetMap, Ville de Montréal, LiDAR gouv. du Québec, STM, REM, exo</span>
          <span className="hidden @max-[640px]/scene:block">© OpenStreetMap et autres sources</span>
        </button>
      </Sources>
    </div>
  )
}
