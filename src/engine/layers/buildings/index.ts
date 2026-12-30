import * as THREE from 'three'
import { type Selection, useApp } from '../../../state/store'
import { cityMaterial } from '../../materials/city'
import { fetchTile, type TileMeta, type TypedArray } from '../../tiles/codec'
import { type TileCtx, TileLayer } from '../../tiles/TileLayer'
import type { Frame, Pick } from '../../types'
import { KINDS } from './kinds'
import { hitsBox, type LocalRay, ownerOf, raycast } from './raycast'

/** Écrit par pipeline/buildings/build.py. bEnd, bH et bKind n'existent qu'au LOD 0 : une valeur par bâtiment. */
interface Meta extends TileMeta {
  /** étendue des sommets, unités quantifiées : x0, z0, x1, z1 */
  box: [number, number, number, number]
}
interface Tile {
  arrays: Record<string, TypedArray>
  box: number[]
}
interface Info {
  noms: Record<string, string>
  rues: string[]
  rue: TypedArray
}
const metres = new Intl.NumberFormat('fr-CA', { maximumFractionDigits: 0 })
const PREFIX = 'bat:'

/** Bâtiments : une géométrie par tuile, un seul matériau partagé, donc un appel de dessin par tuile. */
export default class BuildingLayer extends TileLayer {
  private info = new Map<string, Info | Promise<void>>()
  private marked: string | null = null
  private mark?: THREE.Mesh
  private markMaterial = new THREE.MeshBasicMaterial({ color: 0x2f7df6, transparent: true, opacity: 0.42, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 })
  private r: LocalRay = { ox: 0, oy: 0, oz: 0, dx: 0, dy: 0, dz: 0 }

  constructor() {
    super({
      id: 'buildings',
      cacheBytes: 45e6,
      refine: 3,
      build: ({ arrays: a, meta }, ctx) => {
        const g = new THREE.BufferGeometry()
        g.setAttribute('position', new THREE.BufferAttribute(a.position, 3))
        g.setAttribute('aClass', new THREE.BufferAttribute(a.aClass, 1))
        g.setAttribute('aSeed', new THREE.BufferAttribute(a.aSeed, 1))
        g.setAttribute('aH', new THREE.BufferAttribute(a.aH, 1))
        g.setIndex(new THREE.BufferAttribute(a.index as Uint32Array, 1))
        const q = ctx.size / 32000
        const [x0, z0, x1, z1] = (meta as Meta).box
        const { ymin, ymax } = meta
        // La sphère subit l'échelle (q, 1/64, q) : son rayon est multiplié par la plus grande des deux
        const radius = Math.hypot((x1 - x0) * q, (z1 - z0) * q, ymax - ymin) / 2 / Math.max(q, 1 / 64)
        g.boundingSphere = new THREE.Sphere(new THREE.Vector3((x0 + x1) / 2, (ymin + ymax) * 32, (z0 + z1) / 2), radius)
        g.boundingBox = new THREE.Box3(new THREE.Vector3(x0, ymin * 64, z0), new THREE.Vector3(x1, ymax * 64, z1))
        const m = new THREE.Mesh(g, cityMaterial('building'))
        m.scale.set(q, 1 / 64, q)
        // Au LOD 3 (6 km et plus), les ombres font moins d'un pixel
        m.castShadow = ctx.lod < 3
        m.receiveShadow = true
        m.userData.tile = { arrays: a, box: [x0, ymin * 64, z0, x1, ymax * 64, z1] } satisfies Tile
        return m
      },
    })
  }

  update(f: Frame) {
    this.object.visible = f.engine.view.buildings
    super.update(f)
    // La surbrillance suit la sélection de l'interface, y compris quand on la ferme
    const id = useApp.getState().live.selection?.id ?? null
    // Tuile évincée puis rechargée : la surbrillance est partie avec l'ancien objet (mark.parent), détaché de la couche
    if (id !== this.marked || (id?.startsWith(PREFIX) && !this.mark?.parent?.parent)) this.highlight(id)
  }

  pick(p: Pick) {
    if (!this.object.visible) return null
    const { origin: o, direction: d } = p.ray
    const r = this.r
    let best: { tile: Tile; ctx: TileCtx; at: number; t: number } | null = null
    for (const n of this.visibleTiles()) {
      if (n.lod !== 0 || !n.object) continue
      const tile = n.object.userData.tile as Tile
      const k = 32000 / n.size
      r.ox = (o.x - n.object.position.x) * k
      r.oy = o.y * 64
      r.oz = (o.z - n.object.position.z) * k
      r.dx = d.x * k
      r.dy = d.y * 64
      r.dz = d.z * k
      if (!hitsBox(r, tile.box, best?.t)) continue
      const h = raycast(r, tile.arrays.position, tile.arrays.index, best?.t)
      if (h) best = { tile, ctx: n, at: h.at, t: h.t }
    }
    if (!best) return null
    const { ctx, tile, at, t } = best
    const i = ownerOf(tile.arrays.bEnd, at)
    const id = `${PREFIX}${ctx.key}:${i}`
    const known = this.info.get(ctx.key)
    if (!known) this.load(ctx.key, tile)
    return { distance: t, selection: this.describe(id, tile, i, known instanceof Promise ? undefined : known) }
  }

  private describe(id: string, { arrays: a }: Tile, i: number, info?: Info): Selection {
    const kind = KINDS[a.bKind[i]] ?? KINDS[0]
    const lines = [
      { label: 'Type', value: kind },
      { label: 'Hauteur', value: `${metres.format(Math.max(1, a.bH[i] / 10))} m` },
    ]
    const street = info?.rues[info.rue[i] - 1]
    if (street) lines.push({ label: 'Rue la plus proche', value: street })
    return { kind: 'batiment', id, title: info?.noms[i] ?? kind, lines }
  }

  /** Noms et rues : téléchargés au premier clic dans la tuile, puis la fiche ouverte est complétée. */
  private load(key: string, tile: Tile) {
    const job = fetchTile<TileMeta & Omit<Info, 'rue'>>(`${this.engine.dataUrl}/buildings/info/${key}.bin`).then(
      ({ meta, arrays }) => {
        const info: Info = { noms: meta.noms, rues: meta.rues, rue: arrays.rue }
        this.info.set(key, info)
        const s = useApp.getState()
        const id = s.live.selection?.id
        if (id?.startsWith(`${PREFIX}${key}:`)) s.setLive({ selection: this.describe(id, tile, Number(id.split(':')[2]), info) })
      },
      () => void this.info.delete(key),
    )
    this.info.set(key, job)
  }

  private highlight(id: string | null) {
    this.marked = id
    if (this.mark) {
      this.mark.removeFromParent()
      this.mark.geometry.dispose()
      this.mark = undefined
    }
    if (!id?.startsWith(PREFIX)) return
    const [, key, n] = id.split(':')
    const node = this.visibleTiles().find((v) => v.lod === 0 && v.key === key)
    if (!node?.object) return
    const { position, index, bEnd } = (node.object.userData.tile as Tile).arrays
    const i = Number(n)
    const from = i ? bEnd[i - 1] : 0
    const p = new Int16Array((bEnd[i] - from) * 3)
    for (let j = 0; j < p.length; j++) p[j] = position[index[from + ((j / 3) | 0)] * 3 + (j % 3)]
    const g = new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(p, 3))
    g.boundingSphere = (node.object as THREE.Mesh).geometry.boundingSphere
    // Enfant de la tuile : hérite de son repère et disparaît avec elle
    this.mark = new THREE.Mesh(g, this.markMaterial)
    this.mark.matrixAutoUpdate = false
    node.object.add(this.mark)
    this.mark.updateMatrixWorld(true)
  }

  dispose() {
    super.dispose()
    this.markMaterial.dispose()
  }
}
