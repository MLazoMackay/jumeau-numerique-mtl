import * as THREE from 'three'
import { MOBILE, useApp, type ViewState } from '../state/store'
import { CameraRig, type CameraState } from './CameraRig'
import { AmbientOcclusion } from './lighting/AmbientOcclusion'
import { Lighting, shared } from './lighting/Lighting'
import { Sky } from './lighting/Sky'
import { Terrain } from './terrain'
import { Coupure } from './tiles/codec'
import { TileLoader } from './tiles/loader'
import type { Frame, Layer } from './types'

/** Profils de qualité. `detail` multiplie toutes les distances de niveau de détail. */
const DESKTOP = {
  elevee: { pixelRatio: 2, shadowMap: 4096, detail: 1.25 },
  moyenne: { pixelRatio: 1.25, shadowMap: 2048, detail: 0.9 },
  basse: { pixelRatio: 1, shadowMap: 1024, detail: 0.6 },
}
/** Sur téléphone, l'écran est très dense : on garde la netteté, on économise sur les ombres (4 fois moins de mémoire) et le détail au loin. */
const PHONE: typeof DESKTOP = {
  elevee: { pixelRatio: 2, shadowMap: 2048, detail: 0.9 },
  moyenne: { pixelRatio: 1.6, shadowMap: 1536, detail: 0.7 },
  basse: { pixelRatio: 1.25, shadowMap: 1024, detail: 0.5 },
}
export const QUALITY = MOBILE ? PHONE : DESKTOP

const lens = new THREE.Vector4()
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

/** Temps simulé gagné en une image de `real` ms : au plus une seconde réelle, sinon un onglet resté caché une heure avancerait la date de 12 jours à 300x. */
export const elapsed = (real: number, speed: number) => Math.min(real, 1000) * speed

export class Engine {
  readonly renderer: THREE.WebGLRenderer
  readonly scene = new THREE.Scene()
  readonly rig: CameraRig
  readonly lighting: Lighting
  private ao: AmbientOcclusion
  readonly terrain = new Terrain()
  /** tenue quand `terrain` est lisible, ou définitivement absent : à attendre avant de poser quoi que ce soit au sol */
  relief: Promise<void> = Promise.resolve()
  readonly loader = new TileLoader()
  readonly frustum = new THREE.Frustum()
  readonly layers: Layer[] = []
  readonly dataUrl = './data'
  /** multiplicateur courant de niveau de détail, lu par les couches */
  detail = 1
  /** heure simulée en ms epoch */
  simTime = Date.now()
  view: ViewState = useApp.getState().view
  private budget = 0
  private last = 0
  private publishAt = 0
  private fps = 60
  private raf = 0
  private quality: keyof typeof QUALITY = 'elevee'
  private unsub: () => void
  private ro: ResizeObserver
  private m = new THREE.Matrix4()

  constructor(readonly el: HTMLElement) {
    const canvas = document.createElement('canvas')
    canvas.tabIndex = 0
    canvas.className = 'carte'
    canvas.setAttribute('aria-label', 'Carte 3D de Montréal. Flèches pour se déplacer, plus et moins pour zoomer, Maj et flèches pour tourner.')
    el.append(canvas)
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance', stencil: false })
    this.renderer.shadowMap.enabled = true
    this.renderer.shadowMap.type = THREE.PCFShadowMap
    this.renderer.toneMapping = THREE.NoToneMapping
    this.renderer.info.autoReset = false
    this.lighting = new Lighting(this.scene, this.renderer)
    this.ao = new AmbientOcclusion(this.renderer, this.scene)
    this.rig = new CameraRig(canvas, this.terrain.at)
    this.scene.add(new Sky())
    // Redimensionner vide le canvas : on attend l'image suivante, sinon il serait affiché vide
    this.ro = new ResizeObserver(() => void (this.resized = true))
    this.ro.observe(el)
    let clock = useApp.getState().clock
    this.unsub = useApp.subscribe((s) => {
      this.view = s.view
      // Un saut dans le temps vient de l'interface : `now` change sans que le moteur l'ait publié
      if (s.clock !== clock && s.clock.now !== clock.now && s.clock.now !== this.published) this.simTime = s.clock.now
      clock = s.clock
    })
    canvas.addEventListener('pointerdown', (e) => (this.press = { x: e.clientX, y: e.clientY, t: e.timeStamp, held: Infinity }))
    canvas.addEventListener('pointerup', (e) => (this.press.held = e.timeStamp - this.press.t))
    // Choisir au `click` et non au `pointerup` : au doigt, la fiche s'ouvrirait avant le clic, qui tomberait alors sur son bouton « Suivre »
    canvas.addEventListener('click', (e) => {
      const p = this.press
      if (p.held < 350 && Math.hypot(e.clientX - p.x, e.clientY - p.y) < 5) this.pick(e.offsetX, e.offsetY)
    })
    this.resize()
  }
  /** dernier appui sur la carte ; `held` : sa durée, ms, connue une fois relâché */
  private press = { x: 0, y: 0, t: 0, held: Infinity }
  private ray = new THREE.Raycaster()
  private published = 0
  /** vrai quand toutes les couches ont lu leur manifeste */
  ready = false
  /** vrai pendant l'unique image de chauffe : les couches montrent leurs modèles vides pour compiler leurs programmes */
  warm = false
  private over = false
  /** relief ou couches dont les fichiers de démarrage manquent encore, faute de réseau */
  private cut = new Set<string>()
  /** état des dernières ombres et de la dernière occlusion calculées ; `lens` : projection, décalage dû aux panneaux compris */
  private drawn = { view: null as ViewState | null, version: 0, near: false, lens: new THREE.Vector4(), pos: new THREE.Vector3(), quat: new THREE.Quaternion(), sun: new THREE.Vector3() }

  add(layer: Layer) {
    this.layers.push(layer)
    layer.object.name ||= layer.id
    this.scene.add(layer.object)
    return layer
  }
  get<T extends Layer>(id: string) {
    return this.layers.find((l) => l.id === id) as T | undefined
  }

  async start() {
    this.relief = this.persist('Relief', () => this.terrain.load(this.dataUrl))
    let waiting = true
    const inits = Promise.all(this.layers.map((l) => this.persist(`Couche ${l.id}`, () => l.init?.(this)))).then(() => void (waiting = false))
    await this.relief // la première image attend le relief : sinon la caméra sauterait quand il arrive
    if (this.over) return
    this.rig.snapGround()
    this.last = performance.now()
    this.raf = requestAnimationFrame(this.tick)
    // Un fichier qui n'arrive toujours pas ne retient pas les autres couches : la sienne s'ajoutera plus tard. Sans aucune couche, on attend.
    do await Promise.race([inits, sleep(10_000)])
    while (waiting && !this.over && (!this.cut.size || this.cut.size === this.layers.length))
    await this.prepare()
    if (this.over) return
    this.ready = true
    useApp.getState().setLive({ ready: true })
    if (waiting) void inits.then(() => this.prepare())
  }

  /** Lit des fichiers de démarrage, autant de fois qu'il le faut si le réseau est coupé. Toute autre erreur est définitive. */
  async persist(name: string, load: () => Promise<void> | void, tries = Infinity) {
    for (let wait = 1000; !this.over; wait = Math.min(8000, wait * 2)) {
      try {
        await load()
        break
      } catch (e) {
        if (!(e instanceof Coupure) || !--tries) {
          console.error(name, e)
          break
        }
        console.warn(`${name} : nouvel essai dans ${wait / 1000} s`, e.message)
        this.cut.add(name)
        useApp.getState().setLive({ coupure: true })
      }
      await sleep(wait)
    }
    if (this.cut.delete(name)) useApp.getState().setLive({ coupure: this.cut.size > 0 })
  }

  private async prepare() {
    await this.renderer.compileAsync(this.scene, this.rig.camera)
    if (!this.over) this.warmUp()
  }

  /** Une image où tout ce qui peut apparaître est dessiné une fois, à vide : aucun programme ne se compile ensuite en plein zoom. */
  private warmUp() {
    this.warm = true
    this.drawn.view = null
    this.frame(this.last) // durée nulle : ni la caméra ni le compteur d'images ne bougent
    this.warm = false
    this.drawn.view = null // cette image avait des ombres en trop : la suivante les refait
  }

  /** Téléchargements et constructions en attente, toutes couches confondues. */
  pending() {
    return this.loader.pending + this.layers.reduce((n, l) => n + (l.pending?.() ?? 0), 0)
  }
  /** Budget de construction de tuiles : ~3 ms par image, partagé entre les couches. */
  takeBuildBudget() {
    return this.budget > 0
  }
  spendBuildBudget(ms: number) {
    this.budget -= Math.max(0.2, ms)
  }

  private resized = false
  private dpr = 0
  private resize() {
    this.resized = false
    this.dpr = devicePixelRatio
    const w = Math.max(1, this.el.clientWidth)
    const h = Math.max(1, this.el.clientHeight)
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, QUALITY[this.quality].pixelRatio))
    this.renderer.setSize(w, h, false) // styles.css donne au canvas la taille de son conteneur
    this.renderer.getDrawingBufferSize(shared.uView.value)
    this.ao.resize(w, h)
    this.drawn.view = null
    this.rig.camera.aspect = w / h
    this.rig.camera.updateProjectionMatrix()
  }

  private applyQuality() {
    const q = this.view.quality === 'auto' ? this.autoQuality : this.view.quality
    if (q !== this.quality) {
      this.quality = q
      this.lighting.sun.shadow.mapSize.setScalar(QUALITY[q].shadowMap)
      this.lighting.sun.shadow.map?.dispose()
      this.lighting.sun.shadow.map = null
      this.resize()
    }
    this.detail = this.view.detail === 'auto' ? QUALITY[q].detail : this.view.detail
  }

  private autoQuality: keyof typeof QUALITY = 'elevee'
  private slow = 0
  /** secondes au-dessus de 57 images/s avant de tenter le cran supérieur */
  private patience = 20
  private raisedAt = -Infinity
  /** Mode auto : baisse d'un cran après 2 s sous 42 images/s, remonte après 20 s au-dessus de 57, puis 40, 80... si le cran n'a pas tenu. */
  private adapt(dt: number) {
    if (this.view.quality !== 'auto' || document.hidden || this.pending() > 20) return
    this.slow = this.fps < 42 ? Math.max(0, this.slow) + dt : this.fps > 57 ? Math.min(0, this.slow) - dt : 0
    const order = ['basse', 'moyenne', 'elevee'] as const
    const i = order.indexOf(this.autoQuality)
    const next = this.slow > 2 ? i - 1 : this.slow < -this.patience ? Math.min(2, i + 1) : i
    if (next === i || next < 0) return
    this.slow = 0
    if (next > i) this.raisedAt = performance.now()
    else if (performance.now() - this.raisedAt < 30_000) this.patience *= 2
    this.autoQuality = order[next]
  }

  private tick = (now: number) => {
    this.raf = requestAnimationFrame(this.tick)
    this.frame(now)
  }

  frame(now = performance.now()) {
    const real = Math.max(0, now - this.last)
    this.last = now
    const dt = Math.min(0.1, real / 1000)
    const st = useApp.getState()
    if (st.clock.live) this.simTime = Date.now()
    else if (st.clock.playing) this.simTime += elapsed(real, st.clock.speed)
    this.budget = this.pending() > 60 ? 6 : 3
    this.adapt(dt)
    this.applyQuality()
    // La densité change sans que la taille bouge quand la fenêtre passe sur un autre écran
    if (this.resized || devicePixelRatio !== this.dpr) this.resize()
    const cam = this.rig.camera
    if (cam.fov !== this.view.fov) cam.fov = this.view.fov
    this.rig.update(dt)
    this.frustum.setFromProjectionMatrix(this.m.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse))
    this.lighting.update(this.view, this.simTime, dt, this.rig.now.distance, this.view.shadows ? 1 : 0)
    shared.uTime.value = now / 1000
    const f: Frame = { dt, simTime: this.simTime, camera: cam, distance: this.rig.now.distance, engine: this }
    for (const l of this.layers) l.update?.(f)
    this.loader.pump()
    this.renderer.info.reset()
    // Au-delà de 9 km, ombres et occlusion ne se voient plus. En deçà, elles ne sont refaites que si quelque chose a bougé.
    const near = this.warm || this.rig.now.distance < 9000
    const stale = this.stale(near)
    const { shadow } = this.lighting.sun
    shadow.autoUpdate = false
    shadow.needsUpdate = !shadow.map || (near && (stale || this.layers.some((l) => l.moving)))
    this.ao.render(cam, this.view.ao && this.quality !== 'basse' && near, stale)
    this.renderer.render(this.scene, cam)
    if (real > 0) this.fps += (1000 / real - this.fps) * 0.05
    if (now > this.publishAt) {
      this.publishAt = now + 250
      const { heading, pitch, distance } = this.rig.now
      this.published = this.simTime
      useApp.setState((s) => ({
        clock: { ...s.clock, now: this.simTime },
        live: { ...s.live, heading: ((heading % 360) + 360) % 360, pitch, distance, fps: Math.round(this.fps), loading: this.pending(), dark: this.lighting.dark },
      }))
    }
  }

  /** Vrai si les ombres et l'occlusion de l'image précédente ne sont plus valables (écart de plus d'un vingtième de pixel). */
  private stale(near: boolean) {
    const d = this.drawn
    const c = this.rig.camera
    const sun = shared.uSunDir.value
    const p = c.projectionMatrix.elements
    lens.set(p[0], p[5], p[8], p[9])
    let version = 0
    for (const l of this.layers) version += l.version ?? 0
    if (d.view === this.view && d.version === version && d.near === near && d.lens.equals(lens) && d.pos.distanceTo(c.position) < this.rig.now.distance * 1e-5 && Math.abs(d.quat.dot(c.quaternion)) > 1 - 1e-11 && d.sun.distanceToSquared(sun) < 1e-7) return false
    d.view = this.view
    d.version = version
    d.near = near
    d.lens.copy(lens)
    d.pos.copy(c.position)
    d.quat.copy(c.quaternion)
    d.sun.copy(sun)
    return true
  }

  /** Sélectionne ce qui se trouve sous le pixel (x, y) du canvas : le plus proche, toutes couches confondues. */
  pick(x: number, y: number) {
    const width = this.el.clientWidth
    const height = this.el.clientHeight
    this.ray.setFromCamera(new THREE.Vector2((x / width) * 2 - 1, 1 - (y / height) * 2), this.rig.camera)
    let best: ReturnType<NonNullable<Layer['pick']>> = null
    for (const l of this.layers) {
      const h = l.object.visible ? l.pick?.({ ray: this.ray.ray, x, y, width, height, camera: this.rig.camera }) : null
      if (h && (!best || h.distance < best.distance)) best = h
    }
    // Aucune couche ne teste le sol : un relief qui coupe le rayon cache ce qui est derrière
    const v = new THREE.Vector3()
    for (let d = 20; best && d < best.distance - 30; d += 20) {
      this.ray.ray.at(d, v)
      if (this.terrain.at(v.x, -v.z) > v.y + 4) best = null
    }
    useApp.getState().setLive({ selection: best?.selection ?? null })
  }

  flyTo(s: Partial<CameraState>, seconds?: number) {
    this.rig.flyTo(s, seconds)
  }

  dispose() {
    this.over = true
    cancelAnimationFrame(this.raf)
    this.unsub()
    this.ro.disconnect()
    this.rig.dispose()
    this.loader.dispose()
    this.layers.forEach((l) => l.dispose?.())
    this.ao.dispose()
    this.renderer.dispose()
    this.renderer.domElement.remove()
  }
}
