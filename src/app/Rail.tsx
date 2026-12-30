import { Menu } from '@base-ui/react/menu'
import { Check, Info, Moon, PanelLeftClose, PanelLeftOpen, X } from 'lucide-react'
import { type ComponentProps, type PointerEvent, type ReactNode, useRef } from 'react'
import { type AppState, useApp } from '../state/store'
import { mac, raccourci } from './lib/clavier'
import { basculerPanneau, ouvrirPanneau } from './lib/panneau'
import { Marque } from './Marque'
import { Garde } from './Panne'
import { PANNEAUX, type Panneau } from './panels'
import { Partage } from './Partage'
import { Sources } from './Sources'
import { BoutonIcone, Bulle } from './ui/controles'

/** Case du rail : l'icône seule et son nom en infobulle ; dans la barre du téléphone, le nom s'écrit sous l'icône. */
function Tuile({ nom, touche, className = '', children, ...p }: { nom: string; touche?: string; children: ReactNode } & ComponentProps<'button'>) {
  return (
    <Bulle cote="right" className="max-md:hidden" texte={touche ? <>{nom}<kbd className="ml-2 font-sans font-normal opacity-70">{touche}</kbd></> : nom}>
      <button
        type="button" aria-label={nom} {...p}
        className={`flex size-10 shrink-0 items-center justify-center rounded-md text-ink-2 hover:bg-control hover:text-ink active:scale-[0.97] max-md:mt-1 max-md:h-12 max-md:w-20 max-md:flex-col max-md:gap-0.5 max-md:text-axis max-md:font-medium ${className}`}
      >
        {children}
        <span className="md:hidden">{nom}</span>
      </button>
    </Bulle>
  )
}
const icone = { size: 20, strokeWidth: 1.75 }
const bureau = 'max-md:hidden'

/** Un seul bouton, toujours au même endroit : il masque tout le panneau, puis rend le dernier ouvert. */
function BasculePanneau() {
  const ouvert = useApp((s) => s.ui.panel !== null)
  return (
    <Tuile nom={ouvert ? 'Masquer le panneau' : 'Afficher le panneau'} touche={raccourci('B')} aria-keyshortcuts={mac ? 'Meta+B' : 'Control+B'} aria-expanded={ouvert} aria-controls="tiroir" onClick={basculerPanneau} className={bureau}>
      {ouvert ? <PanelLeftClose {...icone} /> : <PanelLeftOpen {...icone} />}
    </Tuile>
  )
}

const THEMES: [AppState['ui']['theme'], string][] = [['auto', 'Suit la lumière'], ['clair', 'Clair'], ['sombre', 'Sombre']]
function Theme() {
  const theme = useApp((s) => s.ui.theme)
  return (
    <Menu.Root>
      <Menu.Trigger render={<Tuile nom="Thème" className={`${bureau} data-popup-open:bg-control data-popup-open:text-ink`}><Moon {...icone} /></Tuile>} />
      <Menu.Portal>
        <Menu.Positioner side="right" align="center" sideOffset={12} collisionPadding={12} className="z-40">
          <Menu.Popup data-ui className="popup flotte min-w-44 p-1 outline-none">
            <Menu.RadioGroup aria-label="Thème de l'interface" value={theme} onValueChange={(t) => useApp.getState().setUi({ theme: t })}>
              {THEMES.map(([id, nom]) => (
                <Menu.RadioItem key={id} value={id} closeOnClick className="flex h-9 cursor-pointer items-center justify-between gap-4 rounded-md px-2.5 font-medium outline-none data-highlighted:bg-control">
                  {nom}
                  <Menu.RadioItemIndicator><Check size={15} strokeWidth={2.25} /></Menu.RadioItemIndicator>
                </Menu.RadioItem>
              ))}
            </Menu.RadioGroup>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  )
}

/** Bande d'icônes collée au bord gauche, toujours visible ; barre du bas sur téléphone. */
export function Rail() {
  const actif = useApp((s) => s.ui.panel)
  return (
    <nav aria-label="Panneaux" className="absolute inset-y-0 left-0 z-20 flex w-(--rail) flex-col items-center gap-1 border-r border-line bg-surface py-2.5 max-md:inset-x-0 max-md:top-auto max-md:h-[calc(56px+env(safe-area-inset-bottom))] max-md:w-auto max-md:flex-row max-md:items-start max-md:justify-around max-md:border-t max-md:border-r-0 max-md:py-0">
      <h1 className="sr-only">Jumeau de Montréal</h1>
      <span className={`mb-1 shrink-0 ${bureau}`}><Marque /></span>
      <BasculePanneau />
      <hr className={`my-1 w-6 shrink-0 border-line ${bureau}`} />
      {PANNEAUX.map(({ id, nom, icone: Icone }) => (
        <Tuile
          key={id} nom={nom} id={`onglet-${id}`} aria-expanded={actif === id} aria-controls={`panneau-${id}`} onClick={() => ouvrirPanneau(actif === id ? null : id)}
          className="aria-expanded:bg-ink aria-expanded:text-on-ink"
        >
          <Icone {...icone} />
        </Tuile>
      ))}
      <span className={`grow ${bureau}`} />
      <div className={bureau}><Partage cote="right" bouton={(p) => <Tuile nom="Partager" aria-label={'Partager\u00A0: copier le lien de cette vue'} {...p} />} /></div>
      <Theme />
      <Sources><Tuile nom="Sources"><Info {...icone} /></Tuile></Sources>
    </nav>
  )
}

/** Tiroir collé au rail : il glisse d'un bloc, et garde le dernier panneau en place pendant qu'il se retire. Sur téléphone, chaque panneau est sa propre feuille. */
export function Tiroir() {
  const ferme = useApp((s) => s.ui.panel === null)
  return (
    <div id="tiroir" className="tiroir" data-ferme={ferme ? '' : undefined}>
      {PANNEAUX.map((p) => <PanneauLateral key={p.id} p={p} />)}
    </div>
  )
}

/** Un panneau, ou une feuille qu'on tire vers le haut ou le bas sur téléphone. Le contenu reste monté : il garde sa position de défilement. */
function PanneauLateral({ p }: { p: Panneau }) {
  const ouvert = useApp((s) => s.ui.panel === p.id)
  const courant = useApp((s) => (s.ui.panel ?? s.ui.dernier) === p.id)
  const ref = useRef<HTMLElement>(null)
  const prise = useRef({ y: 0, h: 0 })
  const fermer = () => ouvrirPanneau(null)
  const glisser = (e: PointerEvent<HTMLButtonElement>) => {
    const el = ref.current!
    if (e.type === 'pointerdown') {
      e.currentTarget.setPointerCapture(e.pointerId)
      prise.current = { y: e.clientY, h: el.clientHeight }
      el.dataset.glisse = ''
    } else if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      const h = prise.current.h + prise.current.y - e.clientY
      if (e.type === 'pointermove') return el.style.setProperty('--feuille', `${Math.max(80, Math.min(innerHeight * 0.88, h))}px`)
      delete el.dataset.glisse
      if (h < innerHeight * 0.25) fermer()
      el.style.setProperty('--feuille', h > innerHeight * 0.62 ? '86dvh' : '48dvh')
    }
  }
  return (
    <section
      ref={ref} id={`panneau-${p.id}`} aria-label={p.titre} data-ferme={ouvert ? undefined : ''} data-courant={courant ? '' : undefined} inert={!ouvert}
      onKeyDown={(e) => e.key === 'Escape' && !e.defaultPrevented && fermer()}
      className="panneau flex flex-col bg-surface"
    >
      <button type="button" aria-label="Redimensionner le panneau" tabIndex={-1} onPointerDown={glisser} onPointerMove={glisser} onPointerUp={glisser} className="poignee h-5 shrink-0 touch-none items-center justify-center">
        <span className="h-1 w-9 rounded-full bg-edge" />
      </button>
      <header className="flex h-13 shrink-0 items-center justify-between pr-2.5 pl-4 max-md:h-10">
        <h2 className="text-title font-semibold">{p.titre}</h2>
        <BoutonIcone nom="Fermer le panneau" cote="bottom" onClick={fermer} className="md:hidden"><X size={17} /></BoutonIcone>
      </header>
      <div onScroll={(e) => e.currentTarget.toggleAttribute('data-defile', e.currentTarget.scrollTop > 1)} className="scroll min-h-0 grow overflow-y-auto border-t border-transparent px-4 pb-6 data-defile:border-line">
        <Garde repli={<p className="text-ink-2">Ce panneau n'a pas pu s'afficher.</p>}><p.Corps /></Garde>
      </div>
    </section>
  )
}
