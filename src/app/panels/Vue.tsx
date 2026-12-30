import { NumberField } from '@base-ui/react/number-field'
import { Radio } from '@base-ui/react/radio'
import { RadioGroup } from '@base-ui/react/radio-group'
import { RotateCcw, SunMedium } from 'lucide-react'
import { useId } from 'react'
import type { LightPreset, Mood } from '../../engine/lighting/palette'
import { sunPosition } from '../../engine/lighting/sun'
import { DEFAULT_VIEW, type Quality, useApp, type ViewState } from '../../state/store'
import { Cadran } from '../Cadran'
import { degres, pourcent } from '../lib/format'
import { type Modules, useMoteur } from '../lib/moteur'
import { direction, HORIZON, journee } from '../lib/soleil'
import { cleDe, depuisCle, heure, NB } from '../lib/temps'
import { Case, Curseur, Interrupteur, Section, Segments } from '../ui/controles'
import type { Panneau } from './index'

export const vue: Panneau = { id: 'vue', nom: 'Vue', titre: 'Vue', icone: SunMedium, Corps: Vue }

const AMBIANCES: [LightPreset, string][] = [['aube', 'Aube'], ['jour', 'Jour'], ['coucher', 'Coucher'], ['soir', 'Soir'], ['nuit', 'Nuit']]
const setView = (p: Partial<ViewState>) => useApp.getState().setView(p)

/** Clés de ViewState d'un type donné : chaque réglage ne s'abonne qu'à sa propre valeur. */
type Cles<T> = { [K in keyof ViewState]: ViewState[K] extends T ? (T extends ViewState[K] ? K : never) : never }[keyof ViewState]

function Glissiere({ k, si, ...p }: { k: Cles<number>; nom: string; min: number; max: number; pas: number; format: (v: number) => string; si?: Cles<boolean> }) {
  const v = useApp((s) => s.view[k])
  const actif = useApp((s) => !si || s.view[si])
  const d = DEFAULT_VIEW[k]
  const origine = { texte: p.format(d), atteinte: Math.abs(v - d) < p.pas / 2, retablir: () => setView({ [k]: d }) }
  return <Curseur {...p} valeur={v} desactive={!actif} origine={origine} onChange={(x) => setView({ [k]: x })} />
}
function Bascule({ k, ...p }: { k: Cles<boolean>; nom: string; detail?: string }) {
  const v = useApp((s) => s.view[k])
  return <Interrupteur {...p} valeur={v} onChange={(x) => setView({ [k]: x })} />
}

/** Vignette : la même petite scène, peinte avec les vraies couleurs de l'ambiance. */
function Vignette({ m, lune }: { m?: Mood; lune: boolean }) {
  const id = useId()
  if (!m) return <span className="block h-10 w-full rounded-[6px] bg-control" />
  return (
    <svg viewBox="0 0 52 40" className="block w-full rounded-[6px]" aria-hidden="true">
      <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stopColor={m.sky} />
        <stop offset="1" stopColor={m.horizon} />
      </linearGradient>
      <rect width="52" height="24" fill={`url(#${id})`} />
      <circle cx="40" cy={lune ? 8 : 12} r={lune ? 3 : 4} fill={lune ? '#E8EDF7' : m.sun} />
      <rect y="22" width="52" height="18" fill={m.ground.ground} />
      <path d="M52 27 24 40H52Z" fill={m.ground.water} />
      <path d="M0 31 13 40H0Z" fill={m.ground.park} />
      <path d="M8 12 15 9 22 12V29L15 32 8 29Z" fill={m.wall.residential} />
      <path d="M8 12 15 9 22 12 15 15Z" fill={m.roof.residential} />
      <path d="M15 15 22 12V29L15 32Z" fill="#101828" fillOpacity=".12" />
      <path d="M24 20 30 17.5 36 20V28L30 30.5 24 28Z" fill={m.wall.commercial} />
      <path d="M24 20 30 17.5 36 20 30 22.5Z" fill={m.roof.commercial} />
      <path d="M30 22.5 36 20V28L30 30.5Z" fill="#101828" fillOpacity=".12" />
      {m.lamps > 0.6 && <path d="M10.5 17v2M12.5 18v2M10.5 23v2M17.5 19v2M19.5 18v2M27 24v1.5M32.5 24v1.5" stroke="#FFD98A" strokeWidth="1.2" />}
      <circle cx="5" cy="30" r="3.2" fill={m.tree[1]} />
    </svg>
  )
}

function Ambiances({ m }: { m: Modules | null }) {
  const choisie = useApp((s) => (s.view.lightMode === 'reel' ? null : s.view.lightPreset))
  const choisir = (p: LightPreset) => {
    const s = m?.PRESET_SUN[p]
    setView({ lightMode: 'ambiance', lightPreset: p, ...(s ? { sunAzimuth: s.azimuth, sunAltitude: s.altitude } : {}) })
  }
  return (
    <RadioGroup aria-label="Ambiance" value={choisie ?? ''} onValueChange={(v) => choisir(v as LightPreset)} className="grid grid-cols-5 gap-2 pt-1">
      {AMBIANCES.map(([id, nom]) => (
        // Recliquer sur l'ambiance active remet son soleil d'origine
        <Radio.Root key={id} value={id} onClick={() => id === choisie && choisir(id)} className="group rounded-md text-center text-note text-ink-2 data-checked:font-semibold data-checked:text-ink">
          <span className="mb-1 block rounded-md p-0.5 ring-1 ring-transparent group-hover:ring-edge group-data-checked:ring-2 group-data-checked:ring-ink">
            <Vignette m={m?.MOODS[id]} lune={id === 'soir' || id === 'nuit'} />
          </span>
          {nom}
        </Radio.Root>
      ))}
    </RadioGroup>
  )
}

function Angle({ k, nom, max, note }: { k: 'sunAzimuth' | 'sunAltitude'; nom: string; max: number; note?: (v: number) => string }) {
  const id = useId()
  const v = useApp((s) => s.view[k])
  return (
    <NumberField.Root id={id} value={Math.round(v)} min={k === 'sunAzimuth' ? 0 : 2} max={max} largeStep={10} onValueChange={(x) => x !== null && setView({ [k]: x })} className="flex items-center gap-2">
      <label htmlFor={id} className="font-medium">{nom}</label>
      <NumberField.Group className="flex h-8 items-center rounded-md bg-control pr-2 focus-within:outline-2 focus-within:outline-offset-1 focus-within:outline-ink">
        <NumberField.Input className="w-9 bg-transparent text-right outline-none" />°
      </NumberField.Group>
      {note && <span className="text-note text-ink-3">{note(v)}</span>}
    </NumberField.Root>
  )
}

/** Sous le cadran : deux champs en mode ambiance, la journée du vrai soleil en mode réel. */
function Legende() {
  const reel = useApp((s) => s.view.lightMode === 'reel')
  return reel ? <Journee /> : (
    <div className="flex items-center justify-between">
      <Angle k="sunAzimuth" nom="Azimut" max={359} />
      <Angle k="sunAltitude" nom="Hauteur" max={88} />
    </div>
  )
}
function Journee() {
  const jour = useApp((s) => cleDe(s.clock.now))
  const minute = useApp((s) => Math.floor(s.clock.now / 60_000))
  const j = journee(depuisCle(jour))
  const p = sunPosition(minute * 60_000)
  return (
    <p className="text-note text-ink-2">
      {p.altitude < HORIZON ? 'Soleil sous l\'horizon.' : `Soleil à ${degres(p.altitude)} de hauteur, au ${direction(p.azimuth)}.`} Lever à {heure(j.lever)}, coucher à {heure(j.coucher)}, {degres(j.midi.alt)} au plus haut.
    </p>
  )
}

function SoleilReel() {
  const reel = useApp((s) => s.view.lightMode === 'reel')
  return <Interrupteur nom="Soleil réel" detail="La lumière suit la date et l'heure affichées" valeur={reel} onChange={(v) => setView({ lightMode: v ? 'reel' : 'ambiance' })} />
}

function Etiquettes() {
  const l = useApp((s) => s.view.labels)
  const noms: [keyof ViewState['labels'], string][] = [['rues', 'Rues'], ['lieux', 'Lieux'], ['stations', 'Stations']]
  return (
    <div role="group" aria-label="Étiquettes">
      <div className="flex min-h-9 items-center font-medium">Étiquettes</div>
      <div className="flex gap-2">
        {noms.map(([k, nom]) => <Case key={k} nom={nom} valeur={l[k]} onChange={(v) => setView({ labels: { ...l, [k]: v } })} />)}
      </div>
    </div>
  )
}

const QUALITES: [Quality, string][] = [['auto', 'Auto'], ['elevee', 'Élevée'], ['moyenne', 'Moyenne'], ['basse', 'Basse']]
function Qualite() {
  const q = useApp((s) => s.view.quality)
  const fps = useApp((s) => s.live.fps)
  return (
    <>
      <Segments nom="Qualité" valeur={q} options={QUALITES} onChange={(v) => setView({ quality: v })} />
      <p className="text-note text-ink-3">{fps}{NB}images par seconde en ce moment</p>
    </>
  )
}
function Detail() {
  const d = useApp((s) => s.view.detail)
  const auto = d === 'auto'
  return (
    <>
      <Case nom="Niveau de détail automatique" valeur={auto} onChange={(v) => setView({ detail: v ? 'auto' : 1 })} />
      <Curseur nom="Niveau de détail" valeur={auto ? 1 : d} min={0.4} max={2} pas={0.1} format={(v) => (auto ? 'Automatique' : pourcent(v))} desactive={auto} origine={{ texte: 'automatique', atteinte: false, retablir: () => setView({ detail: 'auto' }) }} onChange={(v) => setView({ detail: v })} />
    </>
  )
}
function Theme() {
  const t = useApp((s) => s.ui.theme)
  return <Segments nom="Thème de l'interface" valeur={t} options={[['auto', 'Suit la lumière'], ['clair', 'Clair'], ['sombre', 'Sombre']]} onChange={(theme) => useApp.getState().setUi({ theme })} />
}
function Reinitialiser() {
  const defaut = useApp((s) => s.view === DEFAULT_VIEW)
  return (
    <button type="button" aria-disabled={defaut} onClick={() => useApp.getState().resetView()} className="mt-4 flex h-9 w-full items-center justify-center gap-2 rounded-md bg-control font-semibold hover:text-ink-2 active:scale-[0.985] aria-disabled:cursor-default aria-disabled:opacity-50">
      <RotateCcw size={15} /> Rétablir les réglages d'origine
    </button>
  )
}

function Vue() {
  const m = useMoteur()
  return (
    <>
      <Ambiances m={m} />
      <div className="mt-2"><SoleilReel /></div>
      <div className="mx-auto max-w-80"><Cadran /></div>
      <div className="mt-1 mb-4 min-h-8"><Legende /></div>
      <Section id="couches" titre="Couches" ouvert>
        <Bascule k="buildings" nom="Bâtiments" />
        <Bascule k="trees" nom="Arbres" />
        <Glissiere k="treeDensity" si="trees" nom="Densité des arbres" min={0} max={1} pas={0.05} format={pourcent} />
        <Etiquettes />
      </Section>
      <Section id="lumiere" titre="Lumière et ombres">
        <Glissiere k="sunIntensity" nom="Intensité du soleil" min={0} max={2} pas={0.05} format={pourcent} />
        <Glissiere k="ambient" nom="Lumière ambiante" min={0} max={2} pas={0.05} format={pourcent} />
        <Bascule k="shadows" nom="Ombres portées" />
        <Glissiere k="shadowStrength" si="shadows" nom="Force des ombres" min={0} max={1} pas={0.05} format={pourcent} />
        <Bascule k="ao" nom="Occlusion ambiante" detail="Assombrit doucement les creux et les pieds de mur" />
        <Glissiere k="haze" nom="Brume" min={0} max={2} pas={0.05} format={pourcent} />
      </Section>
      <Section id="qualite" titre="Caméra et affichage">
        <Glissiere k="fov" nom="Champ de vision" min={15} max={60} pas={1} format={degres} />
        <Qualite />
        <Detail />
        {/* Sur grand écran, le thème est dans le rail */}
        <div className="md:hidden"><Theme /></div>
      </Section>
      <Reinitialiser />
    </>
  )
}
