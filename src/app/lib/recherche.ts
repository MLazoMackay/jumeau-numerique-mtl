import type { SearchEntry } from '../../engine/layers/labels/search'
import { plier } from './format'

export interface Lieu {
  id: string
  texte: string
  genre: string
  /** arrondissement, ville ou lignes, si connu */
  detail?: string
  /** mètres locaux */
  x: number
  y: number
  /** distance de caméra pour bien le voir, m */
  distance: number
  cle: string
  /** genre, mode et secteur : ils précisent un nom (« mcgill rem », « principale laval ») sans suffire à eux seuls */
  contexte: string
  /** mots qui désignent toute une famille de stations : « rem », « métro », « train », « station » */
  famille?: string[]
}

const NOMS: Record<string, string> = {
  rue: 'Rue', ville: 'Ville', quartier: 'Quartier', arrondissement: 'Arrondissement', parc: 'Parc', eau: 'Plan d\'eau', lieu: 'Lieu', station: 'Station', monument: 'Monument',
}
export const nomGenre = (g: string) => NOMS[g] ?? 'Lieu'

/** Index des étiquettes (SearchEntry) vers la forme utile ici : clé de comparaison et identifiant uniques. */
export function normaliser(src: SearchEntry[]): Lieu[] {
  const vus = new Set<string>()
  return src.flatMap((e) => {
    const detail = e.detail?.replace(' · ', ', ')
    const id = `${e.kind}|${e.name}|${detail}`
    if (vus.has(id)) return []
    vus.add(id)
    const mode = e.kind === 'station' ? plier(e.detail?.split(' · ')[0] ?? '') : ''
    return [{
      id, texte: e.name, genre: e.kind, detail, x: e.x, y: e.y, distance: e.distance || 900, cle: plier(e.name),
      contexte: ` ${plier(`${nomGenre(e.kind)} ${detail ?? ''}`)}${mode === 'train' ? ' gare' : ''}`,
      ...(e.kind === 'station' ? { famille: ['station', 'stations', mode] } : {}),
    }]
  })
}

const ORDRE = ['ville', 'arrondissement', 'quartier', 'station', 'parc', 'lieu', 'monument', 'eau', 'rue']
/** Abréviations courantes. Celles qui commencent comme le mot entier (av, boul, ch, pl) se passent de table. */
const ABREGES: Record<string, string> = {
  st: 'saint', ste: 'sainte', mt: 'mont', bd: 'boulevard', blvd: 'boulevard', mtl: 'montreal', ndg: 'notre dame de grace', cdn: 'cote des neiges',
}
const FAMILLE = 1
const CONTEXTE = 5
/** Rang d'un lieu, du meilleur au moins bon : nom exact, famille de stations, début du nom, début d'un mot, tous les mots, tous les mots en comptant le contexte. */
function rang(l: Lieu, q: string, mots: string[]) {
  const c = ` ${l.cle}`
  if (l.cle === q) return 0
  if (l.famille && mots.every((m) => l.famille!.includes(m))) return FAMILLE
  if (l.cle.startsWith(q)) return 2
  if (c.includes(` ${q}`)) return 3
  const reste = mots.filter((m) => !c.includes(` ${m}`))
  if (!reste.length) return 4
  return reste.length < mots.length && reste.every((m) => l.contexte.includes(` ${m}`)) ? CONTEXTE : Infinity
}

/**
 * Meilleures correspondances de la saisie, telle quelle ou abréviations développées.
 * Une famille de stations (« REM ») sort au complet, par ordre alphabétique. Le contexte ne sert que si aucun nom ne répond à lui seul.
 */
export function chercher(index: Lieu[], requete: string, max = 8): Lieu[] {
  const q = plier(requete)
  if (!q) return []
  const essais = [...new Set([q, q.split(' ').map((m) => ABREGES[m] ?? m).join(' ')])].map((x) => [x, x.split(' ')] as const)
  const notes: { l: Lieu; n: number }[] = []
  let famille = 0
  let franches = 0
  for (const l of index) {
    const r = Math.min(...essais.map(([x, mots]) => rang(l, x, mots)))
    if (r === Infinity) continue
    if (r === FAMILLE) famille++
    if (r < CONTEXTE) franches++
    notes.push({ l, n: r * 100 + (r === FAMILLE ? 0 : Math.max(0, ORDRE.indexOf(l.genre)) * 4 + Math.min(40, l.cle.length) / 10) })
  }
  return notes.sort((a, b) => a.n - b.n || a.l.texte.localeCompare(b.l.texte, 'fr')).slice(0, Math.min(franches || max, Math.max(max, famille))).map((x) => x.l)
}

// import.meta.glob renvoie un objet vide si le fichier n'existe pas : le champ le dit alors, sans erreur
const modules = import.meta.glob<{ searchIndex: () => Promise<SearchEntry[]> }>('../../engine/layers/labels/search.ts')
let promesse: Promise<Lieu[]> | undefined
/** Un échec n'est pas retenu : le prochain appel réessaie. */
export const chargerIndex = () => (promesse ??= Promise.all(Object.values(modules).map(async (m) => normaliser(await (await m()).searchIndex()))).then((l) => {
  const lieux = l.flat()
  if (!lieux.length) throw new Error('index de recherche vide')
  return lieux
}).catch((e) => {
  promesse = undefined
  throw e
}))
