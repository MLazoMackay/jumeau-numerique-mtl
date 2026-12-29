import * as THREE from 'three'
import classes from '../../../shared/classes.json'

export const GROUND = classes.ground
export const BUILDING = classes.building
export type GroundClass = keyof typeof GROUND
export type BuildingClass = keyof typeof BUILDING
export type LightPreset = 'aube' | 'jour' | 'coucher' | 'soir' | 'nuit'

/** Couleurs d'albédo (sRGB) et lumières d'une ambiance. Base échantillonnée sur Apple Maps, voir docs/design.md. */
export interface Mood {
  ground: Record<GroundClass, string>
  roof: Record<BuildingClass, string>
  wall: Record<BuildingClass, string>
  tree: [light: string, mid: string, dark: string]
  sky: string
  horizon: string
  sun: string
  sunI: number
  ambientSky: string
  ambientGround: string
  ambientI: number
  /** 0 à 1 : fenêtres et lampadaires allumés */
  lamps: number
  label: string
  halo: string
}

const dayGround: Record<GroundClass, string> = {
  ground: '#F4F3EE', block: '#F6F5F1', commercial: '#FBF1DA', park: '#BFE4A0', wood: '#A9D58D', grass: '#D0EAB6', water: '#93D6F3',
  motorway: '#B4BDC2', arterial: '#C2C9CC', street: '#CED3D5', service: '#DEE1E1', sidewalk: '#FBFAF7', path: '#F3EBD8', cycleway: '#D6E3D9',
  rail: '#D3D0CA', plaza: '#F5EFE3', sand: '#F3E6C3', pitch: '#A8D99A', industrial: '#ECEBE7', runway: '#C9CED1', marking: '#FFFFFF',
  structure: '#DAD9D4', context: '#EFEFEB', cemetery: '#C9E3B4', wetland: '#B5DDB4', parking: '#E3E4E3',
}
const grey = (roof: string, wall: string, c: [string, string], civ: [string, string]): Pick<Mood, 'roof' | 'wall'> => ({
  roof: { residential: roof, commercial: c[0], civic: civ[0], industrial: roof, religious: civ[0], landmark: civ[0], context: roof },
  wall: { residential: wall, commercial: c[1], civic: civ[1], industrial: wall, religious: civ[1], landmark: civ[1], context: wall },
})
const tint = (src: Record<GroundClass, string>, mul: string, over: Partial<Record<GroundClass, string>> = {}) => {
  const m = new THREE.Color(mul)
  const out = {} as Record<GroundClass, string>
  for (const k of Object.keys(src) as GroundClass[]) out[k] = `#${new THREE.Color(src[k]).multiply(m).getHexString()}`
  return { ...out, ...over }
}

export const MOODS: Record<LightPreset, Mood> = {
  jour: {
    ground: dayGround, ...grey('#EFEFED', '#E2E2E0', ['#F6EDD6', '#EBE0C6'], ['#F1ECE4', '#E6E0D6']),
    tree: ['#C4DFAE', '#A3C489', '#86AC72'],
    sky: '#BFE0F5', horizon: '#EAF3F8', sun: '#FFF4E2', sunI: 1.95, ambientSky: '#E9F1FF', ambientGround: '#E6E1D8', ambientI: 1.9,
    lamps: 0, label: '#4A545F', halo: '#FFFFFF',
  },
  aube: {
    ground: tint(dayGround, '#F3E4E6', { water: '#A9C7E2' }), ...grey('#F1E6E4', '#E2D6D8', ['#F6E6D2', '#EAD8C6'], ['#F2E4DC', '#E4D5D0']),
    tree: ['#C9D2A9', '#A2B48A', '#7F9779'],
    sky: '#9FBFE6', horizon: '#F9DCCB', sun: '#FFD0A8', sunI: 1.9, ambientSky: '#CFDcF7', ambientGround: '#D9CBC8', ambientI: 1.5,
    lamps: 0.25, label: '#4D4E5E', halo: '#FCF4F0',
  },
  coucher: {
    ground: tint(dayGround, '#F5E1D2', { water: '#A9BBD6' }), ...grey('#F1E3D8', '#E4D4CB', ['#F5E2C6', '#EAD3B6'], ['#F1DFD0', '#E4CFC1']),
    tree: ['#D2CC94', '#A5AA78', '#7C8A66'],
    sky: '#8FA9D6', horizon: '#FBD0A4', sun: '#FFB877', sunI: 2.35, ambientSky: '#C2CBEB', ambientGround: '#CDB9AE', ambientI: 1.35,
    lamps: 0.35, label: '#544B58', halo: '#FBF0E6',
  },
  soir: {
    ground: tint(dayGround, '#5C6A8E', { water: '#33507C' }), ...grey('#7C87A4', '#656F8D', ['#857F92', '#716A7E'], ['#828096', '#6B6A83']),
    tree: ['#5F7F70', '#476259', '#354A47'],
    sky: '#26375F', horizon: '#8A7FA6', sun: '#9DB2F0', sunI: 0.75, ambientSky: '#A9B9EA', ambientGround: '#5D5F7C', ambientI: 1.35,
    lamps: 0.8, label: '#CDD5E3', halo: '#2B334A',
  },
  nuit: {
    ground: tint(dayGround, '#36425F', { water: '#14294A' }), ...grey('#525E7C', '#3C4662', ['#565468', '#444256'], ['#54556C', '#40415A']),
    tree: ['#3C5F54', '#2A463F', '#1D332F'],
    sky: '#0B1428', horizon: '#26324F', sun: '#8FA6E0', sunI: 0.55, ambientSky: '#8C9CCB', ambientGround: '#3A4059', ambientI: 1.2,
    lamps: 1, label: '#AEB9CC', halo: '#161C2B',
  },
}

/** Ambiance numérique interpolable, en couleurs linéaires. */
export interface MoodValues {
  ground: THREE.Color[]
  roof: THREE.Color[]
  wall: THREE.Color[]
  tree: THREE.Color[]
  c: Record<'sky' | 'horizon' | 'sun' | 'ambientSky' | 'ambientGround' | 'label' | 'halo', THREE.Color>
  n: Record<'sunI' | 'ambientI' | 'lamps', number>
}
const MAXG = 32
const MAXB = 8
const col = (h: string) => new THREE.Color(h)
const arr = (m: Record<string, string>, ids: Record<string, number>, n: number) => {
  const a = Array.from({ length: n }, () => col('#FF00FF'))
  for (const [k, i] of Object.entries(ids)) a[i] = col(m[k])
  return a
}
export function values(m: Mood): MoodValues {
  return {
    ground: arr(m.ground, GROUND, MAXG), roof: arr(m.roof, BUILDING, MAXB), wall: arr(m.wall, BUILDING, MAXB), tree: m.tree.map(col),
    c: { sky: col(m.sky), horizon: col(m.horizon), sun: col(m.sun), ambientSky: col(m.ambientSky), ambientGround: col(m.ambientGround), label: col(m.label), halo: col(m.halo) },
    n: { sunI: m.sunI, ambientI: m.ambientI, lamps: m.lamps },
  }
}
export const VALUES = Object.fromEntries(Object.entries(MOODS).map(([k, m]) => [k, values(m)])) as Record<LightPreset, MoodValues>

/** Écrit dans `out` le mélange de deux ambiances. */
export function mix(out: MoodValues, a: MoodValues, b: MoodValues, t: number) {
  const list = (o: THREE.Color[], x: THREE.Color[], y: THREE.Color[]) => o.forEach((c, i) => c.lerpColors(x[i], y[i], t))
  list(out.ground, a.ground, b.ground)
  list(out.roof, a.roof, b.roof)
  list(out.wall, a.wall, b.wall)
  list(out.tree, a.tree, b.tree)
  for (const k of Object.keys(out.c) as (keyof MoodValues['c'])[]) out.c[k].lerpColors(a.c[k], b.c[k], t)
  for (const k of Object.keys(out.n) as (keyof MoodValues['n'])[]) out.n[k] = a.n[k] + (b.n[k] - a.n[k]) * t
}

/** Ambiance selon la hauteur réelle du soleil (degrés). */
export function moodForAltitude(alt: number, morning: boolean): [LightPreset, LightPreset, number] {
  const low: LightPreset = morning ? 'aube' : 'coucher'
  const s = (x: number, a: number, b: number) => THREE.MathUtils.smoothstep(x, a, b)
  if (alt >= 4) return [low, 'jour', s(alt, 4, 14)]
  if (alt >= -5) return ['soir', low, s(alt, -5, 1)]
  return ['nuit', 'soir', s(alt, -14, -6)]
}
