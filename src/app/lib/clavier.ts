/** Champs où l'on tape du texte : un curseur ou une case n'en est pas un. */
const CHAMP = 'textarea, select, [contenteditable=""], [contenteditable="true"], input:not([type=range], [type=checkbox], [type=radio], [type=button])'

/** Vrai si la touche appartient à un champ de texte ou à une fenêtre ouverte : les raccourcis de la carte se taisent alors. */
export const occupe = (e: KeyboardEvent) => e.target instanceof Element && e.target.closest(`${CHAMP}, [role=dialog], [role=menu]`) !== null

export const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent)
/** 'Ctrl K', ou '⌘ K' sur Mac */
export const raccourci = (lettre: string) => `${mac ? '⌘' : 'Ctrl'} ${lettre}`
