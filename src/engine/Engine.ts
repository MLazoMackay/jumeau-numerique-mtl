import * as THREE from 'three'
import { useApp, type ViewState } from '../state/store'
import { CameraRig, type CameraState } from './CameraRig'
import { AmbientOcclusion } from './lighting/AmbientOcclusion'
import { Lighting, shared } from './lighting/Lighting'
import { Sky } from './lighting/Sky'
import { Terrain } from './terrain'
import { TileLoader } from './tiles/loader'
import type { Frame, Layer } from './types'

/** Profils de qualité. `detail` multiplie toutes les distances de niveau de détail. */
export const QUALITY = {
  elevee: { pixelRatio: 2, shadowMap: 4096, detail: 1.25 },
  moyenne: { pixelRatio: 1.25, shadowMap: 2048, detail: 0.9 },
  basse: { pixelRatio: 1, shadowMap: 1024, detail: 0.6 },
} as const

export class Engine {
  readonly renderer: THREE.WebGLRenderer
  readonly scene = new THREE.Scene()
  readonly rig: CameraRig
  readonly lighting: Lighting
  private ao: AmbientOcclusion
  readonly terrain = new Terrain()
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
    this.ro = new ResizeObserver(() => this.resize())
    this.ro.observe(el)
    let clock = useApp.getState().clock
    this.unsub = useApp.subscribe((s) => {
      this.view = s.view
      // Un saut dans le temps vient de l'interface : `now` change sans que le moteur l'ait publié
      if (s.clock !== clock && s.clock.now !== clock.now && s.clock.now !== this.published) this.simTime = s.clock.now
      clock = s.clock
    })
    canvas.addEventListener('pointerdown', (e) => (this.press = { x: e.clientX, y: e.clientY, t: e.timeStamp }))
    canvas.addEventListener('pointerup', (e) => {
      const p = this.press
      if (e.button === 0 && e.timeStamp - p.t < 350 && Math.hypot(e.clientX - p.x, e.clientY - p.y) < 5) this.pick(e.offsetX, e.offsetY)
    })
    this.resize()
  }
  private press = { x: 0, y: 0, t: 0 }
  private ray = new THREE.Raycaster()
  private published = 0
  /** vrai quand toutes les couches ont lu leur manifeste */
  ready = false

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
    await this.terrain.load(this.dataUrl).catch((e) => console.warn('Relief indisponible', e))
    this.rig.snapGround()
    this.last = performance.now()
    this.raf = requestAnimationFrame(this.tick)
    await Promise.all(this.layers.map(async (l) => l.init?.(this)).map((p, i) => p.catch((e) => console.error(`Couche ${this.layers[i].id}`, e))))
    this.ready = true
    useApp.getState().setLive({ ready: true })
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

  private resize() {
    const w = Math.max(1, this.el.clientWidth)
    const h = Math.max(1, this.el.clientHeight)
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, QUALITY[this.quality].pixelRatio))
    this.renderer.setSize(w, h)
    this.renderer.getDrawingBufferSize(shared.uView.value)
    this.ao.resize(w, h)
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
  /** Mode auto : baisse d'un cran après 2 s sous 42 images/s, remonte après 20 s au-dessus de 57. */
  private adapt(dt: number) {
    if (this.view.quality !== 'auto' || document.hidden || this.pending() > 20) return
    this.slow = this.fps < 42 ? Math.max(0, this.slow) + dt : this.fps > 57 ? Math.min(0, this.slow) - dt : 0
    const order = ['basse', 'moyenne', 'elevee'] as const
    const i = order.indexOf(this.autoQuality)
    const next = this.slow > 2 ? i - 1 : this.slow < -20 ? i + 1 : i
    if (next === i) return
    this.slow = 0
    this.autoQuality = order[Math.min(2, Math.max(0, next))]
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
    else if (st.clock.playing) this.simTime += real * st.clock.speed
    this.budget = this.pending() > 60 ? 6 : 3
    this.adapt(dt)
    this.applyQuality()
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
    this.ao.render(cam, this.view.ao && this.quality !== 'basse' && this.rig.now.distance < 9000)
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
    useApp.getState().setLive({ selection: best?.selection ?? null })
  }

  flyTo(s: Partial<CameraState>, seconds?: number) {
    this.rig.flyTo(s, seconds)
  }

  dispose() {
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
