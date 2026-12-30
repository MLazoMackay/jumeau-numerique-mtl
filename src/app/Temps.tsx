import { Popover } from '@base-ui/react/popover'
import { Radio } from '@base-ui/react/radio'
import { RadioGroup } from '@base-ui/react/radio-group'
import { Slider } from '@base-ui/react/slider'
import { ChevronDown, Pause, Play, SunMedium, TriangleAlert } from 'lucide-react'
import { memo, useMemo, useState } from 'react'
import { useApp } from '../state/store'
import { Calendrier } from './Calendrier'
import { useHoraire } from './lib/horaire'
import { ciel, journee } from './lib/soleil'
import { cle, dateBreve, dateLongue, depuisCle, heure, local, NB, versMs } from './lib/temps'
import { BoutonIcone } from './ui/controles'

const VITESSES = [1, 10, 60, 300]

/** Bascule lecture et pause ; quitter le direct fige d'abord l'heure affichée. */
export function basculerLecture() {
  const { clock, setClock } = useApp.getState()
  if (clock.live || clock.playing) setClock({ live: false, playing: false })
  else setClock({ playing: true, speed: clock.speed || 1 })
}

function Vitesse() {
  // Un lien partagé en pause porte vitesse=0 : la lecture reprendra à 1x, c'est donc la vitesse montrée
  const v = useApp((s) => (s.clock.live ? 1 : s.clock.speed || 1))
  const choisir = (speed: number) => useApp.getState().setClock(speed === 1 ? { speed } : { live: false, playing: true, speed })
  return (
    <>
      <RadioGroup aria-label="Vitesse du temps" value={v} onValueChange={(x) => choisir(x as number)} className="flex rounded-md bg-surface-2 p-0.75 @max-[880px]/scene:hidden">
        {VITESSES.map((x) => (
          <Radio.Root key={x} value={x} aria-label={x === 1 ? 'Vitesse réelle' : `${x} fois plus vite`} className="flex h-7.5 items-center justify-center rounded-[6px] px-1.75 font-medium text-ink-2 hover:text-ink data-checked:bg-raised data-checked:text-ink data-checked:shadow-[0_1px_2px_rgb(20_28_40/0.16)]">
            {x}x
          </Radio.Root>
        ))}
      </RadioGroup>
      <button type="button" aria-label={`Vitesse du temps : ${v} fois. Changer.`} onClick={() => choisir(VITESSES[(VITESSES.indexOf(v) + 1) % VITESSES.length])} className="hidden h-9 min-w-11 rounded-md bg-surface-2 px-2 font-semibold hover:bg-control active:scale-[0.97] @max-[880px]/scene:block">
        {v}x
      </button>
    </>
  )
}

/** L'heure, la date dessous : le tout ouvre le calendrier. */
function HeureEtDate() {
  const minute = useApp((s) => Math.floor(s.clock.now / 60_000))
  const [ouvert, setOuvert] = useState(false)
  const horsHoraire = useHoraire().hors.length > 0
  const l = local(minute * 60_000)
  const j = depuisCle(cle(l))
  return (
    <Popover.Root open={ouvert} onOpenChange={setOuvert}>
      <Popover.Trigger aria-label={`${heure(l.min)}, ${dateLongue(j)}.${horsHoraire ? ' Hors de l\'horaire de transport publié.' : ''} Changer la date.`} title={horsHoraire ? 'Date hors de l\'horaire de transport publié' : undefined} className="flex h-11 w-33 shrink-0 flex-col @max-[880px]/scene:w-auto justify-center rounded-md px-1.5 text-left hover:bg-surface-2 data-popup-open:bg-surface-2">
        <time className="text-clock font-semibold tracking-tight whitespace-nowrap">{heure(l.min)}</time>
        <span className="flex items-center gap-0.5 text-note whitespace-nowrap text-ink-3">
          <span className="@max-[880px]/scene:hidden">{dateBreve(j)}</span>
          <span className="hidden @max-[880px]/scene:inline">{dateBreve(j, true)}</span>
          {horsHoraire ? <TriangleAlert size={13} className="ml-0.5 shrink-0 text-ink-2" /> : <ChevronDown size={12} className="shrink-0" />}
        </span>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="top" align="start" sideOffset={14} collisionPadding={12} className="z-40">
          <Popover.Popup data-ui aria-label="Choisir une date" className="popup flotte p-3 outline-none">
            <Calendrier
              jour={j}
              onChange={(n) => {
                const s = useApp.getState()
                s.setTime(versMs(n, local(s.clock.now).min))
                setOuvert(false)
              }}
            />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  )
}

/** Sans ce lien, l'heure ne déplace que les véhicules : la lumière reste celle de l'ambiance choisie. */
function LienLumiere() {
  const lie = useApp((s) => s.view.lightMode === 'reel')
  return (
    <BoutonIcone
      nom={lie ? 'La lumière suit l\'heure' : 'Lier la lumière à l\'heure'} aria-label="Lier la lumière à l'heure" aria-pressed={lie}
      onClick={() => useApp.getState().setView({ lightMode: lie ? 'ambiance' : 'reel' })} className="-mx-1.5 aria-pressed:bg-surface-2 aria-pressed:text-ink @max-[380px]/scene:hidden"
    >
      <SunMedium size={18} strokeWidth={1.75} fill={lie ? 'var(--sun)' : 'none'} />
    </BoutonIcone>
  )
}

/** Largeur libre à garder entre le milieu de « 12 h » et celui d'une heure voisine, px : deux demi-textes et 12 px d'air. */
const ECART = 43
/** Le ruban de 24 h : la nuit, l'aube, le jour et le crépuscule calculés pour la date, avec les heures du lever et du coucher. Redessiné une fois par jour simulé. */
const Ruban = memo(function Ruban({ jour }: { jour: string }) {
  const { fond, lever, coucher, seuil } = useMemo(() => {
    const j = journee(depuisCle(jour))
    // Ruban trop court pour la durée du jour, en hiver surtout : « 12 h » s'efface au lieu de toucher le coucher
    return { seuil: Math.ceil((ECART * 1440) / Math.min(j.coucher - 720, 720 - j.lever)), fond: `linear-gradient(90deg, ${ciel(j).map((c) => `var(--ciel-${c.nom}) ${c.pc}%`).join(', ')})`, lever: j.lever, coucher: j.coucher }
  }, [jour])
  const repere = 'absolute top-7 -translate-x-1/2 text-[10.5px] leading-3.5 whitespace-nowrap'
  const pc = (m: number) => ({ left: `${m / 14.4}%` })
  return (
    <div className="pointer-events-none absolute inset-0 text-ink-3">
      <div className="absolute inset-x-0 top-2.75 h-2 rounded-full" style={{ background: fond }} />
      <span className={repere} style={pc(lever)}><span className="sr-only">Lever du soleil à </span>{heure(lever)}</span>
      <span className={`${repere} overflow-hidden`} style={{ ...pc(720), maxWidth: `calc((100cqw - ${seuil}px) * 999)` }} aria-hidden="true">12{NB}h</span>
      <span className={repere} style={pc(coucher)}><span className="sr-only">Coucher du soleil à </span>{heure(coucher)}</span>
    </div>
  )
})

function Defileur() {
  const minute = useApp((s) => Math.floor(s.clock.now / 60_000))
  const l = local(minute * 60_000)
  const jour = cle(l)
  return (
    <div className="@container relative h-10 min-w-0 grow @max-[640px]/scene:order-last @max-[640px]/scene:mx-3 @max-[640px]/scene:basis-full">
      <Ruban jour={jour} />
      <Slider.Root value={Math.floor(l.min)} min={0} max={1439} step={1} largeStep={15} onValueChange={(v) => useApp.getState().setTime(versMs(depuisCle(jour), v as number, (v as number) > l.min))}>
        <Slider.Control className="flex h-7.5 w-full cursor-pointer touch-none items-center select-none">
          <Slider.Track className="h-2 w-full">
            <Slider.Thumb aria-label="Heure de la journée" getAriaValueText={(_, v) => heure(v)} className="size-5.5 rounded-full border-3 border-surface bg-sun shadow-[0_0_0_1px_var(--edge)] before:absolute before:-inset-3 has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-ink" />
          </Slider.Track>
        </Slider.Control>
      </Slider.Root>
    </div>
  )
}

/** Une seule horloge : elle déplace à la fois le soleil réel et les véhicules. Une rangée ; deux quand la carte est étroite, le ruban prenant la seconde. */
export function BarreTemps() {
  const joue = useApp((s) => s.clock.playing || s.clock.live)
  const direct = useApp((s) => s.clock.live)
  return (
    <section aria-label="Date et heure simulées" className="temps flotte flex items-center gap-3.5 pr-3.5 pl-2.5 @max-[960px]/scene:gap-2.5 @max-[640px]/scene:flex-wrap @max-[640px]/scene:gap-x-2 @max-[640px]/scene:gap-y-1 @max-[640px]/scene:px-2 @max-[640px]/scene:pt-2 @max-[640px]/scene:pb-1.5">
      <BoutonIcone nom={joue ? 'Mettre en pause' : 'Lecture'} onClick={basculerLecture} className="size-10! bg-ink text-on-ink! hover:bg-ink-2!">
        {joue ? <Pause size={17} fill="currentColor" strokeWidth={0} /> : <Play size={17} fill="currentColor" strokeWidth={0} className="translate-x-px" />}
      </BoutonIcone>
      <div className="-mx-1.5 @max-[640px]/scene:mr-auto"><HeureEtDate /></div>
      <Defileur />
      <LienLumiere />
      <Vitesse />
      <button type="button" aria-pressed={direct} onClick={() => useApp.getState().setClock({ live: true, playing: true, speed: 1 })} className="flex h-9 shrink-0 items-center gap-1.5 rounded-md bg-surface-2 px-2.5 font-semibold hover:bg-control active:scale-[0.97]">
        <span className={`size-1.5 rounded-full ${direct ? 'bg-ink' : 'ring-[1.5px] ring-edge ring-inset'}`} />
        Maintenant
      </button>
    </section>
  )
}
