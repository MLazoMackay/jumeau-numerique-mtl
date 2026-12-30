import { useEffect, useState } from 'react'
import { useApp } from '../state/store'

/** Premier chargement : la carte apparaît en fondu quand l'essentiel est arrivé. L'interface reste utilisable pendant ce temps. */
export function Depart() {
  const pret = useApp((s) => s.live.ready)
  const calme = useApp((s) => s.live.loading < 6)
  const coupure = useApp((s) => s.live.coupure)
  const [phase, setPhase] = useState<'attente' | 'fondu' | 'fini'>('attente')
  useEffect(() => {
    if (!pret || phase !== 'attente') return
    // Ne jamais retenir la carte plus de 4 s : le reste se précise sous les yeux
    const id = setTimeout(() => setPhase('fondu'), calme ? 150 : 4000)
    return () => clearTimeout(id)
  }, [pret, calme, phase])
  useEffect(() => {
    if (phase !== 'fondu') return
    const id = setTimeout(() => setPhase('fini'), 950)
    return () => clearTimeout(id)
  }, [phase])
  if (phase === 'fini') return null
  return (
    <div data-ui role="status" className={`pointer-events-none absolute inset-0 bg-surface-2 transition-opacity duration-900 ${phase === 'fondu' ? 'opacity-0' : ''}`}>
      <div className="scene flex flex-col items-center justify-center pb-20">
        <svg viewBox="0 0 128 72" className="w-32 overflow-visible" aria-hidden="true">
          <path d="M8 64A56 56 0 0 1 120 64" fill="none" stroke="var(--line)" strokeWidth="1.5" />
          <path d="M0 64.75H46V44H56V34H66V26H76V48H86V64.75H128" fill="none" stroke="var(--ink-3)" strokeWidth="1.5" strokeLinejoin="round" />
          <circle r="6" className="course fill-sun stroke-ink" strokeWidth="1.25" />
        </svg>
        <p className="mt-5 text-title font-semibold">Jumeau de Montréal</p>
        <p className="mt-0.5 text-ink-2">{coupure ? 'Connexion interrompue, nouvel essai en cours' : 'Chargement de la carte'}</p>
      </div>
    </div>
  )
}
