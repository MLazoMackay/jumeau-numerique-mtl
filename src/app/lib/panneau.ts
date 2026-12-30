import { type PanelId, useApp } from '../../state/store'

export const ouvrirPanneau = (id: string | null) => {
  // Le panneau qui se ferme devient inerte : le focus qu'il contenait revient à son icône
  if (document.activeElement?.closest('.panneau')) document.getElementById(`onglet-${useApp.getState().ui.panel}`)?.focus()
  useApp.getState().setUi({ panel: id as PanelId | null })
}

/** Masque le panneau, ou rend le dernier ouvert. */
export const basculerPanneau = () => {
  const { panel, dernier } = useApp.getState().ui
  ouvrirPanneau(panel ? null : dernier)
}
