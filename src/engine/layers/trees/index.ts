import * as THREE from 'three'
import type { Engine } from '../../Engine'
import { type TileCtx, TileLayer } from '../../tiles/TileLayer'
import type { Frame, Pick } from '../../types'
import { drawn, KEEP1, keepClumps, keepTrees } from './fade'
import { instanced, type Level, setLevel } from './geometry'
import { treeDepthMaterial, treeMaterial, treeUniforms } from './material'
import { pickTree } from './pick'

/** Données gardées par tuile de LOD 0, pour le bassin de près et la sélection. Rangs triés : voir pipeline/trees.py. */
export interface TreeTile {
  n: number
  /** x, altitude, z quantifiés et graine */
  P: Int16Array
  /** hauteur, diamètre (0,2 m), drapeaux, rang */
  A: Uint8Array
  species?: Uint16Array
  dhp?: Uint8Array
}
type Col = ArrayLike<number>
/** Places du bassin des arbres proches : il en faut 19 000 au pire réglage (détail 200 %, champ de 60 degrés, écran 21:9). */
const POOL = 24_576
/** Rayons en mètres par unité de engine.detail : détail complet, ombre portée, géométrie moyenne */
const NEAR = 640
const SHADOW = 950
const MID = 1000
/** marge du bassin (m) : il n'est refait que si la caméra a bougé de plus de 10 m ou tourné de plus de 1,5° */
const SLACK = 40
/** drapeau : tuile de LOD 0, dont les arbres proches passent dans le bassin */
const POOLED = 64
const ALWAYS = 128

const sphere = new THREE.Sphere()
const dir = new THREE.Vector3()

/** Passe d'ombre : géométrie allégée et toutes les instances, même celles que le bassin dessine à l'écran. */
function beforeShadow(this: THREE.Object3D) {
  const { geometry: g, userData: u } = this as THREE.Mesh<THREE.InstancedBufferGeometry>
  g.instanceCount = u.cast
  setLevel(g, u.castLevel)
}
function afterShadow(this: THREE.Object3D) {
  const { geometry: g, userData: u } = this as THREE.Mesh<THREE.InstancedBufferGeometry>
  g.instanceCount = u.main
  setLevel(g, u.level)
}

/**
 * Arbres : un appel de dessin par tuile (instances triées, donc un préfixe suffit au loin), plus un seul appel pour
 * le bassin des arbres proches, dessinés avec plus de facettes. Au loin, les massifs prennent le relais.
 */
export default class TreesLayer extends TileLayer {
  private readonly nearTiles: THREE.Mesh[] = []
  private readonly lastTiles: THREE.Mesh[] = []
  private readonly lastEye = new THREE.Vector3(Infinity)
  private readonly lastDir = new THREE.Vector3()
  private lastLens = 0
  private readonly pP = new THREE.InstancedBufferAttribute(new Float32Array(POOL * 4), 4)
  private readonly pA = new THREE.InstancedBufferAttribute(new Uint8Array(POOL * 4), 4)
  private readonly pool: THREE.Mesh<THREE.InstancedBufferGeometry>

  constructor() {
    super({
      id: 'trees',
      cacheBytes: 14e6,
      build: (d, ctx) => {
        const { arrays: a, meta } = d
        const group = new THREE.Group()
        const mid = ((meta.ymin + meta.ymax) / 2) * 64
        const q = ctx.size / 32000
        const radius = (Math.hypot(ctx.size * 0.7072, (meta.ymax - meta.ymin) / 2) + 25) / q
        const add = (x: Col, y: Col, z: Col, h: Col, w: Col, k: Col, flag: number, span: number, level: Level) => {
          const n = k.length
          const P = new Int16Array(n * 4)
          const A = new Uint8Array(n * 4)
          for (let i = 0; i < n; i++) {
            P[i * 4] = x[i]
            P[i * 4 + 1] = y[i]
            P[i * 4 + 2] = z[i]
            // Graine tirée de la taille et du type : identique d'un niveau à l'autre
            P[i * 4 + 3] = ((h[i] * 31 + w[i] * 17 + k[i] * 7) % 251) + 1
            A[i * 4] = h[i]
            A[i * 4 + 1] = w[i]
            A[i * 4 + 2] = flag === ALWAYS ? (k[i] ? ALWAYS : 0) : k[i] | flag
            A[i * 4 + 3] = Math.round((255 * span * (i + 0.5)) / n)
          }
          const g = instanced(new THREE.InstancedBufferAttribute(P, 4), new THREE.InstancedBufferAttribute(A, 4), level)
          g.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, mid, 0), radius)
          // Les houppiers débordent de la tuile : massifs grossis jusqu'à 3,5 fois, voir material.ts
          const over = 60 / q
          g.boundingBox = new THREE.Box3(new THREE.Vector3(-16000 - over, meta.ymin * 64, -16000 - over), new THREE.Vector3(16000 + over, (meta.ymax + 40) * 64, 16000 + over))
          const m = new THREE.Mesh(g, treeMaterial(false))
          m.customDepthMaterial = treeDepthMaterial()
          m.receiveShadow = true
          m.scale.set(q, 1 / 64, q)
          m.updateMatrix() // TileLayer fige ensuite les matrices des enfants
          m.userData = { n, P, A, span, clump: flag === ALWAYS, main: 0, level, cast: 0, castLevel: 'far' }
          m.onBeforeShadow = beforeShadow
          m.onAfterShadow = afterShadow
          group.add(m)
          return m
        }
        if (a.px) {
          const m = add(a.px, a.py, a.pz, a.h, a.w, a.k, ctx.lod === 0 ? POOLED : 0, ctx.lod === 0 ? 1 : KEEP1, 'far')
          Object.assign(m.userData, { species: a.e, dhp: a.d })
        }
        if (a.cx) add(a.cx, a.cy, a.cz, a.ch, a.cw, a.ck, ALWAYS, 1, ctx.lod === 3 ? 'domeFar' : 'dome')
        return group
      },
      onVisible: (o, ctx, dist, f) => this.tile(o, ctx, dist, f),
    })
    for (const b of [this.pP, this.pA]) b.setUsage(THREE.DynamicDrawUsage)
    this.pool = new THREE.Mesh(instanced(this.pP, this.pA, 'near'), treeMaterial(true))
    this.pool.frustumCulled = false
    this.pool.receiveShadow = true
    this.pool.customDepthMaterial = treeDepthMaterial()
    this.pool.visible = false
    this.object.add(this.pool)
  }

  override async init(engine: Engine) {
    await super.init(engine)
    const calm = matchMedia('(prefers-reduced-motion: reduce)')
    const wind = () => (treeUniforms.uWind.value = calm.matches ? 0 : 1)
    calm.addEventListener('change', wind)
    wind()
  }

  override update(f: Frame) {
    const e = f.engine
    this.object.visible = e.view.trees && e.view.treeDensity > 0
    treeUniforms.uEye.value.copy(f.camera.position)
    treeUniforms.uDetail.value = e.detail
    treeUniforms.uDensity.value = e.view.treeDensity
    treeUniforms.uNear.value = NEAR * e.detail
    this.nearTiles.length = 0
    super.update(f)
    this.fill(f)
    this.pool.visible = this.pool.geometry.instanceCount > 0 || e.warm
    this.pool.castShadow = e.warm
  }

  /** Niveau de géométrie, longueur du préfixe et ombres d'une tuile visible. */
  private tile(o: THREE.Object3D, ctx: TileCtx, dist: number, f: Frame) {
    const { detail, view } = f.engine
    const D = dist / detail
    for (const m of o.children as THREE.Mesh<THREE.InstancedBufferGeometry>[]) {
      const u = m.userData
      const count = drawn(u.n, (u.clump ? keepClumps(D) : keepTrees(D)) * view.treeDensity, u.span)
      u.main = m.geometry.instanceCount = count
      if (u.clump) continue
      m.visible = ctx.lod === 0 || D < 4700
      u.level = D < MID ? 'mid' : 'far'
      m.castShadow = false
      if (ctx.lod === 0 && D < SHADOW) {
        // Une tuile hors champ ne projette que si son ombre peut entrer dans l'image
        sphere.center.set(o.position.x, m.geometry.boundingSphere!.center.y / 64, o.position.z)
        sphere.radius = ctx.size * 0.7072 + 60
        const seen = f.engine.frustum.intersectsSphere(sphere)
        m.castShadow = seen
        u.cast = count
        u.castLevel = D < 260 ? 'mid' : 'far'
        if (seen && D < NEAR) {
          this.nearTiles.push(m)
          // Tuile entièrement dans le bassin : inutile de la dessiner, elle ne sert plus qu'aux ombres
          const dx = Math.abs(o.position.x - f.camera.position.x) + ctx.size / 2
          const dz = Math.abs(o.position.z - f.camera.position.z) + ctx.size / 2
          if (Math.hypot(dx, dz, f.camera.position.y - sphere.center.y + 60) < NEAR * detail) u.main = m.geometry.instanceCount = 0
        }
      }
      setLevel(m.geometry, u.level)
    }
  }

  /** Remplit le bassin des arbres proches et visibles, avec une marge ; le shader coupe au rayon exact. */
  private fill(f: Frame) {
    const { camera, engine } = f
    let same = this.nearTiles.length === this.lastTiles.length
    for (let i = 0; same && i < this.nearTiles.length; i++) same = this.nearTiles[i] === this.lastTiles[i]
    camera.getWorldDirection(dir)
    const lens = camera.fov * 100 + camera.aspect + treeUniforms.uNear.value * 1000
    if (same && lens === this.lastLens && this.lastEye.distanceToSquared(camera.position) < 100 && this.lastDir.dot(dir) > 0.99966) return
    this.lastLens = lens
    this.lastEye.copy(camera.position)
    this.lastDir.copy(dir)
    this.lastTiles.length = 0
    const P = this.pP.array as Float32Array
    const A = this.pA.array as Uint8Array
    const eye = camera.position
    const pl = engine.frustum.planes
    const R = treeUniforms.uNear.value + 11
    let n = 0
    for (const m of this.nearTiles) {
      this.lastTiles.push(m)
      const t = m.userData as TreeTile
      const ox = m.parent!.position.x
      const oz = m.parent!.position.z
      const q = m.scale.x
      for (let i = 0; i < t.n && n < POOL; i++) {
        const x = ox + t.P[i * 4] * q
        const y = t.P[i * 4 + 1] / 64
        const z = oz + t.P[i * 4 + 2] * q
        const dx = x - eye.x
        const dy = y - eye.y
        const dz = z - eye.z
        if (dx * dx + dy * dy + dz * dz > R * R) continue
        let inside = true
        for (let k = 0; k < 4 && inside; k++) {
          const c = pl[k]
          inside = c.normal.x * x + c.normal.y * (y + 8) + c.normal.z * z + c.constant > -SLACK
        }
        if (!inside) continue
        P[n * 4] = x
        P[n * 4 + 1] = y
        P[n * 4 + 2] = z
        P[n * 4 + 3] = t.P[i * 4 + 3]
        for (let k = 0; k < 4; k++) A[n * 4 + k] = t.A[i * 4 + k]
        n++
      }
    }
    this.pool.geometry.instanceCount = n
    for (const b of [this.pP, this.pA]) {
      b.clearUpdateRanges()
      b.addUpdateRange(0, n * 4)
      b.needsUpdate = true
    }
  }

  pick(p: Pick) {
    return pickTree(p, this.visibleTiles(), (this.manifest?.species as string[] | undefined) ?? [], this.engine.detail, this.engine.view.treeDensity)
  }
}
