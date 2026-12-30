import { Autocomplete } from '@base-ui/react/autocomplete'
import { Building2, Landmark, type LucideIcon, MapPin, Route, Search, TramFront, Trees, Waves, X } from 'lucide-react'
import { type KeyboardEvent as ToucheReact, useEffect, useMemo, useRef, useState } from 'react'
import { occupe, raccourci } from './lib/clavier'
import { chargerIndex, chercher, type Lieu, nomGenre } from './lib/recherche'
import { engine } from './Map'

const ICONES: Record<string, LucideIcon> = { rue: Route, parc: Trees, station: TramFront, eau: Waves, ville: Building2, quartier: Building2, arrondissement: Building2, monument: Landmark }

/** Toujours visible en haut de la carte. Ctrl K et la barre oblique y mènent. L'index arrive ensuite, et se redemande au focus s'il a manqué. */
export function Recherche() {
  const [index, setIndex] = useState<Lieu[] | null>(null)
  const [echec, setEchec] = useState(false)
  const [texte, setTexte] = useState('')
  const [ouvert, setOuvert] = useState(false)
  const champ = useRef<HTMLInputElement>(null)
  const charger = () => {
    setEchec(false)
    chargerIndex().then(setIndex, (e) => {
      console.warn('Recherche indisponible', e)
      setEchec(true)
    })
  }
  useEffect(charger, [])
  useEffect(() => {
    const f = (e: KeyboardEvent) => {
      const ctrlK = (e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k'
      // Sur certains claviers, la barre oblique demande Alt Gr, que le navigateur annonce comme Ctrl et Alt
      const oblique = e.key === '/' && ((!e.ctrlKey && !e.metaKey) || e.getModifierState('AltGraph'))
      if (!ctrlK && !oblique) return
      if (e.target !== champ.current && occupe(e) && (oblique || (e.target as Element).closest('[role=dialog]'))) return
      if (oblique && e.target === champ.current) return
      e.preventDefault()
      champ.current?.focus()
      champ.current?.select()
    }
    addEventListener('keydown', f)
    return () => removeEventListener('keydown', f)
  }, [])
  const resultats = useMemo(() => (index ? chercher(index, texte) : []), [index, texte])

  const deplie = ouvert && texte.trim() !== ''
  /** Échap ferme la liste, puis vide le champ et rend le clavier à la carte. */
  const quitter = (e: ToucheReact) => {
    if (e.key !== 'Escape' || deplie) return
    e.preventDefault()
    setTexte('')
    champ.current?.blur()
  }
  const aller = (l: Lieu) => {
    setTexte(l.texte)
    setOuvert(false)
    champ.current?.blur()
    engine?.flyTo({ x: l.x, y: l.y, distance: l.distance, pitch: Math.max(45, engine.rig.now.pitch) })
  }
  return (
    <div role="search" className="w-full">
      <Autocomplete.Root
        items={resultats} filter={null} mode="none" autoHighlight itemToStringValue={(l: Lieu) => l.texte}
        value={texte} onValueChange={(v, d) => d.reason !== 'item-press' && setTexte(v)} open={deplie} onOpenChange={setOuvert}
      >
        <Autocomplete.InputGroup className="flotte flex h-10 cursor-text items-center gap-2.5 pr-3 pl-3 has-[input:focus]:outline-2 has-[input:focus]:outline-ink max-md:h-11">
          <Search size={16} className="shrink-0 text-ink-3" />
          <Autocomplete.Input
            ref={champ} aria-label="Chercher une rue, un quartier, un parc ou une station" placeholder="Rue, quartier, parc ou station" spellCheck={false}
            onFocus={() => echec && charger()} onKeyDown={quitter} className="h-full min-w-0 grow bg-transparent outline-none placeholder:text-ink-3 max-md:text-[16px]" />
          {texte ? (
            // Liste ouverte, Base UI cache aux lecteurs d'écran tout ce qui l'entoure, sauf les zones aria-live : le bouton doit y rester pour être trouvé
            <span aria-live="polite" aria-relevant="removals" className="contents">
              <Autocomplete.Clear aria-label="Effacer la recherche" tabIndex={0} className="-mr-1.5 flex size-7 shrink-0 items-center justify-center rounded-md text-ink-3 hover:bg-control hover:text-ink max-md:size-9"><X size={16} /></Autocomplete.Clear>
            </span>
          ) : (
            <kbd className="shrink-0 rounded-sm bg-surface-2 px-1.5 py-0.5 font-sans text-axis font-medium text-ink-2 max-md:hidden">{raccourci('K')}</kbd>
          )}
        </Autocomplete.InputGroup>
        <Autocomplete.Portal>
          <Autocomplete.Positioner sideOffset={6} className="z-40 w-(--anchor-width)">
            <Autocomplete.Popup data-ui className="popup flotte scroll max-h-[min(var(--available-height),378px)] overflow-y-auto p-1">
              <Autocomplete.Empty><p className="px-3 py-3 text-ink-2 empty:hidden">
                  {index ? 'Aucun lieu ne porte ce nom dans l\'agglomération.' : echec ? 'La liste des lieux n\'a pas pu être chargée. Vérifiez la connexion, puis cliquez de nouveau dans ce champ.' : 'Chargement des noms de lieux…'}
                </p></Autocomplete.Empty>
              <Autocomplete.List>
                {(l: Lieu) => {
                  const Icone = ICONES[l.genre] ?? MapPin
                  return (
                    <Autocomplete.Item key={l.id} value={l} onClick={() => aller(l)} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-2.5 py-1 outline-none data-highlighted:bg-control">
                      <Icone size={16} className="shrink-0 text-ink-3" />
                      <span className="min-w-0 grow">
                        <span className="block truncate font-medium">{l.texte}</span>
                        <span className="block truncate text-note text-ink-3">{l.detail || nomGenre(l.genre)}</span>
                      </span>
                    </Autocomplete.Item>
                  )
                }}
              </Autocomplete.List>
            </Autocomplete.Popup>
          </Autocomplete.Positioner>
        </Autocomplete.Portal>
      </Autocomplete.Root>
    </div>
  )
}
