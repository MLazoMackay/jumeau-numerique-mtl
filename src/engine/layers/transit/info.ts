import type { Selection } from '../../../state/store'
import type { Bus, LiveBuses } from '../../transit/live/LiveBuses'
import { ago, crowding, punctuality } from '../../transit/live/words'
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
  return `${l.short} ${proper(l)}`.trim()
}
export function vehicleTitle(l: Line) {
  if (l.mode === 'metro') return `Métro, ligne ${proper(l).toLocaleLowerCase('fr-CA')}`
  if (l.mode === 'rem') return 'REM'
  if (l.mode === 'train') return `Train ${proper(l)}`
  return `Bus ${l.short}${l.suburban ? ` (${l.agency})` : ''}`
}

export const vehicleId = (trip: number) => `v${trip}`
export const tripOf = (id: string | null | undefined) => (id && /^v-?\d+$/.test(id) ? Number(id.slice(1)) : null)
/** Bus à sa position réelle : l'identifiant de son véhicule, qui survit à un changement de trajet. */
export const busId = (id: string) => `b:${id}`
export const busOf = (id: string | null | undefined) => (id?.startsWith('b:') ? id.slice(2) : null)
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

/** Fiche d'un bus à sa position réelle. */
export function liveInfo(tt: Timetable, live: LiveBuses, b: Bus): Selection {
  const line = tt.lines[b.match.line]
  const run = b.match.run ?? b.match.lost
  const p = live.progress(b)
  const lines = [{ label: 'Ligne', value: lineName(line) }]
  if (run) lines.push({ label: 'Direction', value: run.headsign })
  if (p.ended) lines.push({ label: 'Prochain arrêt', value: 'Au terminus' })
  else if (p.stop) lines.push({ label: p.waiting ? 'Départ' : 'Prochain arrêt', value: p.time === p.time ? `${bare(p.stop)}, ${hhmm(p.time)}` : bare(p.stop) })
  else if (run) lines.push({ label: 'Prochain arrêt', value: 'Hors du trajet prévu' })
  const time = p.ended || (p.waiting && p.late < 60) ? '' : punctuality(p.late)
  if (time) lines.push({ label: 'Horaire', value: time })
  const crowd = crowding(b.seen.occupancy)
  if (crowd) lines.push({ label: 'Affluence', value: crowd })
  lines.push({ label: live.sim ? 'Position simulée' : 'Position en direct', value: ago(live.now - b.seen.time) })
  const notes = live.service?.bus[line.short]
  return { kind: 'vehicule', id: busId(b.id), title: vehicleTitle(line), lines, color: line.color, ...(notes && { note: notes.slice(0, 2).join(' ') }) }
}

/** Fiche d'une station : ses lignes et ses deux prochains départs par direction, trajets pas encore commencés compris.
 * `_frame` ne sert plus : les départs viennent de l'horaire et non des véhicules en route. */
export function stationInfo(tt: Timetable, st: Station, _frame: VehicleFrame | null, simTime: number): Selection {
  const names = [...new Set(st.lines.map((i) => lineName(tt.lines[i])))]
  const lines = [{ label: names.length > 1 ? 'Lignes' : 'Ligne', value: names.join(', ') }]
  // les branches du REM qui vont au même endroit sont réunies
  const by = new Map<string, number[]>()
  for (const d of tt.nextDepartures(st.id, simTime, 2)) {
    const to = d.headsign.replace(/^A\d - /, '')
    const l = by.get(to)
    if (l) l.push(d.time)
    else by.set(to, [d.time])
  }
  for (const [to, t] of [...by].sort((a, b) => a[0].localeCompare(b[0], 'fr'))) {
    lines.push({ label: `Vers ${to}`, value: t.sort((a, b) => a - b).slice(0, 2).map(hhmm).join(', ') })
  }
  return { kind: 'station', id: stationId(st.id), title: st.name, lines, color: tt.lines[st.lines[0]].color }
}
