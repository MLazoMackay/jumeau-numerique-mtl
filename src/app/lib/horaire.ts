import { useEffect, useState } from 'react'
import type { TimetableApi } from '../../engine/transit/types'
import type { TransitMode } from '../../state/store'
import { useApp } from '../../state/store'
import { engine } from '../Map'
import { cleDe, depuisCle, versMs } from './temps'

export interface Ligne {
  short: string
  long: string
  color: string
  textColor: string
}
type Rail = Exclude<TransitMode, 'bus'>

/** Lignes montrées tant que l'horaire compilé n'est pas chargé. Couleurs des GTFS de la STM et d'exo. */
const LIGNES: Record<Rail, Ligne[]> = {
  metro: [['1', 'Verte', '#00B300'], ['2', 'Orange', '#D95700'], ['4', 'Jaune', '#FFD900'], ['5', 'Bleue', '#0095E6']].map(ligne),
  rem: [['REM', 'Réseau express métropolitain', '#6BC700']].map(ligne),
  train: [['11', 'Vaudreuil / Hudson', '#F16179'], ['12', 'Saint-Jérôme', '#FBD06C'], ['13', 'Mont-Saint-Hilaire', '#999AC6'], ['14', 'Candiac', '#5AB6B2'], ['15', 'Mascouche', '#CA5898']].map(ligne),
}
function ligne([short, long, color]: string[]): Ligne {
  return { short, long, color, textColor: '#000000' }
}

/** L'horaire compilé, s'il est exposé par la couche transport : `timetable` ou la couche elle-même. */
function trouver(): TimetableApi | null {
  const t = engine?.get('transit') as unknown as (Partial<TimetableApi> & { timetable?: TimetableApi }) | undefined
  const h = t?.timetable ?? (t?.validity ? (t as TimetableApi) : undefined)
  return h?.lines?.length ? h : null
}

/** Pastilles d'un mode : numéro public des trains (11 à 15) et branches du REM (A1, A3, A4), tels que lus dans le nom long des lignes. */
export function pastilles(lignes: Ligne[]): Ligne[] {
  const vues = new Map<string, Ligne>()
  for (const l of lignes) {
    const noms = [...l.long.matchAll(/(?:^|\/ )(A?\d+) - ([^/]+(?:\/\S[^/]*)?)/g)]
    if (!noms.length) vues.set(l.short, l)
    for (const [, short, long] of noms) if (!vues.has(short)) vues.set(short, { ...l, short, long: long.trim() })
  }
  return [...vues.values()].sort((a, b) => a.short.localeCompare(b.short, 'fr', { numeric: true }))
}

const FAMILLES: [TransitMode, string][] = [['metro', 'le métro'], ['rem', 'le REM'], ['train', 'les trains'], ['bus', 'les bus']]

export function useHoraire() {
  const pret = useApp((s) => s.live.ready)
  const jour = useApp((s) => cleDe(s.clock.now))
  const modes = useApp((s) => s.transit.modes)
  const couronnes = useApp((s) => s.transit.suburbanBuses)
  const direct = useApp((s) => s.direct.etat === 'direct')
  const [h, setH] = useState(trouver)
  // La couche peut finir de charger son horaire après `ready` : on regarde encore un moment
  useEffect(() => {
    if (h || !pret) return
    const id = setInterval(() => {
      const t = trouver()
      if (t) setH(t)
    }, 1000)
    return () => clearInterval(id)
  }, [h, pret])

  const midi = versMs(depuisCle(jour), 720)
  const lignes = { ...LIGNES }
  const couvert: Record<TransitMode, boolean> = { metro: true, bus: true, rem: true, train: true }
  if (h) {
    for (const m of Object.keys(lignes) as Rail[]) {
      const du = pastilles(h.lines.filter((l) => l.mode === m))
      if (du.length) lignes[m] = du
    }
    for (const m of Object.keys(couvert) as TransitMode[]) couvert[m] = h.covered?.(midi, m) ?? true
    // Les bus de la STM en direct n'ont pas besoin d'un horaire publié : seuls ceux des couronnes peuvent être projetés
    if (direct && !couronnes) couvert.bus = true
  }
  return {
    /** faux tant que l'horaire n'est pas chargé : les comptes n'ont alors pas de sens */
    charge: !!h,
    lignes,
    couvert,
    nbBus: h ? h.lines.filter((l) => l.mode === 'bus' && (couronnes || !l.suburban)).length : 0,
    validite: h?.validity ?? [],
    hors: FAMILLES.filter(([m]) => modes[m] && !couvert[m]).map(([m, nom]) => (m === 'bus' && direct ? 'les bus des couronnes' : nom)),
  }
}
