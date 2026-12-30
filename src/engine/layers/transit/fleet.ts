import type { TransitMode } from '../../../state/store'
import type { Line } from '../../transit/types'
import { ARTIC, AZUR, BUS, type CarKind, EXO, MR73, REM } from './geometry'
import type { Livery } from './livery'

/** Une voiture d'une rame. */
export interface Car {
  kind: CarKind
  /** longueur occupée sur la voie, attelage compris, m */
  length: number
  /** distance entre les deux points d'appui, m */
  base: number
  /** vrai : cabine tournée vers l'arrière */
  back: boolean
  /** variante de livrée */
  variant: number
  /** 1 = phares, -1 = feux arrière */
  light: number
}
export interface Consist {
  cars: Car[]
  length: number
  width: number
  height: number
}

export const LIVERY_OF: Record<CarKind, Livery> = {
  bus: 'bus', articFront: 'bus', articRear: 'bus', azurMid: 'azur', azurEnd: 'azur', mr73Mid: 'mr73', mr73End: 'mr73', rem: 'rem', coach: 'coach', cab: 'cab', loco: 'loco',
}

const car = (kind: CarKind, length: number, base: number, o: Partial<Car> = {}): Car => ({ kind, length, base, back: false, variant: 0, light: 0, ...o })
const consist = (cars: Car[], width: number, height: number): Consist => ({ cars, length: cars.reduce((n, c) => n + c.length, 0), width, height })

const metro = (n: number, mid: CarKind, end: CarKind, lm: number, le: number, h: number) =>
  consist(Array.from({ length: n }, (_, i) => (i === 0 ? car(end, le, 11.2, { light: 1 }) : i === n - 1 ? car(end, le, 11.2, { back: true, light: -1 }) : car(mid, lm, 11.2))), 2.51, h)
/** Éléments de deux voitures, cabines aux deux bouts. Entre deux éléments attelés, les cabines restent éteintes. */
const rem = (pairs: number) =>
  consist(
    Array.from({ length: pairs * 2 }, (_, i) => car('rem', REM.car, 12.4, { back: i % 2 === 1, light: i === 0 ? 1 : i === pairs * 2 - 1 ? -1 : 0 })),
    REM.width, 3.9,
  )
/** Rame poussée-tirée : locomotive à un bout, voiture de tête à l'autre, cinq voitures entre les deux, U bleu ou menthe en alternance. */
const exo = (locoLeads: boolean) => {
  const mids = Array.from({ length: 5 }, (_, i) => car('coach', EXO.coach, 19.2, { variant: i % 2 }))
  return consist(
    locoLeads
      ? [car('loco', EXO.loco, 14, { light: 1 }), ...mids, car('cab', EXO.coach, 19.2, { back: true, light: -1 })]
      : [car('cab', EXO.coach, 19.2, { light: 1 }), ...mids, car('loco', EXO.loco, 14, { back: true, light: -1 })],
    EXO.width, EXO.height,
  )
}
const bus = (variant: number) => consist([car('bus', BUS.length, 6.2, { variant, light: 1 })], BUS.width, 3.2)
const artic = (variant: number) =>
  consist([car('articFront', ARTIC.front + ARTIC.gap, 5.7, { variant, light: 1 }), car('articRear', ARTIC.rear, 5, { variant })], BUS.width, 3.2)

const AZUR9 = metro(9, 'azurMid', 'azurEnd', AZUR.mid, AZUR.end, AZUR.height)
const MR73_9 = metro(9, 'mr73Mid', 'mr73End', MR73.mid, MR73.mid, MR73.height)
const MR73_6 = metro(6, 'mr73Mid', 'mr73End', MR73.mid, MR73.mid, MR73.height)
const REMS = [rem(1), rem(2)]
const EXOS = [exo(true), exo(false)]
const BUSES = [0, 1, 2, 3, 4].map(bus)
const ARTICS = [0, 1].map(artic)
/** Toutes les compositions, pour les tests et le dimensionnement des tampons. */
export const CONSISTS = [AZUR9, MR73_9, MR73_6, ...REMS, ...EXOS, ...BUSES, ...ARTICS]

/**
 * Lignes de la STM où l'on croise des bus articulés. Le GTFS ne le dit pas : liste d'usage, sans source publiée vérifiée.
 */
const ARTIC_LINES = new Set(['18', '67', '121', '139', '165', '439', '467'])

/** Tirage stable par départ, 0 à 1. */
export const chance = (trip: number, salt = 0) => {
  let h = Math.imul(trip ^ (salt * 0x9e3779b1), 0x85ebca6b)
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}

/** Composition d'un départ. `peak` : heure de pointe en semaine, où le REM double ses rames. */
export function consistFor(line: Line, trip: number, path: number, peak: boolean): Consist {
  const mode: TransitMode = line.mode
  if (mode === 'metro') {
    // Orange : tout Azur ; verte : Azur et 13 rames MR-73 ; bleue : MR-73 de 6 voitures ; jaune : MR-73 de 9 voitures
    if (line.short === '5') return MR73_6
    if (line.short === '4') return MR73_9
    return line.short === '1' && chance(trip, 1) < 0.35 ? MR73_9 : AZUR9
  }
  if (mode === 'rem') return REMS[peak ? 1 : 0]
  if (mode === 'train') return EXOS[path & 1]
  if (line.agency === 'STM') {
    const livery = chance(trip, 2) < 0.5 ? 0 : 1
    return ARTIC_LINES.has(line.short) && chance(trip, 3) < 0.7 ? ARTICS[livery] : BUSES[livery]
  }
  return BUSES[line.agency === 'STL' ? 2 : line.agency === 'RTL' ? 3 : 4]
}
