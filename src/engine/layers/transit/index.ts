import * as THREE from 'three'
import { type DirectState, useApp, type Selection, type TransitMode } from '../../../state/store'
import type { Engine } from '../../Engine'
import { shared } from '../../lighting/Lighting'
import { VALUES } from '../../lighting/palette'
import { loadTimetable, serviceOrigin, type Timetable } from '../../transit/Timetable'
import { GROUND, LiveBuses } from '../../transit/live/LiveBuses'
import { workerRead } from '../../transit/live/read'
import { RELAIS } from '../../transit/live/relais'
import { MODES, type Station, type VehicleFrame } from '../../transit/types'
import type { Frame, Layer, Pick } from '../../types'
import type { LabelsApi, PointLabel } from '../labels/types'
import { type Car, type Consist, consistFor, LIVERY_OF } from './fleet'
import { Follow } from './follow'
import { BUILD, type CarKind } from './geometry'
import { type Spot, stationSpots, trimWay } from './align'
import { busId, busOf, liveInfo, stationId, stationInfo, tripOf, vehicleId, vehicleInfo } from './info'
import { Lines, screenUniforms } from './lines'
import { disposeVehicleMaterials, vehicleMaterial, vehicleUniforms } from './livery'
import { Pills, type StopMark, Stops } from './marks'
import { Cursor, makeWay, type Way } from './path'

/** Distances caméra-cible (m) : grossissement progressif, puis passage du modèle à la pastille. */
export const GROW = [700, 1800] as const
export const PILL = { bus: [3600, 5200], rail: [2700, 4200] } as const
/** largeur minimale à l'écran d'un modèle grossi, px CSS */
const MIN_PX = { bus: 9, rail: 12 }
/** nombre maximal de voitures par modèle */
const CAP: Record<CarKind, number> = { bus: 1500, articFront: 400, articRear: 400, azurMid: 640, azurEnd: 192, mr73Mid: 480, mr73End: 192, rem: 320, coach: 160, cab: 40, loco: 40 }
const STOPS_FAR = 1100
const SEEN = 10

const NONE: DirectState['metro'] = []
const smooth = THREE.MathUtils.smoothstep

/** Instances d'une voiture : `under` = vue à travers le sol. */
export class Fleet {
  n = 0
  /** vrai si une voiture a changé de place ou de taille depuis l'image précédente, est apparue ou a disparu */
  moved = false
  private was = 0
  readonly meshes: THREE.InstancedMesh[]
  private inst: THREE.InstancedBufferAttribute
  private line: THREE.InstancedBufferAttribute
  private ranges = [0, 1, 2].map(() => ({ start: 0, count: 0 }))
  private matrix: THREE.InstancedBufferAttribute

  constructor(kind: CarKind, private cap: number, under: boolean) {
    const g = BUILD[kind]()
    this.inst = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4).setUsage(THREE.DynamicDrawUsage)
    this.line = new THREE.InstancedBufferAttribute(new Uint8Array(cap * 4), 4, true).setUsage(THREE.DynamicDrawUsage)
    g.setAttribute('aInst', this.inst)
    g.setAttribute('aLine', this.line)
    const livery = LIVERY_OF[kind]
    this.meshes = (under ? ([2, 1] as const) : ([0] as const)).map((ghost, i) => {
      const m = new THREE.InstancedMesh(g, vehicleMaterial(livery, ghost), i ? 1 : cap)
      m.frustumCulled = false
      m.matrixAutoUpdate = false
      m.visible = false
      m.receiveShadow = !under
      m.renderOrder = under ? 710 + i : 0
      return m
    })
    this.matrix = this.meshes[0].instanceMatrix.setUsage(THREE.DynamicDrawUsage)
    for (const m of this.meshes) m.instanceMatrix = this.matrix
  }

  begin() {
    this.was = this.n
    this.n = 0
    this.moved = false
  }

  /** Pose une voiture : centre, axe avant unitaire, échelles. */
  push(x: number, y: number, z: number, fx: number, fy: number, fz: number, sx: number, sy: number, sz: number, car: Car, alpha: number, seed: number, rgb: number) {
    if (this.n >= this.cap) return
    const i = this.n++
    const M = this.matrix.array
    const o = i * 16
    const px = M[o + 12]
    const pz = M[o + 14]
    const ps = M[o + 5]
    // X = haut x avant (horizontal), Y = avant x X
    const h = Math.hypot(fx, fz) || 1
    const xx = fz / h
    const xz = -fx / h
    M[o] = xx * sx
    M[o + 1] = 0
    M[o + 2] = xz * sx
    M[o + 3] = 0
    M[o + 4] = fy * xz * sy
    M[o + 5] = (fz * xx - fx * xz) * sy
    M[o + 6] = -fy * xx * sy
    M[o + 7] = 0
    M[o + 8] = fx * sz
    M[o + 9] = fy * sz
    M[o + 10] = fz * sz
    M[o + 11] = 0
    M[o + 12] = x
    M[o + 13] = y
    M[o + 14] = z
    M[o + 15] = 1
    if (M[o + 12] !== px || M[o + 14] !== pz || M[o + 5] !== ps) this.moved = true
    const a = i * 4
    const I = this.inst.array
    I[a] = car.variant
    I[a + 1] = car.light
    I[a + 2] = seed
    I[a + 3] = alpha
    const L = this.line.array
    L[a] = rgb >> 16
    L[a + 1] = (rgb >> 8) & 255
    L[a + 2] = rgb & 255
  }

  commit(cast: boolean, warm: boolean) {
    if (this.n !== this.was) this.moved = true
    const at = [this.matrix, this.inst, this.line]
    for (const m of this.meshes) {
      m.visible = this.n > 0 || warm
      m.count = this.n
      m.castShadow = cast || warm
    }
    if (!this.n) return
    for (let i = 0; i < 3; i++) {
      this.ranges[i].count = this.n * at[i].itemSize
      at[i].updateRanges.length = 0
      at[i].updateRanges.push(this.ranges[i])
      at[i].needsUpdate = true
    }
  }
  dispose() {
    this.meshes[0].geometry.dispose()
    for (const m of this.meshes) m.dispose()
  }
}

/**
 * Transport en commun : tracés, stations et véhicules à l'heure de l'horloge. De près, des modèles 3D à l'échelle ; puis ils
 * grossissent pour rester lisibles ; au loin, des pastilles à la couleur de la ligne. Le métro se voit à travers le sol.
 */
export default class TransitLayer implements Layer {
  readonly id = 'transit'
  readonly object = new THREE.Group()
  /** horaire compilé, lu aussi par l'interface */
  timetable?: Timetable
  /** bus de la STM à leur position réelle, si le site est publié avec un relais */
  live?: LiveBuses
  private reader?: ReturnType<typeof workerRead>
  moving = false
  private casting = false
  /** durée lissée de la mise à jour, ms, et véhicules dessinés */
  readonly stats = { ms: 0, vehicles: 0, cars: 0 }

  private engine!: Engine
  private lines!: Lines
  private pills = new Pills()
  private stations = new Stops(false, 800)
  private stops = new Stops(true, 795)
  private fleets = new Map<CarKind, Fleet>()
  private ghosts = new Map<CarKind, Fleet>()
  private ways: Way[] = []
  private peaks = new Map<number, boolean>()
  private rgb: number[] = []
  private follow!: Follow

  private cur = new Cursor()
  private sphere = new THREE.Sphere()
  private fwd = new THREE.Vector3()
  private cam = new THREE.Vector3()
  private pts = new Float32Array(10 * 3)
  private white = new THREE.Color(1, 1, 1)
  private frame?: VehicleFrame
  /** véhicules dessinés : avant xyz, arrière xyz, largeur m, indice dans la trame, hauteur m (0 : pastille), 1 si souterrain */
  private seen = new Float32Array(2048 * SEEN)
  private seenN = 0

  /** repères de toutes les stations, au centre des voies */
  private spots: Spot[] = []
  /** repères affichés : `h` = altitude ; `first` : porte le nom de la station */
  private marks: { s: Station; x: number; y: number; h: number; colors: string[]; first: boolean }[] = []
  private markedKey = ''
  private stopsKey = ''
  private publishAt = 0
  private countAt = 0
  private lastSel = ''
  private offsetFrom = 1
  private offsetTo = 0
  private midnight = 0
  private weekday = false

  async init(engine: Engine) {
    this.engine = engine
    this.object.name = 'transit'
    const tt = await loadTimetable(engine.dataUrl)
    await engine.relief // tracés et repères de stations sont posés au sol une fois pour toutes
    this.follow = new Follow(engine)
    this.follow.onStop = () => useApp.getState().setTransit({ follow: null })
    this.rgb = tt.lines.map((l) => parseInt(l.color.slice(1), 16))
    this.timetable = tt
    if (RELAIS) {
      this.reader = workerRead()
      this.live = new LiveBuses(tt, RELAIS, this.reader.read, (x, y) => engine.terrain.at(x, y) + 0.3)
      this.live.onSwitch = this.keep
    }
    this.spots = stationSpots(tt, (i) => this.way(i))
    this.lines = new Lines(tt, (i) => this.way(i), (i) => trimWay(tt, i, (k) => this.way(k), this.spots))
    this.object.add(this.lines.object, this.stops.object, this.stations.object, this.pills.object)
    tt.onload = (id) => this.loaded(id)
    this.lines.buildRail()
    this.loaded('rail')
    // Toutes les livrées dès le départ : une rame qui entre dans le champ ne doit rien compiler
    for (const k of Object.keys(CAP) as CarKind[]) {
      this.fleet(k, false)
      if (k !== 'bus' && k !== 'articFront' && k !== 'articRear') this.fleet(k, true)
    }
    engine.renderer.compile(this.object, engine.rig.camera, engine.scene)
  }

  /** Nouveau paquet d'horaire : construit les tracés de ses bus. */
  private loaded(id: string) {
    const tt = this.timetable
    if (!tt || id === 'rail') return
    this.lines.queueBus(id !== 'stm')
    this.stopsKey = ''
  }

  private way(i: number): Way {
    const w = i < GROUND ? this.ways[i] : this.live?.way(i)
    if (w) return w
    const p = this.timetable!.path(i)
    return (this.ways[i] = makeWay(p, this.engine.terrain.at, p.mode !== 'bus'))
  }

  pending() {
    return (this.timetable?.pending ?? 0) + (this.lines?.pending ?? 0)
  }

  private fleet(kind: CarKind, under: boolean): Fleet {
    const m = under ? this.ghosts : this.fleets
    let f = m.get(kind)
    if (!f) {
      m.set(kind, (f = new Fleet(kind, CAP[kind], under)))
      this.object.add(...f.meshes)
    }
    return f
  }

  /** Heure de pointe d'un jour de semaine (6 h 30 à 9 h 30, 15 h 30 à 18 h 30), quand le REM roule en rames doubles. */
  private rush(t: number) {
    if (t < this.offsetFrom || t >= this.offsetTo) {
      let day = Math.floor((t - 5 * 3_600_000) / 86_400_000)
      if (serviceOrigin(day + 1) <= t) day++
      this.midnight = this.offsetFrom = serviceOrigin(day)
      this.offsetTo = serviceOrigin(day + 1)
      this.weekday = (((day + 3) % 7) + 7) % 7 < 5
    }
    const h = (t - this.midnight) / 3_600_000
    return this.weekday && ((h > 6.5 && h < 9.5) || (h > 15.5 && h < 18.5))
  }

  /** Composition d'un véhicule de la trame. La longueur d'une rame de REM est fixée à sa première apparition. */
  private consist(fr: VehicleFrame, i: number, rush: boolean): Consist {
    const line = this.timetable!.lines[fr.line[i]]
    let peak = false
    if (line.mode === 'rem') {
      const p = this.peaks.get(fr.trip[i])
      if (p === undefined) {
        if (this.peaks.size > 4000) this.peaks.clear()
        this.peaks.set(fr.trip[i], (peak = rush))
      } else peak = p
    }
    return consistFor(line, fr.trip[i], fr.path[i], peak)
  }

  update(f: Frame) {
    const tt = this.timetable
    if (!tt) return
    const t0 = performance.now()
    const st = useApp.getState()
    const tr = st.transit
    const { engine } = f
    this.uniforms(f)
    this.lines.update(tr.modes, tr.suburbanBuses, tr.tracks, f.distance, f.dt, this.budget, this.spend)

    const { live } = this
    const sel = tripOf(st.live.selection?.id)
    const follow = tripOf(tr.follow)
    const selBus = this.slot(st.live.selection?.id)
    const followBus = this.slot(tr.follow)
    live?.update(st.clock.live, tr.modes.bus, selBus > 0 || followBus > 0)
    tt.at(f.simTime, tr.modes, tr.suburbanBuses, live ? 1 - live.mix : 1)
    const fr = (this.frame = live ? live.emit() : tt.room(0))
    for (const x of this.fleets.values()) x.begin()
    for (const x of this.ghosts.values()) x.begin()
    this.pills.n = 0
    this.seenN = 0
    const D = f.distance
    const grow = smooth(D, GROW[0], GROW[1])
    const pillBus = smooth(D, PILL.bus[0], PILL.bus[1])
    const pillRail = smooth(D, PILL.rail[0], PILL.rail[1])
    const rush = this.rush(f.simTime)
    let followed = false
    this.stats.cars = 0
    // À rebours : les bus d'abord, puis les trains, le REM et le métro par-dessus
    for (let i = fr.count - 1; i >= 0; i--) {
      const trip = fr.trip[i]
      const bus = fr.bus[i]
      const tracked = bus ? bus === followBus : trip === follow
      const chosen = tracked || (bus ? bus === selBus : trip === sel)
      const ok = this.place(fr, i, this.consist(fr, i, rush), D, grow, MODES[fr.mode[i]] === 'bus' ? pillBus : pillRail, engine, chosen)
      if (ok && tracked) {
        followed = true
        const rate = st.clock.live ? 1 : st.clock.playing ? st.clock.speed : 0
        const o = (this.seenN - 1) * SEEN
        const s = this.seen
        const dx = s[o] - s[o + 3]
        const dz = s[o + 2] - s[o + 5]
        const v = (fr.speed[i] * rate) / (Math.hypot(dx, dz) || 1)
        this.follow.update((s[o] + s[o + 3]) / 2, -(s[o + 2] + s[o + 5]) / 2, dx * v, -dz * v, f.dt)
      }
    }
    if (!followed) {
      this.follow.stop()
      // trajet terminé, ou mode masqué ; `keep` a pu le remettre sur un autre identifiant pendant cette image
      if (tr.follow !== null && this.pending() === 0 && useApp.getState().transit.follow === tr.follow) useApp.getState().setTransit({ follow: null })
    }
    const cast = D < 2600 && engine.view.shadows
    const { warm } = engine
    const before = this.casting
    this.casting = false
    let moved = false
    for (const x of this.fleets.values()) {
      x.commit(cast, warm)
      if (cast && x.n) this.casting = true
      if (x.moved) moved = true
    }
    // Horloge en pause, les ombres restent bonnes. Après le dernier véhicule, une image de plus efface la sienne.
    this.moving = this.casting ? moved || !before : before
    for (const x of this.ghosts.values()) x.commit(false, warm)
    this.pills.commit()
    this.stats.vehicles = this.seenN

    this.updateStops(f)
    this.publish(f, fr)
    this.stats.ms += (performance.now() - t0 - this.stats.ms) * 0.05
  }
  /** Rang (à partir de 1) du bus réel choisi, 0 sinon. */
  private slot(id: string | null | undefined): number {
    const b = busOf(id)
    return b === null ? 0 : (this.live?.find(b)?.slot ?? -1) + 1
  }
  /** Passage du planifié au direct, ou l'inverse : la fiche et le suivi restent sur le même bus, ou se ferment s'il n'y est pas. */
  private keep = (on: boolean) => {
    const tt = this.timetable!
    const live = this.live!
    const st = useApp.getState()
    const turn = (id: string): string | null => {
      const trip = tripOf(id)
      const b = busOf(id)
      if (on && trip !== null) {
        const l = tt.details(trip, this.engine.simTime)?.line
        if (l?.mode !== 'bus' || l.agency !== 'STM') return id
        const same = live.onTrip(trip)
        return same ? busId(same.id) : null
      }
      if (on || b === null) return id
      const run = live.find(b)?.match.run
      return run && run.trip >= 0 ? vehicleId(run.trip) : null
    }
    const { selection } = st.live
    const id = selection && turn(selection.id)
    if (selection && id !== selection.id) st.setLive({ selection: id ? { ...selection, id, note: undefined } : null })
    const follow = st.transit.follow && turn(st.transit.follow)
    if (follow !== st.transit.follow) st.setTransit({ follow })
    this.publishAt = 0
  }

  private budget = () => this.engine.takeBuildBudget()
  private spend = (ms: number) => this.engine.spendBuildBudget(ms)

  private uniforms(f: Frame) {
    const e = f.engine
    const c = f.camera
    const u = screenUniforms
    const h = e.el.clientHeight || 1
    u.uView.value.set(e.el.clientWidth || 1, h)
    u.uDpr.value = e.renderer.getPixelRatio()
    u.uK.value = h / (2 * Math.tan((c.fov * Math.PI) / 360))
    const fog = e.scene.fog as THREE.Fog | null
    if (fog) u.uFog.value.set(fog.near * 1.3, fog.far * 1.2)
    const lamps = shared.uLamps.value
    u.uCasing.value.copy(this.white).lerp(shared.uHalo.value, smooth(lamps, 0.3, 0.8))
    // Le blanc de la carrosserie suit celui des toits de la ville, un peu plus clair la nuit pour rester lisible
    const day = VALUES.jour.roof[0]
    const now = shared.uRoof.value[0]
    const k = 0.36 * lamps
    vehicleUniforms.uTint.value.setRGB((now.r / day.r) * (1 - k) + k, (now.g / day.g) * (1 - k) + k, (now.b / day.b) * (1 - k) + k)
    vehicleUniforms.uBand.value = smooth(f.distance, 700, 1600)
    vehicleUniforms.uGrow.value = 1 - 0.55 * smooth(f.distance, GROW[0], GROW[1])
    const el = c.matrixWorld.elements
    this.fwd.set(-el[8], -el[9], -el[10])
    this.cam.set(el[12], el[13], el[14])
  }

  /** Dessine un véhicule. Renvoie faux s'il est hors champ. */
  private place(fr: VehicleFrame, i: number, c: Consist, D: number, grow: number, pill: number, e: Engine, chosen: boolean): boolean {
    const way = this.way(fr.path[i])
    const mode = MODES[fr.mode[i]]
    const bus = mode === 'bus'
    const S = way.S
    const s = fr.s[i]
    // `s` est l'avant d'un véhicule de longueur nominale centré au quai : on garde le centre
    const mid = s - this.timetable!.length[mode] / 2
    const cur = this.cur.open(way, mid)
    const { cam, fwd, sphere } = this
    const cx = cur.x
    const cy = cur.y
    const cz = cur.z
    const depth = (cx - cam.x) * fwd.x + (cy - cam.y) * fwd.y + (cz - cam.z) * fwd.z
    if (!chosen) {
      sphere.center.set(cx, cy, cz)
      sphere.radius = c.length * (1 + grow) + 25
      if (depth < -sphere.radius || !e.frustum.intersectsSphere(sphere)) return false
    }
    const w = Math.max(depth, 5)
    const ppm = screenUniforms.uK.value / w
    const away = Math.min(1, D / w)
    // Apparition et disparition : au terminus (horaire) et aux limites de la carte
    let a = fr.bus[i] ? fr.fade[i] : fr.fade[i] * Math.min(1, Math.max(0, (s - S[0]) / 15), Math.max(0, (S[way.n - 1] - s) / 15))
    if (a <= 0.01 && !chosen) return false
    a = a * a * (3 - 2 * a)
    // Largeur visée à l'écran, corrigée du raccourci quand le véhicule traverse une vue inclinée
    cur.to(mid + 5)
    const tx = cur.x - cx
    const tz = cur.z - cz
    const along = (tx * fwd.x + tz * fwd.z) / (Math.sqrt(tx * tx + tz * tz) || 1)
    const flat = Math.max(0.45, Math.min(1, -fwd.y / Math.sqrt(Math.max(0.01, 1 - along * along))))
    const r = ((bus ? MIN_PX.bus : MIN_PX.rail) * grow * Math.pow(away, 0.62)) / (c.width * ppm * flat)
    const k = Math.cbrt(1 + r * r * r)
    const kl = Math.pow(k, bus ? 0.5 : 0.28)
    // Un modèle grossi s'élargit plus qu'il ne s'allonge ou ne monte : vu d'en haut, il tend vers la pastille
    const kh = Math.pow(k, bus ? 0.6 : 0.4)
    const rgb = (this.rgb[fr.line[i]] ??= parseInt(this.timetable!.lines[fr.line[i]].color.slice(1), 16))
    const half = (c.length * kl) / 2
    // Bouts du véhicule : cap de la pastille, clic, suivi
    cur.to(mid + half * 0.8)
    const ax = cur.x
    const ay = cur.y
    const az = cur.z
    cur.to(mid - half * 0.8)
    const bx = cur.x
    const by = cur.y
    const bz = cur.z
    if (this.seenN * SEEN + SEEN > this.seen.length) {
      const g = new Float32Array(this.seen.length * 2)
      g.set(this.seen)
      this.seen = g
    }
    const o = this.seenN++ * SEEN
    const V = this.seen
    V[o] = ax
    V[o + 1] = ay
    V[o + 2] = az
    V[o + 3] = bx
    V[o + 4] = by
    V[o + 5] = bz
    V[o + 6] = c.width * k
    V[o + 7] = i
    V[o + 8] = pill > 0.5 ? 0 : c.height * kh
    V[o + 9] = cur.under

    if (pill < 1) {
      const m = a * (1 - 0.6 * pill)
      const sx = k * m
      const sy = kh * m
      const sz = kl * m
      const seed = (fr.trip[i] & 1023) * 0.37
      let at = mid + half
      this.stats.cars += c.cars.length
      for (let j = 0; j < c.cars.length; j++) {
        const car = c.cars[j]
        const mc = at - (car.length * kl) / 2
        at -= car.length * kl
        const b = (car.base * kl) / 2
        cur.to(mc + b)
        const px = cur.x
        const py = cur.y
        const pz = cur.z
        const under = cur.under
        cur.to(mc - b)
        let fx = px - cur.x
        let fy = py - cur.y
        let fz = pz - cur.z
        const l = (car.back ? -1 : 1) / (Math.sqrt(fx * fx + fy * fy + fz * fz) || 1)
        fx *= l
        fy *= l
        fz *= l
        this.fleet(car.kind, under === 1).push((px + cur.x) / 2, (py + cur.y) / 2, (pz + cur.z) / 2, fx, fy, fz, sx, sy, sz, car, a, seed, rgb)
      }
    }
    if (pill > 0 && depth > 5) this.pill(bus, mid, half, D, ppm, away, a, pill, rgb, ax - bx, ay - by, az - bz, cx, cy, cz)
    if (chosen && depth > 5) {
      // Repère au-dessus du véhicule choisi : visible même derrière un immeuble
      const h = c.height * kh + 14 / ppm
      if (pill <= 0.5) {
        this.pills.push(cx, cy + h, cz, cx, cy + h, cz, 7, 1, -1)
        this.pills.push(cx, cy + h, cz, cx, cy + h, cz, 4.8, 1, rgb)
      }
    }
    return true
  }

  /** Vue lointaine : point orienté pour un bus, ruban qui suit la voie pour une rame. */
  private pill(bus: boolean, mid: number, half: number, D: number, ppm: number, away: number, a: number, pill: number, rgb: number, dx: number, dy: number, dz: number, cx: number, cy: number, cz: number) {
    const far = smooth(D, 7000, 36_000)
    const size = Math.pow(away, 0.35) * a * smooth(pill, 0, 0.7)
    const alpha = Math.min(1, pill * 2.5)
    if (bus) {
      const r = (4.1 - 1.7 * far) * size
      const h = ((3.4 * (1 - smooth(D, 7000, 14_000))) * size) / ppm / (Math.sqrt(dx * dx + dy * dy + dz * dz) || 1)
      const x = dx * h
      const y = dy * h
      const z = dz * h
      this.pills.push(cx + x, cy + y, cz + z, cx - x, cy - y, cz - z, r + 1.5 - 0.5 * far, alpha, -1)
      this.pills.push(cx + x, cy + y, cz + z, cx - x, cy - y, cz - z, r, alpha, rgb)
      return
    }
    const r = (4.7 - 1.3 * far) * size
    // Une rame garde sa vraie longueur tant qu'elle dépasse 9 px ; la capsule ajoute déjà un rayon à chaque bout
    const l = Math.max(half - r / ppm, 4.5 / ppm)
    const n = Math.max(1, Math.min(8, Math.ceil((2 * l * ppm) / 12)))
    const P = this.pts
    for (let j = 0; j <= n; j++) {
      this.cur.to(mid + l - (2 * l * j) / n)
      P[j * 3] = this.cur.x
      P[j * 3 + 1] = this.cur.y + 2
      P[j * 3 + 2] = this.cur.z
    }
    for (let j = 0; j < n; j++) this.pills.push(P[3 * j], P[3 * j + 1], P[3 * j + 2], P[3 * j + 3], P[3 * j + 4], P[3 * j + 5], r + 1.9 - 0.4 * far, alpha, -1)
    for (let j = 0; j < n; j++) this.pills.push(P[3 * j], P[3 * j + 1], P[3 * j + 2], P[3 * j + 3], P[3 * j + 4], P[3 * j + 5], r, alpha, rgb)
  }

  // ---------------------------------------------------------------- stations et arrêts

  private updateStops(f: Frame) {
    const tr = useApp.getState().transit
    const tt = this.timetable!
    const m = tr.modes
    const key = `${tr.stops}${m.metro}${m.rem}${m.train}`
    if (key !== this.markedKey) {
      this.markedKey = key
      this.setStations(tr.stops, m)
    }
    const D = f.distance
    this.stations.uniforms.uScale.value = 1 - 0.5 * smooth(D, 7000, 34_000)
    this.stations.uniforms.uInk.value.copy(shared.uLabel.value)
    this.stations.object.visible = this.stations.count > 0
    const near = 1 - smooth(D, STOPS_FAR * 0.75, STOPS_FAR)
    const show = tr.stops && m.bus && near > 0
    if (show) {
      const k = `${tt.busStops().length}${tr.suburbanBuses}`
      if (k !== this.stopsKey) {
        this.stopsKey = k
        const marks: StopMark[] = []
        for (const p of tt.busStops()) {
          if (p.id !== 'stm' && !tr.suburbanBuses) continue
          const colors = [p.id === 'stm' ? '#009EE0' : '#5B6570']
          for (let i = 0; i < p.names.length; i++) {
            const x = p.xy[2 * i] / 10
            const y = p.xy[2 * i + 1] / 10
            marks.push({ x, y: this.engine.terrain.at(x, y) + 0.6, z: -y, colors, station: false, scale: 1 })
          }
        }
        this.stops.set(marks)
      }
    }
    this.stops.uniforms.uAlpha.value = near
    this.stops.object.visible = show && this.stops.count > 0
  }

  private setStations(on: boolean, modes: Record<TransitMode, boolean>) {
    const tt = this.timetable!
    const major = (p: { modes: TransitMode[] }) => p.modes.some((m) => m !== 'train' && modes[m])
    const color = (l: number) => tt.lines[tt.lines[l].mode === 'rem' ? tt.lines.findIndex((x) => x.mode === 'rem') : l].color
    const named = new Set<number>()
    this.marks = []
    for (const p of on ? this.spots : []) {
      const lines = p.lines.filter((l) => modes[tt.lines[l].mode])
      if (!lines.length) continue
      this.marks.push({ s: tt.stations[p.station], x: p.x, y: p.y, h: this.platform(p), colors: [...new Set(lines.map(color))].slice(0, 4), first: !named.has(p.station) })
      named.add(p.station)
    }
    this.stations.set(this.marks.map((k) => ({ x: k.x, y: k.h, z: -k.y, colors: k.colors, station: true, scale: major(k.s) ? 1 : 0.86 })))
    // Un seul nom par station, même quand ses lignes ont chacune leur repère
    this.engine.get<Layer & LabelsApi>('labels')?.setPoints(
      'stations',
      this.marks.filter((k) => k.first).map((k): PointLabel => {
        const all = [...new Set(this.marks.filter((q) => q.s === k.s).flatMap((q) => q.colors))]
        return {
          id: stationId(k.s.id), x: k.x, y: k.y, z: k.h, text: k.s.name, kind: 'station',
          priority: all.length > 1 ? 100 : major(k.s) ? 60 : 30, maxDistance: all.length > 1 ? 13_000 : major(k.s) ? 9000 : 11_000, colors: k.colors,
        }
      }),
    )
  }
  /** Altitude du repère : le quai s'il est en hauteur, sinon le sol. */
  private platform(s: Spot) {
    const tt = this.timetable!
    const z = this.engine.terrain.at(s.x, s.y)
    let y = z
    let best = 45
    for (const mode of ['rem', 'train'] as const) {
      if (!s.modes.includes(mode)) continue
      for (const i of tt.tracks(mode)) {
        const w = this.way(i)
        for (let k = 0; k < w.n; k++) {
          const d = Math.hypot(w.P[3 * k] - s.x, w.P[3 * k + 1] - s.y)
          if (d < best) {
            best = d
            y = Math.max(z, w.y[k])
          }
        }
      }
    }
    return y + 1
  }

  // ---------------------------------------------------------------- clic, fiche, compteurs

  pick(p: Pick): { distance: number; selection: Selection } | null {
    const tt = this.timetable
    const fr = this.frame
    if (!tt || !fr) return null
    const v = new THREE.Vector3()
    const cam = p.camera
    const px = (x: number, y: number, z: number) => {
      v.set(x, y, z).project(cam)
      return v.z > 1 ? null : { x: (v.x * 0.5 + 0.5) * p.width, y: (0.5 - v.y * 0.5) * p.height }
    }
    const simTime = this.engine.simTime
    // Le repère d'une station est dessiné par-dessus les rames : il gagne s'il est touché en plein, sinon le véhicule passe avant
    let station: Station | null = null
    let away = 13
    for (const k of this.marks) {
      const q = px(k.x, k.h, -k.y)
      const e = q ? Math.hypot(q.x - p.x, q.y - p.y) : 99
      if (e < away) {
        away = e
        station = k.s
      }
    }
    if (station && away < 8) return { distance: 1, selection: stationInfo(tt, station, fr, simTime) }
    let best = 0
    let score = Infinity
    for (let n = 0; n < this.seenN; n++) {
      const o = n * SEEN
      const V = this.seen
      const lift = V[o + 8] / 2
      const a = px(V[o], V[o + 1] + lift, V[o + 2])
      const b = px(V[o + 3], V[o + 4] + lift, V[o + 5])
      if (!a || !b) continue
      const d = Math.hypot((V[o] + V[o + 3]) / 2 - cam.position.x, (V[o + 1] + V[o + 4]) / 2 - cam.position.y, (V[o + 2] + V[o + 5]) / 2 - cam.position.z)
      const width = !lift ? 9 : (Math.max(V[o + 6], V[o + 8]) * screenUniforms.uK.value) / d
      const dx = b.x - a.x
      const dy = b.y - a.y
      const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1)))
      const e = Math.hypot(p.x - a.x - dx * t, p.y - a.y - dy * t) - width / 2
      if (e < 6 && e < score) {
        score = e
        best = n + 1
      }
    }
    if (best) {
      const o = (best - 1) * SEEN
      const V = this.seen
      const bus = fr.bus[V[o + 7]] && this.live?.in(fr.bus[V[o + 7]] - 1)
      const info = bus ? liveInfo(tt, this.live!, bus) : vehicleInfo(tt, fr.trip[V[o + 7]], simTime)
      if (bus) this.live!.hurry()
      const d = Math.hypot((V[o] + V[o + 3]) / 2 - cam.position.x, V[o + 1] - cam.position.y, (V[o + 2] + V[o + 5]) / 2 - cam.position.z)
      // Une pastille ou un métro sont dessinés par-dessus la ville ; un modèle de surface peut être derrière un immeuble
      if (info) return { distance: !V[o + 8] || V[o + 9] ? 1 : Math.max(1, d - V[o + 8] - 4), selection: info }
    }
    return station && { distance: 1, selection: stationInfo(tt, station, fr, simTime) }
  }

  /** Fiche tenue à jour deux fois par seconde, compteurs une fois par seconde. */
  private publish(f: Frame, fr: VehicleFrame) {
    const now = performance.now()
    const tt = this.timetable!
    if (now > this.countAt) {
      this.countAt = now + 1000
      const { live } = this
      const real = live?.phase === 'direct'
      const c = tt.counts(f.simTime, !real)
      if (real) c.bus += live.count
      if (live) this.direct(live)
      const old = useApp.getState().live.counts
      if (MODES.some((m) => c[m] !== old[m])) useApp.getState().setLive({ counts: c })
    }
    if (now < this.publishAt) return
    this.publishAt = now + 500
    const sel = useApp.getState().live.selection
    if (!sel || (sel.kind !== 'vehicule' && sel.kind !== 'station')) return
    const trip = tripOf(sel.id)
    const bus = busOf(sel.id)
    let next: Selection | null
    if (bus !== null) {
      const b = this.live?.find(bus)
      next = b ? liveInfo(tt, this.live!, b) : null
    } else if (trip !== null) {
      let running = false
      for (let i = 0; i < fr.count && !running; i++) running = !fr.bus[i] && fr.trip[i] === trip
      next = running ? vehicleInfo(tt, trip, f.simTime) : null
    } else {
      const s = this.marks.find((k) => stationId(k.s.id) === sel.id)?.s
      next = s ? stationInfo(tt, s, fr, f.simTime) : null
    }
    const text = JSON.stringify(next)
    if (text === this.lastSel && sel === this.lastPublished) return
    this.lastSel = text
    this.lastPublished = next
    useApp.getState().setLive({ selection: next })
  }
  private lastPublished: Selection | null = null

  /** État du temps réel pour l'interface, seulement s'il a changé. */
  private direct(live: LiveBuses) {
    const metro = live.service?.metro ?? NONE
    const next: DirectState = { etat: live.phase, bus: live.count, recu: live.recu, simule: live.sim, metro, lignesAvis: live.service ? Object.keys(live.service.bus).length : 0 }
    const old = useApp.getState().direct
    if ((Object.keys(next) as (keyof DirectState)[]).some((k) => next[k] !== old[k])) useApp.getState().setDirect(next)
  }

  dispose() {
    this.reader?.dispose()
    this.follow?.dispose()
    this.lines?.dispose()
    this.pills.dispose()
    this.stations.dispose()
    this.stops.dispose()
    for (const x of [...this.fleets.values(), ...this.ghosts.values()]) x.dispose()
    disposeVehicleMaterials()
  }
}
