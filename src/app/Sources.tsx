import { Dialog } from '@base-ui/react/dialog'
import { ExternalLink, X } from 'lucide-react'
import type { ComponentProps, ReactNode } from 'react'
import { RELAIS } from '../engine/transit/live/relais'
import { BoutonIcone } from './ui/controles'

const L = {
  ccby: ['CC BY 4.0', 'https://creativecommons.org/licenses/by/4.0/deed.fr'],
  ogl: ['Licence du gouvernement ouvert, Canada', 'https://ouvert.canada.ca/fr/licence-du-gouvernement-ouvert-canada'],
  odbl: ['ODbL 1.0', 'https://opendatacommons.org/licenses/odbl/'],
  ofl: ['SIL Open Font License 1.1', 'https://openfontlicense.org/'],
} as const
type Source = { nom: string; url: string; usage: string; licence: readonly [string, string?] }

const SOURCES: { titre: string; liste: Source[] }[] = [
  {
    titre: 'Ville et territoire',
    liste: [
      { nom: 'Ville de Montréal', url: 'https://donnees.montreal.ca/', usage: 'Inventaire des arbres publics, surfaces de voirie, maquettes 3D de 2016 et 2020', licence: L.ccby },
      { nom: 'LiDAR de la CMM, 2023 et 2024', url: 'https://ouvert.canada.ca/', usage: 'Gouvernement du Québec, diffusé par Ressources naturelles Canada : relief, toits, hauteurs et arbres détectés', licence: L.ogl },
      { nom: '© les contributeurs d\'OpenStreetMap', url: 'https://www.openstreetmap.org/copyright', usage: 'Bâtiments, rues, parcs, plans d\'eau, voies ferrées et noms de lieux', licence: L.odbl },
      { nom: 'Overture Maps Foundation', url: 'https://overturemaps.org/', usage: 'Version compilée de ces données, édition du 16 décembre 2026', licence: L.odbl },
      { nom: 'Codriver', url: 'https://github.com/codriver-io/codriver-3d-assets', usage: 'Modèles 3D de monuments et de ponts', licence: L.ccby },
    ],
  },
  {
    titre: 'Horaires de transport (GTFS)',
    liste: [
      { nom: 'STM', url: 'https://www.stm.info/fr/a-propos/developpeurs', usage: 'Métro et bus de Montréal', licence: L.ccby },
      { nom: 'REM', url: 'https://rem.info/', usage: 'Pulsar et CDPQ Infra', licence: L.ccby },
      { nom: 'exo', url: 'https://exo.quebec/', usage: 'Trains de banlieue et bus des couronnes', licence: L.ccby },
      { nom: 'STL', url: 'https://stlaval.ca/', usage: 'Bus de Laval', licence: ['Conditions des données ouvertes de la STL'] },
      { nom: 'RTL', url: 'https://www.rtl-longueuil.qc.ca/', usage: 'Bus de Longueuil', licence: ['Conditions des données ouvertes du RTL'] },
    ],
  },
  // Seulement si le site est publié avec un relais : sans lui, aucune position réelle n'est montrée
  ...(RELAIS ? [{
    titre: 'Temps réel (GTFS temps réel et API i3)',
    liste: [{ nom: 'STM', url: 'https://www.stm.info/fr/a-propos/developpeurs', usage: 'Positions, heures prévues, affluence et annulations des bus ; état du service du métro et des bus', licence: L.ccby }],
  }] : []),
  { titre: 'Interface', liste: [{ nom: 'Inter', url: 'https://rsms.me/inter/', usage: 'Caractère typographique de Rasmus Andersson', licence: L.ofl }] },
]

const ESTIME: ReactNode[] = [
  ...(RELAIS ? [
    'Les bus de la STM sont à leur position réelle quand l\'heure est sur « Maintenant » et que la STM répond. Entre deux positions reçues, et au-delà de la dernière, leur avancée est estimée.',
    'Tous les autres véhicules avancent selon les horaires planifiés : métro, REM, trains et bus des couronnes. Ce ne sont pas des positions en temps réel.',
  ] : ['Les véhicules avancent selon les horaires planifiés. Ce ne sont pas des positions en temps réel.']),
  'Les arbres absents de l\'inventaire municipal sont détectés dans le relevé LiDAR : leur position et leur taille sont estimées, leur essence est inconnue.',
  'Les toits et les hauteurs sont reconstitués à partir du relevé LiDAR et des empreintes au sol. Des bâtiments récents peuvent manquer.',
  'Les monuments sont des approximations visuelles, pas des relevés.',
  'Ce site est indépendant et n\'a rien d\'officiel : il n\'est ni produit, ni approuvé, ni vérifié par la STM ou les autres organismes cités.',
]

const espace = (s: string) => s.replace(/ ([:;?!])/g, '\u00A0$1')
const Lien = ({ href, children }: ComponentProps<'a'>) => (
  <a href={href} target="_blank" rel="noreferrer" className="rounded-sm underline decoration-edge underline-offset-3 hover:decoration-ink">{children}</a>
)

/** Attributions complètes. `children` est le bouton qui ouvre la fenêtre. */
export function Sources({ children }: { children: ComponentProps<typeof Dialog.Trigger>['render'] }) {
  return (
    <Dialog.Root>
      <Dialog.Trigger render={children} />
      <Dialog.Portal>
        <Dialog.Backdrop data-ui className="voile fixed inset-0 z-50 bg-[#0c1220]/45" />
        <Dialog.Popup data-ui className="popup flotte fixed top-1/2 left-1/2 z-50 flex max-h-[min(760px,calc(100dvh-32px))] w-[min(640px,calc(100%-24px))] -translate-1/2 flex-col outline-none">
          <header className="flex items-start gap-4 border-b border-line py-4 pr-3 pl-6">
            <div className="grow">
              <Dialog.Title className="text-title font-semibold">Sources et licences</Dialog.Title>
              <Dialog.Description className="mt-0.5 text-ink-2">Ce jumeau de Montréal est construit avec des données ouvertes.</Dialog.Description>
            </div>
            <Dialog.Close render={<BoutonIcone nom="Fermer"><X size={18} /></BoutonIcone>} />
          </header>
          <div className="scroll overflow-y-auto px-6 pb-6">
            {SOURCES.map((g) => (
              <section key={g.titre} className="pt-5">
                <h3 className="mb-1 text-[14px] font-semibold">{g.titre}</h3>
                <ul>
                  {g.liste.map((s) => (
                    <li key={s.nom} className="grid gap-x-6 border-b border-line py-2.5 last:border-0 sm:grid-cols-[1fr_auto]">
                      <span className="font-medium"><Lien href={s.url}>{s.nom}</Lien></span>
                      <span className="text-note text-ink-2 sm:row-span-2 sm:text-right">
                        {s.licence[1] ? <Lien href={s.licence[1]}>{s.licence[0]}</Lien> : s.licence[0]}
                      </span>
                      <span className="text-note text-ink-3">{espace(s.usage)}</span>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
            <section className="mt-5 rounded-md bg-surface-2 p-4">
              <h3 className="mb-1.5 text-[14px] font-semibold">Ce qui est estimé</h3>
              <ul className="list-disc space-y-1.5 pl-4 text-ink-2 marker:text-edge">
                {ESTIME.map((t, i) => <li key={i}>{typeof t === 'string' ? espace(t) : t}</li>)}
              </ul>
            </section>
            <p className="mt-4 flex items-center gap-1.5 text-note text-ink-3"><ExternalLink size={13} /> Les liens s'ouvrent dans un nouvel onglet.</p>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
