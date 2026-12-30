import { useCallback, useState } from 'react'
import { type AppState, useApp } from '../../state/store'

/** Préférences locales de cet appareil. Le stockage peut être bloqué : l'app fonctionne alors sans mémoire. */
const lire = <T,>(k: string): T | undefined => {
  try {
    const v = localStorage.getItem(`jumeau.${k}`)
    return v === null ? undefined : (JSON.parse(v) as T)
  } catch {
    return undefined
  }
}
const ecrire = (k: string, v: unknown) => {
  try {
    localStorage.setItem(`jumeau.${k}`, JSON.stringify(v))
  } catch { /* stockage indisponible */ }
}

export function usePref<T>(k: string, defaut: T) {
  const [v, setV] = useState<T>(() => lire<T>(k) ?? defaut)
  const set = useCallback((x: T) => {
    setV(x)
    ecrire(k, x)
  }, [k])
  return [v, set] as const
}

type Memoire = { ui: AppState['ui']; quality: AppState['view']['quality']; detail: AppState['view']['detail'] }

/**
 * Panneau (ouvert ou masqué), thème et qualité suivent l'appareil ; le reste de la vue vient du lien. À appeler une fois, avant le premier rendu.
 * `panneaux` : identifiants existants, pour oublier un panneau retiré depuis la dernière visite.
 */
export function restaurer(panneaux: string[]) {
  const m = lire<Partial<Memoire>>('memoire')
  const etroit = matchMedia('(max-width: 767px)').matches
  useApp.setState((s) => {
    const ui = { ...s.ui, ...m?.ui }
    if (ui.panel && !panneaux.includes(ui.panel)) ui.panel = null
    ui.dernier = ui.panel ?? (panneaux.includes(ui.dernier) ? ui.dernier : s.ui.dernier)
    if (etroit) ui.panel = null
    return { ui, view: { ...s.view, ...(m?.quality ? { quality: m.quality } : {}), ...(m?.detail ? { detail: m.detail } : {}) } }
  })
  useApp.subscribe((s, p) => {
    if (s.ui !== p.ui || s.view.quality !== p.view.quality || s.view.detail !== p.view.detail) ecrire('memoire', { ui: s.ui, quality: s.view.quality, detail: s.view.detail })
  })
}
