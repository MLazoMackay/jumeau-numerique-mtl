/**
 * État du service (API i3 de la STM, messages/etatservice). Le format exact n'est documenté que derrière un compte : la lecture accepte
 * les noms à tirets bas ou à bosse de chameau et les textes en liste ou en objet, et ignore ce qu'elle ne comprend pas.
 */
export interface Notice {
  /** numéros de ligne, triés */
  lines: string[]
  /** texte français de la STM, tel quel */
  text: string
}
export interface ServiceStatus {
  /** messages du métro autres que « service normal » */
  metro: Notice[]
  /** messages par ligne de bus */
  bus: Record<string, string[]>
}

const METRO = new Set(['1', '2', '4', '5'])
type Obj = Record<string, unknown>
const isObj = (x: unknown): x is Obj => typeof x === 'object' && x !== null && !Array.isArray(x)
const list = (x: unknown): unknown[] => (Array.isArray(x) ? x : x === undefined || x === null ? [] : [x])
/** Première clé présente, sans égard aux majuscules ni aux tirets bas. */
function pick(o: Obj, ...keys: string[]): unknown {
  for (const k of Object.keys(o)) if (keys.includes(k.toLowerCase().replaceAll('_', ''))) return o[k]
  return undefined
}

const clean = (s: string) =>
  s.replace(/<br\s*\/?>|<\/p>/gi, ' ').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, '\u00A0').replace(/&#0?39;|&rsquo;/g, '’').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/[ \t\r\n]+/g, ' ').trim()

/** Texte français d'un champ : 'texte', { text }, [{ language, text }] ou { translation: [...] }. '' s'il n'y en a pas. */
function french(x: unknown): string {
  const all = list(isObj(x) ? (pick(x, 'translation', 'translations') ?? x) : x)
  let bare = ''
  for (const t of all) {
    if (typeof t === 'string') bare ||= t
    else if (isObj(t)) {
      const s = pick(t, 'text', 'value')
      const l = pick(t, 'language', 'lang', 'locale')
      if (typeof s !== 'string') continue
      if (typeof l === 'string' && l) {
        if (/^fr/i.test(l)) return clean(s)
      } else bare ||= s
    }
  }
  return clean(bare)
}

const number = (x: unknown) => (x === null || x === undefined || x === '' ? NaN : Number(x))
/** Vrai sans période, ou si l'une d'elles couvre `now` (s epoch). */
function active(a: Obj, now: number): boolean {
  const p = list(pick(a, 'activeperiods', 'activeperiod')).filter(isObj)
  return !p.length || p.some((q) => {
    const from = number(pick(q, 'start'))
    const to = number(pick(q, 'end'))
    return !(from > now) && !(to > 0 && to < now)
  })
}

export function readStatus(json: unknown, now: number): ServiceStatus {
  const out: ServiceStatus = { metro: [], bus: {} }
  const alerts = Array.isArray(json) ? json : isObj(json) ? list(pick(json, 'alerts', 'alert', 'entity', 'entities')) : []
  for (const x of alerts) {
    const a = isObj(x) && isObj(x.alert) ? x.alert : x
    if (!isObj(a) || !active(a, now)) continue
    const lines = new Set<string>()
    for (const e of list(pick(a, 'informedentities', 'informedentity'))) {
      const l = isObj(e) ? pick(e, 'routeshortname', 'routeid') : undefined
      if (typeof l === 'string' || typeof l === 'number') lines.add(String(l).trim())
    }
    const body = french(pick(a, 'descriptiontexts', 'descriptiontext'))
    const text = body || french(pick(a, 'headertexts', 'headertext'))
    if (!text || /^service normal\b/i.test(text)) continue
    const rail = [...lines].filter((l) => METRO.has(l))
    if (rail.length) {
      const same = out.metro.find((n) => n.text === text)
      if (same) same.lines = [...new Set([...same.lines, ...rail])].sort()
      else out.metro.push({ lines: rail.sort(), text })
    }
    for (const l of lines) if (!METRO.has(l) && !(out.bus[l] ??= []).includes(text)) out.bus[l].push(text)
  }
  return out
}
