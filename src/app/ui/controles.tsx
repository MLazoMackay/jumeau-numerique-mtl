import { Checkbox } from '@base-ui/react/checkbox'
import { Collapsible } from '@base-ui/react/collapsible'
import { Radio } from '@base-ui/react/radio'
import { RadioGroup } from '@base-ui/react/radio-group'
import { Slider } from '@base-ui/react/slider'
import { Switch } from '@base-ui/react/switch'
import { Tooltip } from '@base-ui/react/tooltip'
import { Check, ChevronDown } from 'lucide-react'
import { type ComponentProps, type ReactNode, useId } from 'react'
import { usePref } from '../lib/prefs'

type Cote = 'top' | 'bottom' | 'left' | 'right'

/** Infobulle. Le nom accessible vient de l'élément lui-même (aria-label), l'infobulle n'est qu'un rappel visuel. */
export function Bulle({ texte, cote = 'top', className = '', children }: { texte: ReactNode; cote?: Cote; className?: string; children: ComponentProps<typeof Tooltip.Trigger>['render'] }) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger render={children} />
      <Tooltip.Portal>
        <Tooltip.Positioner side={cote} sideOffset={8} className={`z-50 ${className}`}>
          <Tooltip.Popup data-ui className="popup max-w-60 rounded-md bg-ink px-2 py-1 text-note font-medium text-on-ink">{texte}</Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  )
}

/** Bouton carré de 36 px, avec son nom en infobulle. */
export function BoutonIcone({ nom, cote, className = '', children, ...p }: { nom: string; cote?: Cote } & ComponentProps<'button'>) {
  return (
    <Bulle texte={nom} cote={cote}>
      <button type="button" aria-label={nom} {...p} className={`flex size-9 shrink-0 items-center justify-center rounded-md text-ink-2 hover:bg-control hover:text-ink active:scale-[0.97] disabled:opacity-40 ${className}`}>
        {children}
      </button>
    </Bulle>
  )
}

export function Interrupteur({ nom, detail, valeur, onChange }: { nom: string; detail?: ReactNode; valeur: boolean; onChange: (v: boolean) => void }) {
  const id = useId()
  return (
    <div className="flex min-h-9 items-center justify-between gap-3">
      <label htmlFor={id} className="grow cursor-pointer py-1.5 font-medium">
        {nom}
        {detail && <span className="block text-note font-normal text-ink-3">{detail}</span>}
      </label>
      <Switch.Root id={id} checked={valeur} onCheckedChange={onChange} className="relative flex h-5 w-9 shrink-0 items-center rounded-full bg-edge transition-colors duration-150 before:absolute before:-inset-2 data-checked:bg-ink">
        <Switch.Thumb className="block size-4 translate-x-0.5 rounded-full bg-surface transition-transform duration-150 data-checked:translate-x-4.5" />
      </Switch.Root>
    </div>
  )
}

export function Case({ nom, detail, valeur, onChange, desactive, fort }: { nom: ReactNode; detail?: ReactNode; valeur: boolean; onChange: (v: boolean) => void; desactive?: boolean; fort?: boolean }) {
  const id = useId()
  return (
    <div className={`flex min-h-9 grow items-center gap-2.5 ${desactive ? 'opacity-50' : ''}`}>
      <Checkbox.Root id={id} checked={valeur} onCheckedChange={onChange} disabled={desactive} className="relative flex size-4 shrink-0 items-center justify-center rounded-sm border border-edge bg-surface before:absolute before:-inset-2 data-checked:border-ink data-checked:bg-ink">
        <Checkbox.Indicator className="text-on-ink">
          <Check size={12} strokeWidth={3} />
        </Checkbox.Indicator>
      </Checkbox.Root>
      <label htmlFor={id} className={`grow cursor-pointer py-1.5 ${fort ? 'text-[14px] font-semibold' : 'font-medium'}`}>
        {nom}
        {detail && <span className="block text-note font-normal text-ink-3">{detail}</span>}
      </label>
    </div>
  )
}

interface CurseurProps {
  nom: string
  valeur: number
  min: number
  max: number
  pas: number
  format: (v: number) => string
  onChange: (v: number) => void
  desactive?: boolean
  /** la valeur affichée devient un bouton qui ramène le réglage à son origine */
  origine?: { texte: string; atteinte: boolean; retablir: () => void }
}
export function Curseur({ nom, valeur, min, max, pas, format, onChange, desactive, origine: o }: CurseurProps) {
  return (
    <Slider.Root value={valeur} min={min} max={max} step={pas} largeStep={pas * 5} thumbAlignment="edge" disabled={desactive} onValueChange={(v) => onChange(v as number)} className="py-1 data-disabled:opacity-45">
      <div className="flex justify-between gap-3">
        <Slider.Label className="font-medium">{nom}</Slider.Label>
        {!o || desactive ? (
          <span className="text-ink-2">{format(valeur)}</span>
        ) : (
          <Bulle texte={o.atteinte ? 'Valeur par défaut' : `Revenir à ${o.texte}`}>
            <button type="button" aria-label={`${nom} : ${format(valeur)}. Revenir à la valeur par défaut, ${o.texte}`} aria-disabled={o.atteinte} onClick={() => o.atteinte || o.retablir()} className="relative -mx-1.5 rounded-sm px-1.5 text-ink-2 before:absolute before:-inset-y-1.5 before:inset-x-0 not-aria-disabled:font-semibold not-aria-disabled:text-ink not-aria-disabled:underline not-aria-disabled:decoration-edge not-aria-disabled:decoration-dotted not-aria-disabled:underline-offset-4 hover:not-aria-disabled:bg-control aria-disabled:cursor-default">
              {format(valeur)}
            </button>
          </Bulle>
        )}
      </div>
      <Slider.Control className="flex h-8 w-full touch-none items-center select-none">
        <Slider.Track className="h-1 w-full rounded-full bg-control">
          <Slider.Indicator className="rounded-full bg-ink" />
          <Slider.Thumb getAriaValueText={(_, v) => format(v)} className="size-4 rounded-full border-[1.5px] border-ink bg-surface has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-ink data-dragging:scale-110" />
        </Slider.Track>
      </Slider.Control>
    </Slider.Root>
  )
}

/** Choix exclusif compact. */
export function Segments<T extends string>({ nom, valeur, options, onChange, visible = true }: { nom: string; valeur: T; options: readonly (readonly [T, string])[]; onChange: (v: T) => void; visible?: boolean }) {
  return (
    <div className={visible ? 'py-1' : ''}>
      {visible && <div className="mb-1.5 font-medium">{nom}</div>}
      <RadioGroup aria-label={nom} value={valeur} onValueChange={(v) => onChange(v as T)} className="flex rounded-md bg-control p-0.5">
        {options.map(([v, t]) => (
          <Radio.Root key={v} value={v} className="flex h-8 grow items-center justify-center rounded-[6px] px-2 text-note font-medium whitespace-nowrap text-ink-2 hover:text-ink data-checked:bg-raised data-checked:text-ink data-checked:shadow-[0_1px_2px_rgb(20_28_40/0.16)]">
            {t}
          </Radio.Root>
        ))}
      </RadioGroup>
    </div>
  )
}

/** Groupe repliable dont l'état est retenu d'une visite à l'autre. */
export function Section({ id, titre, ouvert = false, children }: { id: string; titre: string; ouvert?: boolean; children: ReactNode }) {
  const [open, setOpen] = usePref(`section.${id}`, ouvert)
  return (
    <Collapsible.Root open={open} onOpenChange={setOpen} className="border-t border-line">
      <Collapsible.Trigger className="group flex h-11 w-full items-center justify-between rounded-sm text-[14px] font-semibold">
        {titre}
        <ChevronDown size={16} className="text-ink-3 transition-transform duration-200 group-data-panel-open:rotate-180" />
      </Collapsible.Trigger>
      <Collapsible.Panel className="repli">
        <div className="space-y-1 pb-4">{children}</div>
      </Collapsible.Panel>
    </Collapsible.Root>
  )
}
