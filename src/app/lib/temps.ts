/** Dates et heures de Montréal, en typographie québécoise. Toutes les fonctions sont pures. */
export const NB = '\u00A0'

export interface Jour {
  y: number
  m: number
  d: number
}

const FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Toronto', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
})
const JOURS = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi']
export const MOIS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre']
const MOIS_COURTS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juill.', 'août', 'sept.', 'oct.', 'nov.', 'déc.']

/** Date locale et minutes depuis minuit. */
export function local(ms: number): Jour & { min: number } {
  const p: Record<string, number> = {}
  for (const x of FMT.formatToParts(ms)) p[x.type] = Number(x.value)
  return { y: p.year, m: p.month, d: p.day, min: p.hour * 60 + p.minute + p.second / 60 }
}

/**
 * ms epoch d'une date locale et d'un nombre de minutes depuis minuit, changements d'heure compris.
 * L'heure sautée au printemps n'existe pas : elle est reportée après le changement, ou avant si `apres` est faux.
 */
export function versMs({ y, m, d }: Jour, min: number, apres = true) {
  const utc = Date.UTC(y, m - 1, d) + min * 60_000
  const decalage = (ms: number) => {
    const l = local(ms)
    return Date.UTC(l.y, l.m - 1, l.d) + l.min * 60_000 - Math.floor(ms / 1000) * 1000
  }
  const a = utc - decalage(utc)
  const b = utc - decalage(a)
  return decalage(a) === decalage(b) ? b : apres ? Math.max(a, b) : Math.min(a, b)
}

export const cle = ({ y, m, d }: Jour) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
export const depuisCle = (s: string): Jour => {
  const [y, m, d] = s.split('-').map(Number)
  return { y, m, d }
}
/** Clé 'AAAA-MM-JJ' du jour local : une valeur stable à surveiller dans le store. */
export const cleDe = (ms: number) => cle(local(ms))

export const plusJours = ({ y, m, d }: Jour, n: number): Jour => {
  const t = new Date(Date.UTC(y, m - 1, d + n))
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() }
}
export const jourSemaine = ({ y, m, d }: Jour) => new Date(Date.UTC(y, m - 1, d)).getUTCDay()

/** '8 h 05' */
export function heure(min: number) {
  const t = ((Math.floor(min) % 1440) + 1440) % 1440
  return `${Math.floor(t / 60)}${NB}h${NB}${String(t % 60).padStart(2, '0')}`
}
/** Les heures « 17:39 » d'un texte, écrites « 17 h 39 » et liées à ce qui les précède : jamais seules à la ligne. */
export const heuresDans = (s: string) =>
  s.replace(/\b([01]?\d|2[0-3]):([0-5]\d)\b/g, (_, h, m) => heure(Number(h) * 60 + Number(m))).replace(/, (?=\d{1,2}\u00A0h\u00A0\d\d)/g, `,${NB}`)
const quantieme = (d: number) => (d === 1 ? '1er' : String(d))
/** 'mardi 29 décembre 2026' */
export const dateLongue = (j: Jour, annee = true) => `${JOURS[jourSemaine(j)]} ${quantieme(j.d)}${NB}${MOIS[j.m - 1]}${annee ? ` ${j.y}` : ''}`
/** '29 déc. 2026' */
export const dateCourte = (j: Jour, annee = true) => `${quantieme(j.d)}${NB}${MOIS_COURTS[j.m - 1]}${annee ? ` ${j.y}` : ''}`

/** 'mar. 29 décembre', ou 'mar. 29 déc.' */
export const dateBreve = (j: Jour, moisCourt = false) => `${JOURS[jourSemaine(j)].slice(0, 3)}. ${quantieme(j.d)}${NB}${(moisCourt ? MOIS_COURTS : MOIS)[j.m - 1]}`

/** Semaines affichées pour un mois, du dimanche au samedi, débordements compris. */
export function grilleDuMois(y: number, m: number): Jour[][] {
  const debut = plusJours({ y, m, d: 1 }, -jourSemaine({ y, m, d: 1 }))
  const semaines: Jour[][] = []
  for (let s = 0; s < 6; s++) {
    const semaine = Array.from({ length: 7 }, (_, i) => plusJours(debut, s * 7 + i))
    if (s > 0 && semaine[0].m !== m) break
    semaines.push(semaine)
  }
  return semaines
}
