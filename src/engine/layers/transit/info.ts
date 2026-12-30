import type { Selection } from '../../../state/store'
import type { Timetable } from '../../transit/Timetable'
import type { Line, Station, VehicleFrame } from '../../transit/types'

const HM = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', hourCycle: 'h23', hour: '2-digit', minute: '2-digit' })
export const hhmm = (ms: number) => HM.format(ms).replace(':', '\u00a0h\u00a0')
const bare = (name: string) => name.replace(/^Gare /, '')

/** 'Ligne 1 - Verte' -> 'Verte' ; '11 - Vaudreuil/Hudson' -> 'Vaudreuil/Hudson'. */
const proper = (l: Line) => l.long.replace(/^(?:Ligne )?\d+ - /, '')
/** Nom court d'une ligne, pour une liste : '1 Verte', 'REM', 'exo 11', '24 Sherbrooke'. */
export function lineName(l: Line) {
  if (l.mode === 'rem') return 'REM'
  if (l.mode === 'train') return `exo ${/^\d+/.exec(l.long)?.[0] ?? l.short} ${proper(l)}`
  return `${l.short} ${proper(l)}`
}
export function vehicleTitle(l: Line) {
  if (l.mode === 'metro') return `Métro, ligne ${proper(l).toLocaleLowerCase('fr-CA')}`
  if (l.mode === 'rem') return 'REM'
  if (l.mode === 'train') return `Train ${proper(l)}`
  return `Bus ${l.short}${l.suburban ? ` (${l.agency})` : ''}`
}

export const vehicleId = (trip: number) => `v${trip}`
export const tripOf = (id: string | null | undefined) => (id && /^v-?\d+$/.test(id) ? Number(id.slice(1)) : null)
export const stationId = (id: string) => `s:${id}`

/** Fiche d'un véhicule, ou null si le trajet est terminé ou son horaire absent. */
export function vehicleInfo(tt: Timetable, trip: number, simTime: number): Selection | null {
  const d = tt.details(trip, simTime)
  if (!d) return null
  const lines = [{ label: 'Ligne', value: lineName(d.line) }, { label: 'Direction', value: d.headsign.replace(/^A\d - /, '') }]
  const end = d.next[d.next.length - 1]
  if (d.next.length > 1) lines.push({ label: 'Prochain arrêt', value: `${bare(d.next[0].name)}, ${hhmm(d.next[0].time)}` })
  lines.push({ label: 'Terminus', value: end ? `${bare(d.destination)}, ${hhmm(end.time)}` : bare(d.destination) })
  return { kind: 'vehicule', id: vehicleId(trip), title: vehicleTitle(d.line), lines, color: d.line.color }
}

/** Fiche d'une station : ses lignes et les prochains passages des rames déjà en route, par direction. */
export function stationInfo(tt: Timetable, st: Station, frame: VehicleFrame, simTime: number): Selection {
  const names = [...new Set(st.lines.map((i) => lineName(tt.lines[i])))]
  const lines = [{ label: names.length > 1 ? 'Lignes' : 'Ligne', value: names.join(', ') }]
  const name = bare(st.name)
  const by = new Map<string, number[]>()
  for (let i = 0; i < frame.count; i++) {
    if (!st.lines.includes(frame.line[i])) continue
    const d = tt.details(frame.trip[i], simTime)
    const n = d?.next.findIndex((x) => bare(x.name) === name) ?? -1
    // au terminus d'arrivée, personne ne monte
    if (!d || n < 0 || n === d.next.length - 1) continue
    const to = d.headsign.replace(/^A\d - /, '')
    const l = by.get(to)
    if (l) l.push(d.next[n].time)
    else by.set(to, [d.next[n].time])
  }
  for (const [to, t] of [...by].sort((a, b) => a[0].localeCompare(b[0], 'fr'))) {
    lines.push({ label: `Vers ${to}`, value: t.sort((a, b) => a - b).slice(0, 2).map(hhmm).join(', ') })
  }
  return { kind: 'station', id: stationId(st.id), title: st.name, lines, color: tt.lines[st.lines[0]].color }
}
