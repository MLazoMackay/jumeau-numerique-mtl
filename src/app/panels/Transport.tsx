import { CalendarClock, Radio, TramFront, TriangleAlert } from 'lucide-react'
import { useEffect, useState } from 'react'
import { ago } from '../../engine/transit/live/words'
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

/** Âge des dernières positions, en toutes lettres, tenu à jour chaque seconde. */
function Age() {
  const recu = useApp((s) => s.direct.recu)
  const [t, setT] = useState(Date.now)
  useEffect(() => {
    setT(Date.now())
    const id = setInterval(() => setT(Date.now()), 1000)
    return () => clearInterval(id)
  }, [recu])
  return <>{ago((t - recu) / 1000)}</>
}

/** Sous « Bus », en une ligne : position réelle ou horaire pour la STM. Rien si le site n'a pas de relais. */
function EtatBus() {
  const etat = useApp((s) => s.direct.etat)
  const simule = useApp((s) => s.direct.simule)
  const maintenant = useApp((s) => s.clock.live)
  const avis = useApp((s) => s.direct.lignesAvis)
  if (etat === 'absent') return null
  return (
    <div className="pt-0.5 pb-1 text-note text-ink-2">
      <p className="flex gap-1.5">
        {etat === 'direct' && <span className="mt-1.25 size-1.5 shrink-0 rounded-full bg-ink" />}
        <span>
          {etat === 'direct' ? <><span className="font-semibold text-ink">{simule ? 'STM\u00A0: simulation' : 'STM en direct'}</span>, <Age /></>
            : !maintenant ? 'STM\u00A0: horaire planifié. En direct quand l\'heure est sur «\u00A0Maintenant\u00A0».'
              : etat === 'panne' ? 'STM\u00A0: positions en direct indisponibles, horaire planifié.'
                : 'STM\u00A0: recherche des positions en direct…'}
        </span>
      </p>
      {etat === 'direct' && avis > 0 && <p className="text-ink-3">{avis === 1 ? 'Une ligne a' : `${nombre(avis)} lignes ont`} un avis de la STM, à lire sur la fiche d'un bus.</p>}
    </div>
  )
}

/** Métro : rien tant que le service est normal, sinon les messages de la STM dans ses mots. Le passé et le futur n'en ont pas. */
function EtatMetro() {
  const messages = useApp((s) => s.direct.metro)
  const maintenant = useApp((s) => s.clock.live)
  const { lignes } = useHoraire()
  if (!maintenant || !messages.length) return null
  return (
    <ul role="status" className="mb-2 ml-6.5 space-y-2 rounded-md bg-surface-2 p-2.5 text-note">
      {messages.map((m) => (
        <li key={m.text}>
          <span className="mb-1 flex items-center gap-1.5 font-semibold">
            <TriangleAlert size={14} className="shrink-0" /> Avis de la STM
            {m.lines.map((n) => {
              const l = lignes.metro.find((x) => x.short === n)
              return l && <Pastille key={n} texte={n} fond={l.color} sur={l.textColor} />
            })}
          </span>
          <span className="break-words text-ink-2">{m.text}</span>
        </li>
      ))}
    </ul>
  )
}

function Mode({ mode, nom }: { mode: TransitMode; nom: string }) {
  const actif = useApp((s) => s.transit.modes[mode])
  const n = useApp((s) => s.live.counts[mode])
  const couronnes = useApp((s) => s.transit.suburbanBuses)
  const direct = useApp((s) => s.direct.etat === 'direct')
  const { charge, lignes, nbBus, couvert } = useHoraire()
  return (
    <li className="border-t border-line py-1.5">
      <div className="flex items-center gap-3">
        <Case fort nom={nom} valeur={actif} onChange={(v) => set({ modes: { ...useApp.getState().transit.modes, [mode]: v } })} />
        <span className={`text-[14px] font-semibold ${n ? '' : 'text-ink-3'}`} aria-label={charge ? `${n} en service` : 'Horaire en chargement'}>{charge ? nombre(n) : '…'}</span>
      </div>
      {mode === 'metro' && <EtatMetro />}
      {mode !== 'bus' ? (
        <div className="flex flex-wrap gap-1.5 pb-1.5 pl-6.5">
          {lignes[mode].map((l) => <span key={l.short} title={l.long}><Pastille texte={l.short} fond={l.color} sur={l.textColor} /></span>)}
        </div>
      ) : (
        <div className="pl-6.5">
          {nbBus > 0 && <p className="text-note text-ink-3">{nombre(nbBus)} lignes</p>}
          {actif && <EtatBus />}
          <Case nom="Bus des couronnes" detail={direct ? 'Laval, Longueuil et exo, horaire planifié' : 'Laval, Longueuil et exo'} valeur={couronnes} desactive={!actif} onChange={(v) => set({ suburbanBuses: v })} />
        </div>
      )}
      {actif && !couvert[mode] && (
        <p className="mb-1.5 ml-6.5 flex gap-1.5 text-note text-ink-2"><TriangleAlert size={14} className="mt-px shrink-0" /> Horaire projeté</p>
      )}
    </li>
  )
}

const LISTE = new Intl.ListFormat('fr-CA', { type: 'conjunction' })
/** Les bus de la STM à leur position réelle : combien, et depuis quand. */
function AvisDirect() {
  const n = useApp((s) => s.direct.bus)
  const simule = useApp((s) => s.direct.simule)
  return (
    <div className="mt-2 rounded-md bg-surface-2 p-3 text-note text-ink-2">
      <p className="flex items-center gap-1.5 text-row font-semibold text-ink"><Radio size={15} /> {simule ? 'Bus de la STM simulés' : 'Bus de la STM en direct'}</p>
      {simule ? <p className="mt-1">Essai de développement : ces positions sont inventées.</p> : (
        <p className="mt-1">{nombre(n)} bus à leur position réelle, reçue <Age />. Entre deux positions, leur avancée est estimée. Données : STM. Site indépendant, non officiel.</p>
      )}
    </div>
  )
}

/** Ce qui suit l'horaire publié, et non une position réelle. */
function Avis() {
  const jour = useApp((s) => cleDe(s.clock.now))
  const { validite, hors } = useHoraire()
  const direct = useApp((s) => s.direct.etat === 'direct')
  return (
    <div className="mt-2 rounded-md bg-surface-2 p-3 text-note text-ink-2">
      <p className="flex items-center gap-1.5 text-row font-semibold text-ink"><CalendarClock size={15} /> Horaires planifiés</p>
      <p className="mt-1">{direct ? 'Le métro, le REM, les trains et les bus des couronnes avancent' : 'Les véhicules avancent'} selon l'horaire publié. Ce ne sont pas des positions en temps réel : retards et annulations n'y paraissent pas.</p>
      {hors.length > 0 && (
        <p role="status" className="mt-2 flex gap-1.5 font-medium text-ink"><TriangleAlert size={14} className="mt-px shrink-0" /> Aucun horaire publié le {dateLongue(depuisCle(jour))} pour {LISTE.format(hors)}. La semaine publiée la plus proche est projetée.</p>
      )}
      {validite.length > 0 && (
        <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
          {validite.map((v) => (
            <div key={v.agency} className="contents">
              <dt className="font-medium text-ink">{direct && v.agency === 'STM' ? 'STM (métro)' : v.agency}</dt>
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
  const direct = useApp((s) => s.direct.etat === 'direct')
  return (
    <>
      <p className="mb-1.5 text-right text-note text-ink-3">véhicules en service</p>
      <ul className="border-b border-line">
        {MODES.map(([m, nom]) => <Mode key={m} mode={m} nom={nom} />)}
      </ul>
      {direct && <AvisDirect />}
      <Avis />
      <div className="mt-3"><Section id="traces" titre="Tracés et arrêts" ouvert><Affichage /></Section></div>
    </>
  )
}
