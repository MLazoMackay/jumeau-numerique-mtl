import { BusFront, LocateFixed, TramFront, X } from 'lucide-react'
import { useRef } from 'react'
import { type Selection, useApp } from '../state/store'
import { encre, lignesUtiles } from './lib/format'
import { BoutonIcone } from './ui/controles'

const suivre = (follow: string | null) => useApp.getState().setTransit({ follow })

/** Le suivi survit à la fermeture de la fiche : ce rappel, sous la recherche, permet de l'arrêter. */
export function RappelSuivi() {
  const s = useApp((st) => st.live.selection)
  const suivi = useApp((st) => st.transit.follow)
  const titre = useRef('')
  if (s && s.id === suivi) titre.current = s.title
  if (!suivi || suivi === s?.id) return null
  return (
    <div className="flotte flex h-10 max-w-full items-center gap-2 pr-1 pl-3">
      <LocateFixed size={15} className="shrink-0 text-ink-2" />
      <span className="truncate font-medium">{titre.current ? `Suivi\u00A0: ${titre.current}` : 'Suivi d\'un véhicule'}</span>
      <button type="button" onClick={() => suivre(null)} className="h-8 rounded-md px-2.5 font-semibold hover:bg-control">Arrêter</button>
    </div>
  )
}

/** Couleur de l'objet : la ligne d'un véhicule avec son mode, sinon une simple pastille. */
function Repere({ s }: { s: Selection }) {
  if (!s.color) return null
  if (s.kind !== 'vehicule') return <span className="mt-1 size-3.5 shrink-0 rounded-sm ring-1 ring-ink/20 ring-inset" style={{ background: s.color }} />
  const Icone = /^bus/i.test(s.title) ? BusFront : TramFront
  return <span className="-mt-px flex size-6 shrink-0 items-center justify-center rounded-sm ring-1 ring-ink/20 ring-inset" style={{ background: s.color, color: encre(s.color) }}><Icone size={15} /></span>
}

/** Fiche de l'objet cliqué, en haut à droite. Un véhicule peut être suivi. */
export function FicheSelection() {
  const s = useApp((st) => st.live.selection)
  const suivi = useApp((st) => st.transit.follow === st.live.selection?.id)
  if (!s) return null
  const fermer = () => useApp.getState().setLive({ selection: null })
  const lignes = lignesUtiles(s)
  return (
    <section aria-label="Sélection" onKeyDown={(e) => e.key === 'Escape' && fermer()} className="fiche scroll flotte px-4 py-3.5">
      <div className="flex items-start gap-2.5">
        <Repere s={s} />
        <h2 className="grow text-title font-semibold text-balance">{s.title}</h2>
        <BoutonIcone nom="Fermer" onClick={fermer} className="-mt-1.5 -mr-2 -mb-1.5 shrink-0"><X size={17} /></BoutonIcone>
      </div>
      {lignes.length > 0 && (
        <dl className="mt-2.5">
          {lignes.map((l, i) => (
            <div key={`${l.label}${i}`} className="flex justify-between gap-4 border-t border-line py-1.75">
              <dt className="max-w-[calc(100%-122px)] shrink-0 text-ink-3">{l.label}</dt>
              <dd className="text-right font-medium">{l.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {s.note && <p className="mt-1 rounded-md bg-surface-2 p-2.5 text-note break-words text-ink-2"><span className="font-semibold text-ink">Avis de la STM.</span> {s.note}</p>}
      {s.kind === 'vehicule' && (
        <button type="button" aria-pressed={suivi} onClick={() => suivre(suivi ? null : s.id)} className="mt-2 flex h-9 w-full items-center justify-center gap-2 rounded-md bg-ink font-semibold text-on-ink hover:bg-ink-2 active:scale-[0.985] aria-pressed:bg-control aria-pressed:text-ink">
          {suivi && <LocateFixed size={15} />} {suivi ? 'Arrêter le suivi' : 'Suivre'}
        </button>
      )}
    </section>
  )
}
