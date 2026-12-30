import * as THREE from 'three'
import type { Engine } from '../Engine'
import type { Frame, Layer } from '../types'
import type { TileData } from './codec'

export interface Manifest {
  layer: string
  levels: { lod: number; size: number; tiles: Record<string, [bytes: number, ymin: number, ymax: number]> }[]
  [k: string]: unknown
}
export interface TileCtx {
  lod: number
  size: number
  tx: number
  ty: number
  key: string
}
interface Node extends TileCtx {
  state: 'vide' | 'attente' | 'prete' | 'erreur'
  object?: THREE.Object3D
  bytes: number
  job?: number
  used: number
  shownAt: number
  box: THREE.Box3
  exists: boolean
  children: Node[]
  retryAt: number
}

export interface TileLayerOptions {
  id: string
  /** LOD le plus grossier servant de racine */
  rootLod?: number
  /** une tuile est subdivisée si distance < taille * refine. Plus grand = plus de détail au loin. */
  refine?: number
  /** au-delà de cette distance caméra-tuile (m), la couche ne dessine rien */
  maxDistance?: number
  /** construit l'objet three.js : repère local centré sur la tuile, voir ARCHITECTURE.md */
  build: (data: TileData, ctx: TileCtx, engine: Engine) => THREE.Object3D | null
  /** appelé chaque image pour chaque tuile visible */
  onVisible?: (object: THREE.Object3D, ctx: TileCtx, distance: number, f: Frame) => void
  /** budget mémoire approximatif, en octets de tuiles compressées */
  cacheBytes?: number
}

const key = (lod: number, tx: number, ty: number) => `${lod}/${tx}_${ty}`
const tmpV = new THREE.Vector3()

/**
 * Couche tuilée générique : quadtree 500 m à 4 km, chargement prioritaire, parent affiché tant que les
 * enfants ne sont pas prêts, éviction LRU. Les objets sont placés au centre de la tuile :
 * position = (cx, 0, -cy).
 */
export class TileLayer implements Layer {
  readonly id: string
  readonly object = new THREE.Group()
  manifest?: Manifest
  protected engine!: Engine
  private nodes = new Map<string, Node>()
  private roots: Node[] = []
  private shown = new Set<Node>()
  private bytes = 0
  private frame = 0
  private loading = 0
  private buildQueue: { node: Node; data: TileData }[] = []

  constructor(protected o: TileLayerOptions) {
    this.id = o.id
    this.object.name = o.id
    this.object.matrixAutoUpdate = false
  }

  async init(engine: Engine) {
    this.engine = engine
    const r = await fetch(`${engine.dataUrl}/${this.id}/manifest.json`)
    if (!r.ok) {
      console.warn(`Couche ${this.id} : aucune donnée (${r.status})`)
      return
    }
    const m = (this.manifest = (await r.json()) as Manifest)
    const root = this.o.rootLod ?? 3
    const by = new Map(m.levels.map((l) => [l.lod, l]))
    const SIZES = [500, 1000, 2000, 4000]
    const ensure = (lod: number, tx: number, ty: number): Node => {
      const k = key(lod, tx, ty)
      let n = this.nodes.get(k)
      if (n) return n
      const size = SIZES[lod]
      n = {
        lod, tx, ty, size, key: `${tx}_${ty}`, state: 'vide', bytes: 0, used: 0, shownAt: 0, exists: false, children: [], retryAt: 0,
        box: new THREE.Box3(new THREE.Vector3(tx * size, Infinity, -(ty + 1) * size), new THREE.Vector3((tx + 1) * size, -Infinity, -ty * size)),
      }
      this.nodes.set(k, n)
      if (lod < root) ensure(lod + 1, Math.floor(tx / 2), Math.floor(ty / 2)).children.push(n)
      else this.roots.push(n)
      return n
    }
    for (let lod = 0; lod <= root; lod++)
      for (const [k, [bytes, y0, y1]] of Object.entries(by.get(lod)?.tiles ?? {})) {
        const [tx, ty] = k.split('_').map(Number)
        const n = ensure(lod, tx, ty)
        n.exists = true
        n.bytes = bytes
        for (let p: Node | undefined = n; p; p = p.lod < root ? this.nodes.get(key(p.lod + 1, Math.floor(p.tx / 2), Math.floor(p.ty / 2))) : undefined) {
          p.box.min.y = Math.min(p.box.min.y, y0)
          p.box.max.y = Math.max(p.box.max.y, y1)
        }
      }
  }

  pending() {
    return this.loading + this.buildQueue.length
  }

  update(f: Frame) {
    if (!this.manifest) return
    this.frame++
    this.build()
    const next = new Set<Node>()
    if (this.object.visible) for (const r of this.roots) this.visit(r, f, next)
    for (const n of this.shown) if (!next.has(n) && n.object) n.object.visible = false
    for (const n of next) {
      if (!this.shown.has(n)) {
        n.object!.visible = true
        n.shownAt = performance.now()
      }
      this.o.onVisible?.(n.object!, n, this.dist(n, f), f)
    }
    this.shown = next
    if (this.frame % 60 === 0) this.evict()
  }

  /** distance caméra-boîte, corrigée du champ de vision et du réglage de détail */
  private dist(n: Node, f: Frame) {
    return n.box.clampPoint(f.camera.position, tmpV).distanceTo(f.camera.position)
  }

  /** Ajoute à `out` les tuiles à dessiner. Renvoie vrai si toute la zone est couverte. */
  private visit(n: Node, f: Frame, out: Set<Node>): boolean {
    const d = this.dist(n, f)
    if (this.o.maxDistance && d > this.o.maxDistance * f.engine.detail) return true
    const inView = f.engine.frustum.intersectsBox(n.box)
    // Hors champ : on garde le niveau grossier (utile aux ombres portées) sans demander de raffinement.
    const refine = n.children.length > 0 && d < n.size * (this.o.refine ?? 2.4) * f.engine.detail && (inView || d < n.size)
    if (refine) {
      const sub = new Set<Node>()
      let ok = true
      for (const c of n.children) ok = this.visit(c, f, sub) && ok
      if (ok || !n.exists || n.state !== 'prete') {
        for (const s of sub) out.add(s)
        if (!ok && n.exists && n.state === 'vide' && sub.size === 0) this.request(n, d + n.size)
        return ok
      }
      out.add(n)
      n.used = this.frame
      return true
    }
    if (!n.exists) return true
    n.used = this.frame
    if (n.state === 'prete') {
      if (n.object) out.add(n)
      return true
    }
    this.request(n, inView ? d : d * 4 + 2000)
    // En dézoomant : garder les enfants déjà chargés en attendant le parent.
    for (const c of n.children) if (c.state === 'prete' && c.object) out.add(c)
    return n.state === 'erreur'
  }

  private request(n: Node, priority: number) {
    if (n.state === 'attente') {
      if (n.job !== undefined) this.engine.loader.reprioritize(n.job, priority)
      n.used = this.frame
      return
    }
    if (n.state === 'erreur' && performance.now() < n.retryAt) return
    n.state = 'attente'
    this.loading++
    const { id, promise } = this.engine.loader.request(`${this.engine.dataUrl}/${this.id}/${n.lod}/${n.key}.bin`, priority)
    n.job = id
    promise.then(
      (data) => {
        this.loading--
        this.buildQueue.push({ node: n, data })
      },
      () => {
        this.loading--
        n.state = 'erreur'
        n.retryAt = performance.now() + 8000
      },
    )
  }

  /** Construit les objets reçus dans la limite du budget de l'image (partagé entre couches). */
  private build() {
    while (this.buildQueue.length && this.engine.takeBuildBudget()) {
      const t = performance.now()
      const { node: n, data } = this.buildQueue.shift()!
      try {
        const obj = this.o.build(data, n, this.engine)
        if (obj) {
          obj.position.add(tmpV.set((n.tx + 0.5) * n.size, 0, -(n.ty + 0.5) * n.size))
          obj.traverse((c) => {
            c.updateMatrix()
            c.matrixAutoUpdate = false
          })
          this.object.add(obj)
          obj.updateMatrixWorld(true)
          obj.visible = false
          n.object = obj
        }
        n.state = 'prete'
        this.bytes += n.bytes
      } catch (e) {
        console.error(`Tuile ${this.id}/${n.lod}/${n.key}`, e)
        n.state = 'erreur'
        n.retryAt = Infinity
      }
      this.engine.spendBuildBudget(performance.now() - t)
    }
  }

  private evict() {
    const max = this.o.cacheBytes ?? 60e6
    if (this.bytes <= max) return
    const old = [...this.nodes.values()].filter((n) => n.state === 'prete' && !this.shown.has(n) && n.used < this.frame - 120).sort((a, b) => a.used - b.used)
    for (const n of old) {
      if (this.bytes <= max * 0.8) break
      if (n.object) {
        this.object.remove(n.object)
        disposeObject(n.object)
      }
      n.object = undefined
      n.state = 'vide'
      this.bytes -= n.bytes
    }
  }

  /** Tuiles actuellement affichées (diagnostic, sélection au clic). */
  visibleTiles() {
    return [...this.shown]
  }

  dispose() {
    for (const n of this.nodes.values()) if (n.object) disposeObject(n.object)
  }
}

/** Libère géométries et textures d'instances. Les matériaux partagés appartiennent au moteur. */
export function disposeObject(o: THREE.Object3D) {
  o.traverse((c) => {
    const m = c as THREE.InstancedMesh
    if (m.geometry && !m.geometry.userData.shared) m.geometry.dispose()
    if (m.isInstancedMesh) m.dispose()
  })
}
