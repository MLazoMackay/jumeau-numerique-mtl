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
}
export const MODES: TransitMode[] = ['metro', 'bus', 'rem', 'train']

export interface TripDetails {
  line: Line
  headsign: string
  /** prochains arrêts, heure prévue en ms epoch */
  next: { name: string; time: number }[]
  origin: string
  destination: string
}

export interface TimetableApi {
  readonly lines: Line[]
  readonly stations: Station[]
  /** périodes de validité par agence, 'AAAA-MM-JJ' */
  readonly validity: { agency: string; from: string; to: string }[]
  /** met à jour et renvoie la même instance de VehicleFrame */
  at(simTime: number, modes: Record<TransitMode, boolean>, suburban: boolean): VehicleFrame
  /** véhicules en service par mode, y compris les modes masqués */
  counts(simTime: number): Record<TransitMode, number>
  /** position (x, y, z) et cap (rad, 0 = nord, sens horaire) à l'abscisse s ; borne s aux extrémités */
  locate(path: number, s: number, out: { x: number; y: number; z: number; heading: number; pitch: number; level: number }): void
  path(i: number): Path
  /** tracés à dessiner pour un mode (sans doublons) */
  tracks(mode: TransitMode): number[]
  details(trip: number, simTime: number): TripDetails | null
  /** vrai si l'agence publie un horaire pour cette date ; sinon la dernière semaine connue est projetée */
  covered(simTime: number, mode: TransitMode): boolean
}
