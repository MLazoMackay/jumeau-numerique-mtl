import type { LucideIcon } from 'lucide-react'
import type { ComponentType } from 'react'
import { transport } from './Transport'
import { vue } from './Vue'

export interface Panneau {
  /** identifiant retenu dans `ui.panel` */
  id: string
  /** nom de l'icône : infobulle dans le rail, texte dans la barre du téléphone */
  nom: string
  /** titre en tête du panneau */
  titre: string
  icone: LucideIcon
  Corps: ComponentType
}

/** Un nouveau panneau = un fichier dans ce dossier et une ligne ici. L'ordre est celui du rail. */
export const PANNEAUX: Panneau[] = [
  vue,
  transport,
]
