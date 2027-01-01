import { create } from 'zustand'
import type { LightPreset } from '../engine/lighting/palette'

export type Quality = 'auto' | 'elevee' | 'moyenne' | 'basse'
export type TransitMode = 'metro' | 'bus' | 'rem' | 'train'
export type PanelId = 'vue' | 'transport'

/** Tout ce que le panneau Vue peut régler. Lu par le moteur à chaque image. */
export interface ViewState {
  /** 'ambiance' : lumière choisie ; 'reel' : soleil et couleurs suivent l'horloge */
  lightMode: 'ambiance' | 'reel'
  lightPreset: LightPreset
  /** degrés depuis le nord vrai, sens horaire (mode ambiance) */
  sunAzimuth: number
  sunAltitude: number
  sunIntensity: number
  ambient: number
  shadows: boolean
  shadowStrength: number
  ao: boolean
  haze: number
  fov: number
  quality: Quality
  /** multiplicateur de niveau de détail ; 'auto' = suit la qualité */
  detail: 'auto' | number
  buildings: boolean
  trees: boolean
  /** 0 à 1 */
  treeDensity: number
  labels: { rues: boolean; lieux: boolean; stations: boolean }
}

export interface TransitState {
  modes: Record<TransitMode, boolean>
  /** couronnes : bus de Laval, de Longueuil et d'exo */
  suburbanBuses: boolean
  tracks: boolean
  stops: boolean
  /** véhicule suivi par la caméra */
  follow: string | null
}

export interface ClockState {
  /** vrai : l'horloge suit l'heure réelle */
  live: boolean
  playing: boolean
  /** secondes simulées par seconde réelle */
  speed: number
  /** ms epoch, publié ~4 fois par seconde par le moteur ; écrire via setTime */
  now: number
}

export interface Selection {
  kind: 'vehicule' | 'station' | 'batiment' | 'arbre'
  id: string
  title: string
  lines: { label: string; value: string }[]
  color?: string
  /** avis de la STM sur la ligne, dans ses mots */
  note?: string
}

export interface LiveState {
  ready: boolean
  /** le réseau ne livre pas les fichiers de démarrage ; le moteur les redemande */
  coupure: boolean
  loading: number
  fps: number
  heading: number
  pitch: number
  distance: number
  /** lieu sous la caméra : arrondissement ou ville liée */
  place: string
  /** véhicules en service par mode à l'heure simulée */
  counts: Record<TransitMode, number>
  dark: boolean
  selection: Selection | null
}

/** Temps réel de la STM, publié par la couche transport (src/engine/transit/live). */
export interface DirectState {
  /** `absent` : site publié sans relais ; `repos` : heure déplacée ou bus masqués ; `panne` : l'horaire planifié tient lieu */
  etat: 'absent' | 'repos' | 'attente' | 'direct' | 'panne'
  /** bus à leur position réelle */
  bus: number
  /** heure des dernières positions reçues, ms, horloge de l'appareil ; 0 : aucune */
  recu: number
  /** vrai si les positions viennent du simulateur de développement */
  simule: boolean
  /** messages du métro autres que « service normal », dans les mots de la STM */
  metro: { lines: string[]; text: string }[]
  /** lignes de bus touchées par un avis */
  lignesAvis: number
}

export interface AppState {
  view: ViewState
  transit: TransitState
  clock: ClockState
  live: LiveState
  direct: DirectState
  /** `dernier` : panneau rendu par le bouton « Afficher le panneau » quand `panel` est null */
  ui: { panel: PanelId | null; dernier: PanelId; theme: 'auto' | 'clair' | 'sombre' }
  setView: (p: Partial<ViewState>) => void
  setTransit: (p: Partial<TransitState>) => void
  setClock: (p: Partial<Omit<ClockState, 'now'>>) => void
  /** saut dans le temps demandé par l'utilisateur */
  setTime: (ms: number) => void
  setLive: (p: Partial<LiveState>) => void
  setDirect: (p: Partial<DirectState>) => void
  setUi: (p: Partial<AppState['ui']>) => void
  resetView: () => void
}

/** Téléphone ou petite tablette : mémoire graphique limitée et puce qui chauffe, la qualité s'y ajuste d'elle-même. */
export const MOBILE = typeof matchMedia === 'function' && matchMedia('(pointer: coarse) and (max-device-width: 900px)').matches

export const DEFAULT_VIEW: ViewState = {
  lightMode: 'ambiance', lightPreset: 'jour', sunAzimuth: 205, sunAltitude: 48, sunIntensity: 1, ambient: 1,
  shadows: true, shadowStrength: 0.75, ao: true, haze: 0.8, fov: 32, quality: MOBILE ? 'auto' : 'elevee', detail: 'auto',
  buildings: true, trees: true, treeDensity: 1, labels: { rues: true, lieux: true, stations: true },
}

export const useApp = create<AppState>()((set) => ({
  view: DEFAULT_VIEW,
  transit: { modes: { metro: true, bus: false, rem: true, train: true }, suburbanBuses: true, tracks: true, stops: true, follow: null },
  clock: { live: true, playing: true, speed: 1, now: Date.now() },
  live: { ready: false, coupure: false, loading: 0, fps: 60, heading: 0, pitch: 55, distance: 1800, place: '', counts: { metro: 0, bus: 0, rem: 0, train: 0 }, dark: false, selection: null },
  direct: { etat: 'absent', bus: 0, recu: 0, simule: false, metro: [], lignesAvis: 0 },
  ui: { panel: 'vue', dernier: 'vue', theme: 'auto' },
  setView: (p) => set((s) => ({ view: { ...s.view, ...p } })),
  setTransit: (p) => set((s) => ({ transit: { ...s.transit, ...p } })),
  setClock: (p) => set((s) => ({ clock: { ...s.clock, ...p } })),
  setTime: (ms) => set((s) => ({ clock: { ...s.clock, live: false, now: ms } })),
  setLive: (p) => set((s) => ({ live: { ...s.live, ...p } })),
  setDirect: (p) => set((s) => ({ direct: { ...s.direct, ...p } })),
  setUi: (p) => set((s) => ({ ui: { ...s.ui, ...p, dernier: p.panel ?? s.ui.panel ?? s.ui.dernier } })),
  resetView: () => set({ view: DEFAULT_VIEW }),
}))
