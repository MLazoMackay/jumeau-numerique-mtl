import type { Selection } from '../../state/store'
import { heuresDans, NB } from './temps'

const ENTIER = new Intl.NumberFormat('fr-CA', { maximumFractionDigits: 0 })
/** '1 044' avec une espace insécable */
export const nombre = (n: number) => ENTIER.format(n).replace(/\s/g, NB)
export const pourcent = (v: number) => `${Math.round(v * 100)}${NB}%`
export const degres = (v: number) => `${Math.round(v)}°`
/** '200 m', '1,5 km' */
export const distance = (m: number) => (m < 1000 ? `${m}${NB}m` : `${String(m / 1000).replace('.', ',')}${NB}km`)

/** Plus grande longueur ronde (1, 2 ou 5 x 10^n) qui tient dans `max` pixels. */
export function echelle(metresParPixel: number, max: number) {
  const m = metresParPixel * max
  const p = 10 ** Math.floor(Math.log10(m))
  const longueur = [5, 2, 1].map((k) => k * p).find((v) => v <= m) ?? p
  return { longueur, pixels: longueur / metresParPixel }
}

/** Encre lisible sur une couleur de ligne : celle publiée si elle suffit, sinon noir ou blanc. */
export function encre(fond: string, publiee?: string) {
  const l = (h: string) => {
    const c = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
  }
  const contraste = (a: string, b: string) => {
    const [x, y] = [l(a), l(b)].sort((p, q) => q - p)
    return (x + 0.05) / (y + 0.05)
  }
  if (publiee && contraste(fond, publiee) >= 4.5) return publiee
  return contraste(fond, '#FFFFFF') >= contraste(fond, '#171C24') ? '#FFFFFF' : '#171C24'
}

/** Lignes d'une fiche : sans celle qui répète le titre (« Type : Résidentiel » sous « Résidentiel »), et les heures écrites comme partout ailleurs. */
export const lignesUtiles = ({ title, lines }: Pick<Selection, 'title' | 'lines'>) =>
  lines.filter((l) => l.value !== title).map((l) => ({ ...l, value: heuresDans(l.value) }))

/** Comparaison sans accents, majuscules ni ponctuation, pour la recherche. */
export const plier = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/œ/g, 'oe').replace(/[^a-z0-9]+/g, ' ').trim()
