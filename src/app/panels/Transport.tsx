import { CalendarClock, TramFront, TriangleAlert } from 'lucide-react'
import { useApp, type TransitMode, type TransitState } from '../../state/store'
import { encre, nombre } from '../lib/format'
import { useHoraire } from '../lib/horaire'
import { cleDe, dateCourte, dateLongue, depuisCle } from '../lib/temps'
import { Case, Interrupteur, Section } from '../ui/controles'
import type { Panneau } from './index'

export const transport: Panneau = { id: 'transport', nom: 'Transport', titre: 'Transport en commun', icone: TramFront, Corps: Transport }

const MODES: [TransitMode, string][] = [['metro', 'Métro'], ['rem', 'REM'], ['train', 'Train de banlieue'], ['bus', 'Bus']]
const set = (p: Partial<TransitState>) => useApp.getState().setTransit(p)

/** Pastille de ligne : la seule couleur vive de l'interface. */
export function Pastille({ texte, fond, sur }: { texte: string; fond: string; sur?: string }) {
  return (
    <span className="inline-flex h-5 min-w-6 items-center justify-center rounded-full px-1.5 text-axis font-bold ring-1 ring-ink/20 ring-inset" style={{ background: fond, color: encre(fond, sur) }}>
      {texte}
    </span>
  )
}

function Mode({ mode, nom }: { mode: TransitMode; nom: string }) {
  const actif = useApp((s) => s.transit.modes[mode])
  const n = useApp((s) => s.live.counts[mode])
  const couronnes = useApp((s) => s.transit.suburbanBuses)
  const { charge, lignes, nbBus, couvert } = useHoraire()
  return (
    <li className="border-t border-line py-1.5">
      <div className="flex items-center gap-3">
        <Case fort nom={nom} valeur={actif} onChange={(v) => set({ modes: { ...useApp.getState().transit.modes, [mode]: v } })} />
        <span className={`text-[14px] font-semibold ${n ? '' : 'text-ink-3'}`} aria-label={charge ? `${n} en service` : 'Horaire en chargement'}>{charge ? nombre(n) : '…'}</span>
      </div>
      {mode !== 'bus' ? (
        <div className="flex flex-wrap gap-1.5 pb-1.5 pl-6.5">
          {lignes[mode].map((l) => <span key={l.short} title={l.long}><Pastille texte={l.short} fond={l.color} sur={l.textColor} /></span>)}
        </div>
      ) : (
        <div className="pl-6.5">
          {nbBus > 0 && <p className="text-note text-ink-3">{nombre(nbBus)} lignes</p>}
          <Case nom="Bus des couronnes" detail="Laval, Longueuil et exo" valeur={couronnes} desactive={!actif} onChange={(v) => set({ suburbanBuses: v })} />
        </div>
      )}
      {actif && !couvert[mode] && (
        <p className="mb-1.5 ml-6.5 flex gap-1.5 text-note text-ink-2"><TriangleAlert size={14} className="mt-px shrink-0" /> Horaire projeté</p>
      )}
    </li>
  )
}

const LISTE = new Intl.ListFormat('fr-CA', { type: 'conjunction' })
/** Ce qui est montré : un horaire prévu, jamais une position en direct. */
function Avis() {
  const jour = useApp((s) => cleDe(s.clock.now))
  const { validite, hors } = useHoraire()
  return (
    <div className="mt-2 rounded-md bg-surface-2 p-3 text-note text-ink-2">
      <p className="flex items-center gap-1.5 text-row font-semibold text-ink"><CalendarClock size={15} /> Horaires planifiés</p>
      <p className="mt-1">Les véhicules avancent selon l'horaire publié. Ce ne sont pas des positions en temps réel : retards et annulations n'y paraissent pas.</p>
      {hors.length > 0 && (
        <p role="status" className="mt-2 flex gap-1.5 font-medium text-ink"><TriangleAlert size={14} className="mt-px shrink-0" /> Aucun horaire publié le {dateLongue(depuisCle(jour))} pour {LISTE.format(hors)}. La semaine publiée la plus proche est projetée.</p>
      )}
      {validite.length > 0 && (
        <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
          {validite.map((v) => (
            <div key={v.agency} className="contents">
              <dt className="font-medium text-ink">{v.agency}</dt>
              <dd className="text-right">{dateCourte(depuisCle(v.from))} au {dateCourte(depuisCle(v.to))}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  )
}

function Affichage() {
  const traces = useApp((s) => s.transit.tracks)
  const arrets = useApp((s) => s.transit.stops)
  return (
    <>
      <Interrupteur nom="Tracés des lignes" valeur={traces} onChange={(tracks) => set({ tracks })} />
      <Interrupteur nom="Stations et arrêts" valeur={arrets} onChange={(stops) => set({ stops })} />
    </>
  )
}

function Transport() {
  return (
    <>
      <p className="mb-1.5 text-right text-note text-ink-3">véhicules en service</p>
      <ul className="border-b border-line">
        {MODES.map(([m, nom]) => <Mode key={m} mode={m} nom={nom} />)}
      </ul>
      <Avis />
      <div className="mt-3"><Section id="traces" titre="Tracés et arrêts" ouvert><Affichage /></Section></div>
    </>
  )
}
