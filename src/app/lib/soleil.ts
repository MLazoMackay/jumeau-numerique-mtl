import { sunPosition } from '../../engine/lighting/sun'
import { type Jour, versMs } from './temps'

/** Le « nord » des Montréalais : l'axe du boulevard Saint-Laurent, en degrés depuis le nord vrai. */
export const NORD_MTL = 303

export interface Position {
  min: number
  az: number
  alt: number
}
export interface JourneeSolaire {
  /** une position toutes les 5 minutes, de 0 h à 24 h */
  trace: Position[]
  lever: number
  coucher: number
  midi: Position
}

/** Lever et coucher officiels : centre à -0,833° sans réfraction, soit -0,215° avec celle que sunPosition ajoute. */
export const HORIZON = -0.215

export function journee(j: Jour): JourneeSolaire {
  const minuit = versMs(j, 0)
  const pos = (min: number): Position => {
    const p = sunPosition(minuit + min * 60_000)
    return { min, az: p.azimuth, alt: p.altitude }
  }
  const trace = Array.from({ length: 289 }, (_, i) => pos(i * 5))
  const passage = (montant: boolean) => {
    const i = trace.findIndex((p, k) => k > 0 && (montant ? trace[k - 1].alt < HORIZON && p.alt >= HORIZON : trace[k - 1].alt >= HORIZON && p.alt < HORIZON))
    // Dichotomie à la minute près : la réfraction varie trop vite à l'horizon pour interpoler entre deux points
    let [a, b] = [trace[i - 1].min, trace[i].min]
    while (b - a > 0.2) {
      const m = (a + b) / 2
      if (pos(m).alt >= HORIZON === montant) b = m
      else a = m
    }
    return Math.round(b)
  }
  return { trace, lever: passage(true), coucher: passage(false), midi: trace.reduce((a, b) => (b.alt > a.alt ? b : a)) }
}

/** Cadran : le bord est l'horizon, le centre est le zénith, le nord vrai est en haut. */
export function versCadran(az: number, alt: number, rayon: number): [number, number] {
  const r = (rayon * (90 - alt)) / 90
  const a = (az * Math.PI) / 180
  return [r * Math.sin(a), -r * Math.cos(a)]
}
export function depuisCadran(x: number, y: number, rayon: number) {
  const r = Math.min(1, Math.hypot(x, y) / rayon)
  return { az: ((Math.atan2(x, -y) * 180) / Math.PI + 360) % 360, alt: 90 * (1 - r) }
}
/** Minute du jour où le vrai soleil est le plus près de ce point du cadran. */
export function minuteProche(trace: Position[], x: number, y: number, rayon: number) {
  let best = 0
  let dist = Infinity
  for (const p of trace) {
    if (p.min >= 1440) continue
    const [px, py] = versCadran(p.az, Math.max(p.alt, -4), rayon)
    const d = (px - x) ** 2 + (py - y) ** 2
    if (d < dist) {
      dist = d
      best = p.min
    }
  }
  return best
}

const ROSE = ['nord', 'nord-nord-est', 'nord-est', 'est-nord-est', 'est', 'est-sud-est', 'sud-est', 'sud-sud-est', 'sud', 'sud-sud-ouest', 'sud-ouest', 'ouest-sud-ouest', 'ouest', 'ouest-nord-ouest', 'nord-ouest', 'nord-nord-ouest']
export const direction = (az: number) => ROSE[Math.round((((az % 360) + 360) % 360) / 22.5) % 16]

/** Ombre d'un carré extrudé vu du dessus : enveloppe convexe de la base et de la base décalée. Coordonnées d'écran (y vers le bas). */
export function ombre(cote: number, hauteur: number, rotation: number, az: number, alt: number, max: number): [number, number][] {
  const l = Math.min(max, hauteur / Math.tan((Math.max(alt, 1) * Math.PI) / 180))
  const a = (az * Math.PI) / 180
  const dx = -Math.sin(a) * l
  const dy = Math.cos(a) * l
  const pts = carre(cote, rotation).flatMap(([x, y]): [number, number][] => [[x, y], [x + dx, y + dy]])
  return enveloppe(pts)
}
export function carre(cote: number, rotation: number): [number, number][] {
  const r = (rotation * Math.PI) / 180
  return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([x, y]) => [((x * Math.cos(r) - y * Math.sin(r)) * cote) / 2, ((x * Math.sin(r) + y * Math.cos(r)) * cote) / 2])
}
function enveloppe(pts: [number, number][]) {
  const p = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const demi = (src: [number, number][]) => {
    const h: [number, number][] = []
    for (const q of src) {
      while (h.length > 1 && (h.at(-1)![0] - h.at(-2)![0]) * (q[1] - h.at(-2)![1]) - (h.at(-1)![1] - h.at(-2)![1]) * (q[0] - h.at(-2)![0]) <= 0) h.pop()
      h.push(q)
    }
    return h.slice(0, -1)
  }
  return [...demi(p), ...demi(p.reverse())]
}

/** Hauteurs du soleil où le ciel change de couleur : nuit noire, orangé à l'horizon, plein jour. */
const PALIERS = [[-9, 'nuit'], [-1, 'horizon'], [8, 'jour']] as const
/** Couleurs du ruban de 24 h : à quel moment, en % de la journée, le ciel passe par chaque palier, le matin puis le soir. */
export function ciel({ trace }: JourneeSolaire) {
  const passage = (alt: number, montant: boolean) => trace.findIndex((p, k) => k > 0 && (montant ? trace[k - 1].alt < alt && p.alt >= alt : trace[k - 1].alt >= alt && p.alt < alt))
  const suite = (montant: boolean) => PALIERS.map(([alt, nom]) => ({ nom: nom === 'horizon' ? (montant ? 'aube' : 'crepuscule') : nom, i: passage(alt, montant) }))
  return [...suite(true), ...suite(false).reverse()].filter((x) => x.i > 0).map(({ nom, i }) => ({ nom, pc: Math.round(trace[i].min / 1.44) / 10 }))
}
