import type { TransitMode } from '../../state/store'

/** Contrat entre l'horaire compilé (Timetable) et le rendu 3D (layers/transit). Coordonnées locales : x = est, y = nord, z = altitude. */

export interface Line {
  id: string
  mode: TransitMode
  /** 'STM', 'REM', 'exo', 'STL', 'RTL' */
  agency: string
  /** numéro affiché : '1', '747', 'S1', 'VH' */
  short: string
  long: string
  /** '#RRGGBB' tel que publié */
  color: string
  textColor: string
  /** vrai pour les bus des couronnes (STL, RTL, exo) */
  suburban: boolean
}

export interface Station {
  id: string
  name: string
  modes: TransitMode[]
  /** indices dans `lines` */
  lines: number[]
  x: number
  y: number
  /** altitude du sol */
  z: number
}

/** Tracé tel que parcouru par les véhicules. `s` = abscisse en mètres. */
export interface Path {
  /** x, y, z entrelacés */
  points: Float32Array
  /** abscisse cumulée de chaque point */
  s: Float32Array
  mode: TransitMode
  line: number
  /** par point : 0 = au sol, 1 = viaduc ou pont, 2 = tunnel */
  level: Uint8Array
}

/** Véhicules en service à un instant donné, en colonnes réutilisées d'une image à l'autre (aucune allocation). */
export interface VehicleFrame {
  count: number
  /** identifiant stable du départ (trajet + date de service) */
  trip: Int32Array
  line: Uint16Array
  mode: Uint8Array
  path: Uint32Array
  /** abscisse de l'avant du véhicule, m */
  s: Float32Array
  /** m/s ; 0 à l'arrêt */
  speed: Float32Array
  /** opacité 0 à 1 : apparition au quai avant le départ, disparition après l'arrivée au terminus */
  fade: Float32Array
  /** 0 : véhicule de l'horaire ; n > 0 : bus à sa position réelle, rang n - 1 dans LiveBuses (`trip` n'est alors qu'un numéro stable) */
  bus: Uint16Array
}

/** Un parcours d'une ligne, avec l'horaire d'un départ précis si on le connaît (`trip` >= 0). Vues sur l'horaire, à ne pas modifier. */
export interface Run {
  /** même identifiant que VehicleFrame.trip, -1 si seul le parcours est connu */
  trip: number
  line: number
  path: number
  headsign: string
  /** abscisse de chaque arrêt, m */
  s: Float32Array
  /** arrivée et départ à chaque arrêt, s depuis `start` ; vides si trip = -1 */
  arr: Int32Array
  dep: Int32Array
  /** départ du trajet, ms epoch */
  start: number
  stop: (i: number) => string
}
export const MODES: TransitMode[] = ['metro', 'bus', 'rem', 'train']

export interface TripDetails {
  line: Line
  headsign: string
  /** prochains arrêts, heure prévue en ms epoch : à la seconde publiée, ou dans la minute publiée si la source s'arrête à la minute */
  next: { name: string; time: number }[]
  origin: string
  destination: string
}

/** Un départ d'une station, que le véhicule soit déjà en route ou non. */
export interface Departure {
  /** heure prévue, ms epoch */
  time: number
  /** même identifiant que VehicleFrame.trip */
  trip: number
  /** indice dans `lines` */
  line: number
  headsign: string
  /** vrai si le véhicule circule déjà (donc visible et suivable) */
  running: boolean
}

/** Période publiée par une agence. */
export interface Validity {
  /** nom affiché : 'STM', 'exo (bus)' */
  agency: string
  modes: TransitMode[]
  /** bus des couronnes */
  suburban: boolean
  /** 'AAAA-MM-JJ' ; plusieurs secteurs : période commune à tous */
  from: string
  to: string
}

export interface TimetableApi {
  readonly lines: Line[]
  readonly stations: Station[]
  /** périodes de validité par agence */
  readonly validity: Validity[]
  /** met à jour et renvoie la même instance de VehicleFrame ; `stmBus` : opacité des bus de la STM, 0 quand leurs positions réelles les remplacent */
  at(simTime: number, modes: Record<TransitMode, boolean>, suburban: boolean, stmBus?: number): VehicleFrame
  /** véhicules en service par mode, y compris les modes masqués ; `stmBus` faux : sans les bus de la STM */
  counts(simTime: number, stmBus?: boolean): Record<TransitMode, number>
  /** position (x, y, z) et cap (rad, 0 = nord, sens horaire) à l'abscisse s ; borne s aux extrémités */
  locate(path: number, s: number, out: { x: number; y: number; z: number; heading: number; pitch: number; level: number }): void
  path(i: number): Path
  /** tracés à dessiner pour un mode (sans doublons) */
  tracks(mode: TransitMode): number[]
  details(trip: number, simTime: number): TripDetails | null
  /** les `n` prochains départs de chaque direction (ligne et destination) d'une station, trajets à venir compris, triés par heure ;
   * `horizon` en ms (6 h par défaut) */
  nextDepartures(stationId: string, t: number, n: number, horizon?: number): Departure[]
  /** vrai si toutes les agences du mode publient un horaire pour cette date ; sinon une semaine comparable est projetée pour celles
   * qui manquent (voir `coverage`). `suburban` faux : sans les bus des couronnes */
  covered(simTime: number, mode: TransitMode, suburban?: boolean): boolean
  /** validité de chaque agence, avec `covered` pour cette date */
  coverage(simTime: number): (Validity & { covered: boolean })[]
}
