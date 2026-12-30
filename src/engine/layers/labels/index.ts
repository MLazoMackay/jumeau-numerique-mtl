import * as THREE from 'three'
import { useApp } from '../../../state/store'
import type { Engine } from '../../Engine'
import { shared } from '../../lighting/Lighting'
import { fetchData, type TileData } from '../../tiles/codec'
import { ANNULE } from '../../tiles/loader'
import type { Manifest } from '../../tiles/TileLayer'
import type { Frame, Layer } from '../../types'
import { type Batch, type Lieu, lieuxBatch, pointBatch, shieldGlyph, STYLE, STYLES, tileBatches } from './data'
import { G_DOT, G_ECU_A_TOP, GlyphAtlas, type Shaped } from './font'
import { Limites, type LimitesFile } from './limites'
import { flipped, ScreenGrid, unsquash, Walker } from './place'
import { LABEL_FRAG, LABEL_VERT } from './shader'
import type { LabelsApi, PointLabel } from './types'

const MAX_GLYPHS = 8192
const MAX_LABELS = 250
/** quelques emplacements de plus que d'étiquettes, pour celles qui s'effacent */
const SLOTS = 384
const MAX_CAND = 8192
/** période minimale entre deux passes de placement, ms */
const PASS_MS = 170
const FADE_IN = 1 / 0.24
const FADE_OUT = 1 / 0.17
/** rayon de chargement par niveau de tuile, m (voir LEVEL_MIN dans pipeline/labels.py) */
const REACH = [0, 1750, 5100, 70_000]
const SIZES = [500, 1000, 2000, 4000]
/** distance minimale entre deux étiquettes identiques, px */
const TWIN_LINE = 230
const TWIN_POINT = 300
/** sinus de l'angle rasant sous lequel un texte couché devient illisible */
const GRAZING = 0.17
const DOT = 11
const TAN16 = Math.tan((16 * Math.PI) / 180)

interface Tile {
  lod: number
  cx: number
  cy: number
  url: string
  box: THREE.Box3
  state: 0 | 1 | 2 | 3 // vide, attente, prête, erreur
  job: number
  batches: Batch[]
  used: number
}

/**
 * Noms de rues couchés sur la chaussée et noms de lieux face à l'écran. Tout tient dans un seul tampon de glyphes.
 *   - à ~6 Hz quand la caméra bouge : choix des étiquettes par priorité dans une grille d'occupation (pass) ;
 *   - à chaque image où quelque chose change : mise en place des glyphes et fondus (write) ;
 *   - caméra immobile : aucun travail.
 */
export default class LabelsLayer implements Layer, LabelsApi {
  readonly id = 'labels'
  readonly object = new THREE.Group()
  private engine!: Engine
  private atlas = new GlyphAtlas()
  private ready = false
  private tiles: Tile[] = []
  private loaded = 0
  private loading = 0
  private queue: { tile: Tile; data: TileData }[] = []
  private lieux?: Batch
  private limites?: Limites
  private sources = new Map<string, Batch>()
  private waiting = new Map<string, PointLabel[]>()

  // Emplacements actifs
  private sBatch: (Batch | null)[] = new Array<Batch | null>(SLOTS).fill(null)
  private sIdx = new Int32Array(SLOTS)
  private sAlpha = new Float32Array(SLOTS)
  private sTarget = new Uint8Array(SLOTS)
  private sFlip = new Int8Array(SLOTS)
  private sPass = new Int32Array(SLOTS)
  private free = Int16Array.from({ length: SLOTS }, (_, i) => SLOTS - 1 - i)
  private freeN = SLOTS

  // Candidates de la passe en cours
  private cBatch: (Batch | null)[] = new Array<Batch | null>(MAX_CAND).fill(null)
  private cIdx = new Int32Array(MAX_CAND)
  private cKey = new Float64Array(MAX_CAND)
  private cn = 0
  private grid = new ScreenGrid()
  private w0 = new Walker()
  private w1 = new Walker()
  private box = new Float32Array(64 * 2)
  private aShape: (Shaped | null)[] = new Array<Shaped | null>(MAX_LABELS).fill(null)
  private aXY = new Float32Array(MAX_LABELS * 2)
  private an = 0

  // Caméra de l'image courante
  private vp = new THREE.Matrix4()
  private last = new Float64Array(16)
  private width = 1
  private height = 1
  private K = 0.0005
  private fwd = new THREE.Vector3()
  private right = new THREE.Vector3()
  private up = new THREE.Vector3()
  private cam = new THREE.Vector3()

  private passId = 0
  private passAt = 0
  private stale = true
  private animating = false
  private placeAt = 0
  private toggles = ''
  private frame = 0
  /** diagnostic : durées lissées en ms et étiquettes affichées */
  readonly stats = { pass: 0, write: 0, labels: 0, glyphs: 0, candidates: 0 }

  private geo = new THREE.InstancedBufferGeometry()
  private aP = new THREE.InstancedBufferAttribute(new Float32Array(MAX_GLYPHS * 4), 4)
  private aQ = new THREE.InstancedBufferAttribute(new Float32Array(MAX_GLYPHS * 4), 4)
  private aG = new THREE.InstancedBufferAttribute(new Uint8Array(MAX_GLYPHS * 4), 4)
  private aC = new THREE.InstancedBufferAttribute(new Uint8Array(MAX_GLYPHS * 4), 4, true)
  private attrs = [this.aP, this.aQ, this.aG, this.aC]
  private ranges = this.attrs.map(() => ({ start: 0, count: 0 }))
  private uniforms = {
    uAtlas: { value: this.atlas.texture },
    uView: { value: new THREE.Vector2(1, 1) },
    uSnap: { value: 1 },
    uFog: { value: new THREE.Vector2(1e5, 2e5) },
    uDpr: { value: 1 },
    uFill: { value: Array.from({ length: 16 }, () => new THREE.Color(1, 1, 1)) },
    uHaloW: { value: STYLES.map((_, i) => (i <= STYLE.sentier ? 1.6 : i === STYLE.ecuA || i === STYLE.ecuR ? 1.6 : i === STYLE.brut ? 1.8 : 2.2)) },
    uHalo: shared.uHalo,
    /** clarté reçue par le sol : le halo reste aussi clair que ce qui l'entoure, pas plus */
    uHaloK: { value: 1 },
  }
  private meshes: THREE.Mesh[] = []

  async init(engine: Engine) {
    this.engine = engine
    this.object.name = 'labels'
    const q = new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]), 3)
    this.geo.setAttribute('position', q)
    this.geo.setIndex([0, 1, 2, 0, 2, 3])
    ;(['aP', 'aQ', 'aG', 'aC'] as const).forEach((n) => {
      this[n].setUsage(THREE.DynamicDrawUsage)
      this.geo.setAttribute(n, this[n])
    })
    this.geo.instanceCount = 0
    // 2 = fantôme (derrière les bâtiments), 0 = halo, 1 = texte
    ;[2, 0, 1].forEach((pass, i) => {
      const m = new THREE.ShaderMaterial({
        vertexShader: LABEL_VERT, fragmentShader: LABEL_FRAG, uniforms: { ...this.uniforms, uPass: { value: pass } },
        transparent: true, depthWrite: false, depthFunc: pass === 2 ? THREE.GreaterDepth : THREE.LessEqualDepth, side: THREE.DoubleSide,
      })
      const mesh = new THREE.Mesh(this.geo, m)
      mesh.frustumCulled = false
      mesh.renderOrder = 900 + i
      mesh.matrixAutoUpdate = false
      this.meshes.push(mesh)
      this.object.add(mesh)
    })
    const json = <T>(f: string) => fetchData(`${engine.dataUrl}/labels/${f}`).then((r) => (r.ok ? (r.json() as Promise<T>) : Promise.reject(new Error(`${f} : ${r.status}`))))
    const [m, lieux, lim] = await Promise.all([json<Manifest>('manifest.json'), json<Lieu[]>('lieux.json'), json<LimitesFile>('limites.json'), this.atlas.load()])
    this.limites = new Limites(lim)
    this.lieux = lieuxBatch(lieux, this.atlas)
    for (const l of m.levels) {
      const s = SIZES[l.lod]
      for (const [k, [, y0, y1]] of Object.entries(l.tiles)) {
        const [tx, ty] = k.split('_').map(Number)
        this.tiles.push({
          lod: l.lod, cx: (tx + 0.5) * s, cy: (ty + 0.5) * s, url: `${engine.dataUrl}/labels/${l.lod}/${k}.bin`, state: 0, job: 0, batches: [], used: 0,
          box: new THREE.Box3(new THREE.Vector3(tx * s, y0, -(ty + 1) * s), new THREE.Vector3((tx + 1) * s, y1, -ty * s)),
        })
      }
    }
    this.ready = true
    for (const [k, v] of this.waiting) this.setPoints(k, v)
    this.waiting.clear()
  }

  /** Remplace les points d'une source. Les étiquettes de même `id` et de même texte restent affichées sans fondu. */
  setPoints(source: string, labels: PointLabel[]) {
    if (!this.ready) {
      this.waiting.set(source, labels)
      return
    }
    const old = this.sources.get(source)
    const b = pointBatch(labels, this.atlas)
    this.sources.set(source, b)
    this.stale = true
    if (!old) return
    const at = new Map(b.id!.map((id, i) => [id, i]))
    for (let s = 0; s < SLOTS; s++) {
      if (this.sBatch[s] !== old) continue
      const i = at.get(old.id![this.sIdx[s]])
      if (i !== undefined && b.shape[i] === old.shape[this.sIdx[s]]) {
        this.sBatch[s] = b
        this.sIdx[s] = i
        b.slot[i] = s
      } else this.sTarget[s] = 0
    }
    this.animating = true
  }

  pending() {
    return this.loading + this.queue.length
  }

  update(f: Frame) {
    if (!this.ready) return
    this.frame++
    this.build()
    this.readCamera(f)
    const now = performance.now()
    const v = f.engine.view.labels
    const toggles = `${v.rues ? 1 : 0}${v.lieux ? 1 : 0}${v.stations ? 1 : 0}`
    if (toggles !== this.toggles) {
      this.toggles = toggles
      this.stale = true
    }
    const moved = this.moved()
    if (moved) this.stale = true
    if (this.stale && now - this.passAt > PASS_MS) {
      this.passAt = now
      this.stale = false
      this.stream(f)
      this.pass(f)
      this.stats.pass += (performance.now() - now - this.stats.pass) * 0.2
    }
    this.colors(f)
    if (moved || this.animating) {
      const t = performance.now()
      this.write(f.dt)
      this.stats.write += (performance.now() - t - this.stats.write) * 0.1
    }
    if (now > this.placeAt) {
      this.placeAt = now + 500
      const n = f.engine.rig.now
      const place = this.limites!.at(n.x, n.y)
      if (place !== useApp.getState().live.place) useApp.getState().setLive({ place })
    }
  }

  private readCamera(f: Frame) {
    const c = f.camera
    this.width = f.engine.el.clientWidth || 1
    this.height = f.engine.el.clientHeight || 1
    this.K = (2 * Math.tan((c.fov * Math.PI) / 360)) / this.height
    this.vp.multiplyMatrices(c.projectionMatrix, c.matrixWorldInverse)
    const e = c.matrixWorld.elements
    this.right.set(e[0], e[1], e[2])
    this.up.set(e[4], e[5], e[6])
    this.fwd.set(-e[8], -e[9], -e[10])
    this.cam.set(e[12], e[13], e[14])
    const u = this.uniforms
    u.uView.value.set(this.width, this.height)
    u.uDpr.value = f.engine.renderer.getPixelRatio()
    u.uSnap.value = f.engine.rig.moving ? 0 : 1
    const fog = f.engine.scene.fog as THREE.Fog | null
    if (fog) u.uFog.value.set(fog.near * 1.15, fog.far)
  }

  private moved() {
    const e = this.vp.elements
    let d = false
    for (let i = 0; i < 16; i++) {
      if (Math.abs(e[i] - this.last[i]) > 1e-6 * (1 + Math.abs(e[i]))) d = true
      this.last[i] = e[i]
    }
    return d
  }

  // ---------------------------------------------------------------- tuiles

  private stream(f: Frame) {
    const s = this.scale(f)
    const p = this.cam
    for (const t of this.tiles) {
      if (t.state === 3) continue
      const dx = Math.max(t.box.min.x - p.x, 0, p.x - t.box.max.x)
      const dz = Math.max(t.box.min.z - p.z, 0, p.z - t.box.max.z)
      const dy = Math.max(p.y - t.box.max.y, 0)
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz)
      if (d > REACH[t.lod] * s || (d > 300 && !f.engine.frustum.intersectsBox(t.box))) {
        if (t.state === 1) f.engine.loader.cancel(t.job)
        continue
      }
      t.used = this.frame
      if (t.state === 2) continue
      if (t.state === 1) {
        f.engine.loader.reprioritize(t.job, d * 0.8 + 200)
        continue
      }
      t.state = 1
      this.loading++
      const { id, promise } = f.engine.loader.request(t.url, d * 0.8 + 200)
      t.job = id
      promise.then(
        (data) => {
          this.loading--
          this.queue.push({ tile: t, data })
        },
        (e: Error) => {
          this.loading--
          t.state = e.message === ANNULE ? 0 : 3
          if (t.state === 3) setTimeout(() => {
            t.state = 0
            this.stale = true // sans cela, rien ne serait redemandé avant le prochain mouvement de caméra
          }, 8000)
        },
      )
    }
    if (this.loaded > 900) this.evict()
  }

  private build() {
    while (this.queue.length && this.engine.takeBuildBudget()) {
      const t0 = performance.now()
      const { tile, data } = this.queue.shift()!
      tile.batches = tileBatches(data, tile.cx, tile.cy, this.atlas)
      tile.state = 2
      this.loaded++
      this.stale = true
      this.engine.spendBuildBudget(performance.now() - t0)
    }
  }

  private evict() {
    const old = this.tiles.filter((t) => t.state === 2 && t.used < this.frame - 600 && t.batches.every((b) => b.slot.every((s) => s < 0))).sort((a, b) => a.used - b.used)
    for (const t of old.slice(0, 300)) {
      t.batches = []
      t.state = 0
      this.loaded--
    }
  }

  // ---------------------------------------------------------------- placement

  /** Les distances du pipeline valent pour un champ de 32 degrés et 1080 px de haut. */
  private scale(f: Frame) {
    const s = (TAN16 / Math.tan((f.camera.fov * Math.PI) / 360)) * Math.sqrt(this.height / 1080)
    return Math.max(0.6, Math.min(1.7, s)) * (0.85 + 0.15 * Math.min(1.3, f.engine.detail))
  }

  private pass(f: Frame) {
    this.passId++
    this.cn = 0
    const v = f.engine.view.labels
    const scale = this.scale(f)
    const D = f.distance
    for (const t of this.tiles) if (t.state === 2 && t.used === this.frame) for (const b of t.batches) this.gather(b, scale, D, v)
    if (this.lieux) this.gather(this.lieux, scale, D, v)
    for (const b of this.sources.values()) this.gather(b, scale, D, v)

    this.grid.reset(this.width, this.height)
    const keys = this.cKey.subarray(0, this.cn).sort()
    let shown = 0
    this.an = 0
    for (let k = 0; k < keys.length && shown < MAX_LABELS; k++) {
      const c = keys[k] % MAX_CAND
      const b = this.cBatch[c]!
      const i = this.cIdx[c]
      const s = b.slot[i]
      if (b.line) {
        const flip = this.tryLine(b, i, s)
        if (flip < 0) continue
        shown++
        if (s >= 0 && this.sFlip[s] !== flip) continue // s'efface puis revient dans l'autre sens
        this.show(b, i, s, flip)
      } else if (this.tryPoint(b, i)) {
        shown++
        this.show(b, i, s, 0)
      }
    }
    for (let s = 0; s < SLOTS; s++) if (this.sBatch[s] && this.sPass[s] !== this.passId) this.sTarget[s] = 0
    this.cBatch.fill(null, 0, this.cn)
    this.aShape.fill(null, 0, this.an)
    this.stats.candidates = this.cn
    this.animating = true
  }

  private show(b: Batch, i: number, s: number, flip: number) {
    if (s < 0) {
      if (!this.freeN) return
      s = this.free[--this.freeN]
      this.sBatch[s] = b
      this.sIdx[s] = i
      this.sAlpha[s] = 0
      b.slot[i] = s
      this.sFlip[s] = flip
    }
    this.sTarget[s] = 1
    this.sPass[s] = this.passId
  }

  /** Retient les étiquettes du lot dans le champ et à la bonne distance, avec leur score. */
  private gather(b: Batch, scale: number, D: number, v: { rues: boolean; lieux: boolean; stations: boolean }) {
    const e = this.vp.elements
    const { cam, fwd } = this
    for (let i = 0; i < b.n; i++) {
      if (this.cn >= MAX_CAND) return
      const st = b.style[i]
      if (!v[STYLES[st].toggle]) continue
      const x = b.x[i]
      const y = b.y[i]
      const z = b.z[i]
      const w = (x - cam.x) * fwd.x + (y - cam.y) * fwd.y + (z - cam.z) * fwd.z
      if (w < 1) continue
      const on = b.slot[i] >= 0
      const h = on ? 1.1 : 1
      let lim: number
      if (b.byDepth) {
        lim = b.far[i] * scale * h
        // Vue rasante : rien au-delà de l'horizon utile
        if (w > lim || w > (D * 7 + 1500) * h) continue
      } else {
        if (D > b.far[i] * h || D * h < b.near[i]) continue
        lim = Math.min(b.far[i] * 1.6, D * 5 + 1500) * h
        if (w > lim) continue
      }
      const X = (e[0] * x + e[4] * y + e[8] * z + e[12]) / w
      const Y = (e[1] * x + e[5] * y + e[9] * z + e[13]) / w
      if (X < -1.02 || X > 1.02 || Y < -1.02 || Y > 1.02) continue
      const score = b.prio[i] + (on ? 45 : 0) - (60 * w) / lim
      this.cBatch[this.cn] = b
      this.cIdx[this.cn] = i
      this.cKey[this.cn] = Math.round((4000 - score) * 256) * MAX_CAND + this.cn
      this.cn++
    }
  }

  /** Essaie de coucher un nom sur son tracé. Renvoie 0 ou 1 (sens de lecture) s'il tient, -1 sinon. */
  private tryLine(b: Batch, i: number, s: number) {
    const a = b.start[i]
    const z = b.start[i + 1]
    const total = b.arc[z - 1]
    const { cam, fwd, right, up, w0, w1, box } = this
    const e = this.vp.elements
    const px = b.px[i]
    const dx = b.x[i] - cam.x
    const dy = b.y[i] - cam.y
    const dz = b.z[i] - cam.z
    const w = dx * fwd.x + dy * fwd.y + dz * fwd.z
    const len = Math.hypot(dx, dy, dz)
    const size = px * w * this.K
    const mid = total / 2
    // direction moyenne sous le texte
    const h = Math.min(mid, b.shape[i].w * size * 0.4)
    w0.open(b.pts, b.arc, a, z)
    w0.to(mid - h)
    w1.open(b.pts, b.arc, a, z)
    w1.to(mid + h)
    let tx = w1.x - w0.x
    let tz = w1.z - w0.z
    const n = Math.hypot(tx, tz) || 1
    tx /= n
    tz /= n
    const ct = (tx * dx + tz * dz) / len
    const cn = (tz * dx - tx * dz) / len
    const g = 1 - (s >= 0 ? GRAZING * 0.8 : GRAZING) ** 2
    if (ct * ct > g || cn * cn > g) return -1
    const L = b.shape[i].w * size * unsquash(ct)
    if (L > total * (s >= 0 ? 1.08 : 1)) return -1
    const m = Math.min(60, Math.max(3, Math.ceil(L / (size * 1.3)) + 1))
    const r = px * 0.62 + STYLES[b.style[i]].pad
    let on = 0
    let x0 = 0
    let y0 = 0
    for (let k = 0; k < m; k++) {
      w0.to(mid - L / 2 + (L * k) / (m - 1))
      const W = e[3] * w0.x + e[7] * w0.y + e[11] * w0.z + e[15]
      if (W < 1) return -1
      const X = ((e[0] * w0.x + e[4] * w0.y + e[8] * w0.z + e[12]) / W * 0.5 + 0.5) * this.width
      const Y = (0.5 - (e[1] * w0.x + e[5] * w0.y + e[9] * w0.z + e[13]) / W * 0.5) * this.height
      box[k * 2] = X
      box[k * 2 + 1] = Y
      if (X > 0 && X < this.width && Y > 0 && Y < this.height) on++
      if (!k) {
        x0 = X
        y0 = Y
      }
      if (!this.grid.free(X - r, Y - r, X + r, Y + r)) return -1
    }
    // Trop fuyant ou trop hors cadre pour être lu
    if (on < m * 0.7 || Math.hypot(box[m * 2 - 2] - x0, box[m * 2 - 1] - y0) < b.shape[i].w * px * 0.42) return -1
    const c = (m >> 1) * 2
    if (this.twin(b.shape[i], box[c], box[c + 1], TWIN_LINE)) return -1
    for (let k = 0; k < m; k++) this.grid.fill(box[k * 2] - r, box[k * 2 + 1] - r, box[k * 2] + r, box[k * 2 + 1] + r)
    return flipped(tx * right.x + tz * right.z, tx * up.x + tz * up.z, s >= 0 ? this.sFlip[s] : -1) ? 1 : 0
  }

  private tryPoint(b: Batch, i: number) {
    const e = this.vp.elements
    const x = b.x[i]
    const y = b.y[i]
    const z = b.z[i]
    const W = e[3] * x + e[7] * y + e[11] * z + e[15]
    const X = ((e[0] * x + e[4] * y + e[8] * z + e[12]) / W * 0.5 + 0.5) * this.width
    const Y = (0.5 - (e[1] * x + e[5] * y + e[9] * z + e[13]) / W * 0.5) * this.height
    const st = b.style[i]
    const p = STYLES[st].pad
    const px = b.px[i]
    const sh = b.shape[i]
    let hw = sh.w * px * 0.5
    let y0 = Y - sh.lines * px * 0.57
    let y1 = Y + sh.lines * px * 0.57
    if (st === STYLE.ecuA || st === STYLE.ecuR) {
      hw = px * 0.62
      y0 = Y - px * 0.62
      y1 = Y + px * 0.62
    } else if (b.colors?.[i]) {
      hw = Math.max(hw, (b.colors[i]!.length / 3) * DOT * 0.55)
      y0 = Y - DOT / 2
      y1 = Y + DOT / 2 + 3 + sh.lines * px * 1.14
    }
    // Un nom coupé par le bord de l'écran n'est pas utile
    if (X - hw < -hw * 0.5 || X + hw > this.width + hw * 0.5) return false
    if (!this.grid.free(X - hw - p, y0 - p, X + hw + p, y1 + p)) return false
    if (this.twin(sh, X, Y, TWIN_POINT)) return false
    this.grid.fill(X - hw - p, y0 - p, X + hw + p, y1 + p)
    return true
  }

  /** Vrai si le même texte est déjà placé tout près ; sinon le note. Un texte mis en page est unique en mémoire. */
  private twin(sh: Shaped, x: number, y: number, min: number) {
    for (let k = 0; k < this.an; k++) if (this.aShape[k] === sh && Math.hypot(this.aXY[k * 2] - x, this.aXY[k * 2 + 1] - y) < min) return true
    if (this.an < MAX_LABELS) {
      this.aShape[this.an] = sh
      this.aXY[this.an * 2] = x
      this.aXY[this.an++ * 2 + 1] = y
    }
    return false
  }

  // ---------------------------------------------------------------- dessin

  private n = 0
  private glyph(px: number, py: number, pz: number, r: number, qx: number, qy: number, qz: number, qw: number, code: number, style: number, alpha: number, flags = 0) {
    if (this.n >= MAX_GLYPHS) return
    const o = this.n++ * 4
    const P = this.aP.array
    const Q = this.aQ.array
    const G = this.aG.array
    P[o] = px
    P[o + 1] = py
    P[o + 2] = pz
    P[o + 3] = r
    Q[o] = qx
    Q[o + 1] = qy
    Q[o + 2] = qz
    Q[o + 3] = qw
    G[o] = code
    G[o + 1] = style
    G[o + 2] = alpha
    G[o + 3] = flags
  }
  private tint(r: number, g: number, b: number) {
    const o = (this.n - 1) * 4
    const C = this.aC.array
    C[o] = r
    C[o + 1] = g
    C[o + 2] = b
    C[o + 3] = 255
  }

  private write(dt: number) {
    this.n = 0
    let busy = false
    let labels = 0
    for (let s = 0; s < SLOTS; s++) {
      const b = this.sBatch[s]
      if (!b) continue
      const i = this.sIdx[s]
      const goal = this.sTarget[s]
      let a = this.sAlpha[s]
      if (a !== goal) {
        a = goal ? Math.min(1, a + dt * FADE_IN) : Math.max(0, a - dt * FADE_OUT)
        this.sAlpha[s] = a
        if (a !== goal) busy = true
      }
      if (a <= 0 && !goal) {
        if (b.slot[i] === s) b.slot[i] = -1
        this.sBatch[s] = null
        this.free[this.freeN++] = s
        this.stale ||= this.sFlip[s] >= 0 && b.line // peut revenir dans l'autre sens
        continue
      }
      labels++
      const alpha = Math.round(a * a * (3 - 2 * a) * 255)
      if (b.line) this.writeLine(b, i, this.sFlip[s] === 1, alpha)
      else this.writePoint(b, i, alpha)
    }
    this.animating = busy
    this.geo.instanceCount = this.n
    for (let k = 0; k < 4; k++) {
      const at = this.attrs[k]
      this.ranges[k].count = this.n * 4
      at.updateRanges.length = 0
      at.updateRanges.push(this.ranges[k])
      at.needsUpdate = true
    }
    this.stats.labels = labels
    this.stats.glyphs = this.n
  }

  private writeLine(b: Batch, i: number, flip: boolean, alpha: number) {
    const a = b.start[i]
    const z = b.start[i + 1]
    const { cam, fwd, w0, w1 } = this
    const dx = b.x[i] - cam.x
    const dy = b.y[i] - cam.y
    const dz = b.z[i] - cam.z
    const w = dx * fwd.x + dy * fwd.y + dz * fwd.z
    if (w < 1) return
    const len = Math.hypot(dx, dy, dz)
    const sh = b.shape[i]
    const size = b.px[i] * w * this.K
    const mid = b.arc[z - 1] / 2
    w0.open(b.pts, b.arc, a, z)
    w1.open(b.pts, b.arc, a, z)
    const h = Math.min(mid, sh.w * size * 0.4)
    w0.to(mid - h)
    w1.to(mid + h)
    let tx = w1.x - w0.x
    let tz = w1.z - w0.z
    const n = Math.hypot(tx, tz) || 1
    tx /= n
    tz /= n
    // La perspective couche le texte : on l'allonge en partie dans l'axe écrasé
    const st = unsquash((tx * dx + tz * dz) / len)
    const sn = unsquash((tz * dx - tx * dz) / len)
    const em = size * st
    const ratio = sn / st
    const dir = flip ? -1 : 1
    const italic = b.style[i] === STYLE.cours ? 0.18 : 0
    // Chaque lettre suit la corde sous elle, élargie : les coins du tracé deviennent des courbes
    const half = 0.8 * em * dir
    const style = b.style[i]
    for (let k = 0; k < sh.n; k++) {
      const s = mid + sh.x[k] * em * dir
      w0.to(s - half)
      w1.to(s + half)
      const ax = w1.x - w0.x
      const ay = w1.y - w0.y
      const az = w1.z - w0.z
      const q = em / (Math.hypot(ax, az) || 1)
      this.glyph((w0.x + w1.x) / 2, (w0.y + w1.y) / 2, (w0.z + w1.z) / 2, ratio, ax * q, ay * q, az * q, italic, sh.code[k], style, alpha)
      // Centre vertical du texte sur l'axe : la mise en page place la ligne de base à -0,36 cadratin
      const o = (this.n - 1) * 4
      const P = this.aP.array
      const y = sh.y[k] * ratio * q
      P[o] += az * y
      P[o + 2] -= ax * y
    }
  }

  private writePoint(b: Batch, i: number, alpha: number) {
    const x = b.x[i]
    const y = b.y[i]
    const z = b.z[i]
    const px = b.px[i]
    const st = b.style[i]
    const sh = b.shape[i]
    if (st === STYLE.ecuA || st === STYLE.ecuR) {
      const A = st === STYLE.ecuA
      this.glyph(x, y, z, -1, 0, -px * 0.35, px, 0, shieldGlyph(st), st, alpha)
      if (A) {
        this.glyph(x, y, z, -1, 0, -px * 0.35, px, 0, G_ECU_A_TOP, STYLE.brut, alpha, 1)
        this.tint(206, 52, 48)
      }
      const d = px * (sh.w > 1.5 ? 0.42 : 0.5)
      for (let k = 0; k < sh.n; k++) {
        this.glyph(x, y, z, -1, sh.x[k] * d, sh.y[k] * d - (A ? px * 0.06 : 0), d, 0, sh.code[k], STYLE.brut, alpha, 1)
        this.tint(255, 255, 255)
      }
      return
    }
    const c = b.colors?.[i]
    let oy = 0
    if (c) {
      const m = c.length / 3
      for (let k = 0; k < m; k++) {
        const r = DOT * (48 / 56)
        this.glyph(x, y, z, -1, (k - (m - 1) / 2) * DOT * 1.1, -r * 0.333, r, 0, G_DOT, STYLE.brut, alpha)
        this.tint(c[k * 3], c[k * 3 + 1], c[k * 3 + 2])
      }
      oy = -(DOT / 2 + 3 + sh.lines * px * 0.57)
    }
    const italic = st === STYLE.eau ? 0.18 : 0
    for (let k = 0; k < sh.n; k++) this.glyph(x, y, z, -1, sh.x[k] * px, sh.y[k] * px + oy, px, italic, sh.code[k], st, alpha)
  }

  // ---------------------------------------------------------------- couleurs

  private night = -1
  private lumDay = new THREE.Color()
  /** Couleurs dérivées de uLabel et de la clarté du halo : elles suivent toutes les ambiances et leurs transitions. */
  private colors(f: Frame) {
    const h = shared.uHalo.value
    const lum = 0.2126 * h.r + 0.7152 * h.g + 0.0722 * h.b
    const day = THREE.MathUtils.smoothstep(lum, 0.12, 0.6)
    const light = f.engine.lighting
    const received = (light.sun.intensity * Math.max(0, shared.uSunDir.value.y) + light.hemi.intensity) / Math.PI
    this.uniforms.uHaloK.value = 1 + (THREE.MathUtils.clamp(received, 0.72, 1) - 1) * day
    const u = this.uniforms.uFill.value
    const L = shared.uLabel.value
    if (Math.abs(day - this.night) < 1e-4 && this.lumDay.equals(L)) return
    this.night = day
    this.lumDay.copy(L)
    for (let s = STYLE.autoroute; s <= STYLE.locale; s++) u[s].copy(L)
    u[STYLE.artere].copy(L).multiplyScalar(day > 0.5 ? 0.8 : 1.12)
    u[STYLE.sentier].copy(L).lerp(h, 0.12)
    u[STYLE.ville].copy(L).multiplyScalar(day > 0.5 ? 0.62 : 1.25)
    u[STYLE.arrondissement].copy(L).lerp(h, 0.08)
    u[STYLE.quartier].copy(L).lerp(h, 0.12)
    u[STYLE.lieu].copy(L)
    u[STYLE.station].copy(L).multiplyScalar(day > 0.5 ? 0.7 : 1.2)
    u[STYLE.parc].copy(PARK_N).lerp(PARK_D, day)
    u[STYLE.eau].copy(WATER_N).lerp(WATER_D, day)
    u[STYLE.cours].copy(u[STYLE.eau])
    u[STYLE.ecuA].copy(ECU_A).multiplyScalar(0.72 + 0.28 * day)
    u[STYLE.ecuR].copy(ECU_R).multiplyScalar(0.72 + 0.28 * day)
  }

  dispose() {
    this.geo.dispose()
    this.atlas.dispose()
    for (const m of this.meshes) (m.material as THREE.Material).dispose()
  }
}

const PARK_D = new THREE.Color('#2C753D')
const PARK_N = new THREE.Color('#8CC79B')
const WATER_D = new THREE.Color('#2A7FAE')
const WATER_N = new THREE.Color('#7FB6DE')
const ECU_A = new THREE.Color('#2459A9')
const ECU_R = new THREE.Color('#2E7D4F')
