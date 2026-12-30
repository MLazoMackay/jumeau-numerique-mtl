import { withAO } from '../../materials/ao'
import * as THREE from 'three'
import type { Engine } from '../../Engine'
import { shared } from '../../lighting/Lighting'
import { GROUND, type GroundClass, VALUES } from '../../lighting/palette'
import { fetchData, type TileData } from '../../tiles/codec'
import type { Frame, Layer, Pick } from '../../types'
import { GLOW, MATERIALS } from './palette'

interface Entry {
  id: string
  nom: string
  info: string
  genre: 'monument' | 'pont'
  /** est, nord, altitude min puis max, mètres locaux */
  boite: [number, number, number, number, number, number]
}
interface Index { pas: number; classes: string[]; landmarks: Entry[] }
interface Part { x: number; y: number; z: number; v0: number; nv: number; i0: number; ni: number }

/** Un monument : version lointaine, puis version proche morceau par morceau quand la caméra s'en approche. */
class Landmark {
  readonly box: THREE.Box3
  readonly radius: number
  /** [proche, lointain] : undefined = pas demandé, null = en route, ou en échec depuis moins de 8 s */
  readonly lods: [THREE.Mesh[] | null | undefined, THREE.Mesh[] | null | undefined] = [undefined, undefined]
  constructor(readonly e: Entry) {
    const [x0, y0, z0, x1, y1, z1] = e.boite
    this.box = new THREE.Box3(new THREE.Vector3(x0, z0, -y1), new THREE.Vector3(x1, z1, -y0))
    this.radius = this.box.getSize(new THREE.Vector3()).length() / 2
  }
}

/** Distance (m, à détail 1) sous laquelle la version proche remplace la version lointaine. */
const NEAR = 1300
/**
 * Volumes fermés : faces avant seules, comme les bâtiments, donc une caméra qui y entre voit au travers. Les autres, treillis
 * et coques minces, ont besoin des deux faces.
 */
const CLOS = new Set(['place-ville-marie', 'tour-1000-de-la-gauchetiere', 'centre-bell', 'marie-reine-du-monde', 'hotel-de-ville-de-montreal', 'habitat-67'])
/** Taille apparente (rayon sur distance) sous laquelle le monument n'est ni chargé ni dessiné. */
const TINY = 0.0011

/** Monuments et grands ponts modélisés : pipeline/landmarks.py. Au plus un appel de dessin par morceau de 900 m. */
export default class LandmarksLayer implements Layer {
  readonly id = 'landmarks'
  readonly object = new THREE.Group()
  version = 0
  private items: Landmark[] = []
  private step = 1 / 32
  private engine!: Engine
  private waiting = 0
  private ready: { l: Landmark; lod: 0 | 1; d: TileData }[] = []
  /** couleurs courantes par classe, et leur recette */
  private colors = Array.from({ length: 32 }, () => new THREE.Color(1, 0, 1))
  private recipe: { base?: THREE.Color; ground?: number }[] = []
  private glow = new Float32Array(32)
  private material!: THREE.MeshLambertMaterial
  private solid!: THREE.MeshLambertMaterial
  /** un maillage vide par matériau, montré à la seule image de chauffe */
  private probes: THREE.Mesh[] = []
  private ray = new THREE.Raycaster()

  async init(engine: Engine) {
    this.engine = engine
    const r = await fetchData(`${engine.dataUrl}/landmarks/landmarks.json`)
    if (!r.ok) throw new Error(`landmarks.json ${r.status}`)
    const j = (await r.json()) as Index
    this.step = j.pas
    this.recipe = j.classes.map((n, i) => {
      const m = MATERIALS[n] ?? '#E6E4DE'
      this.glow[i] = GLOW[n] ?? 0
      return m.startsWith('sol:') ? { ground: GROUND[m.slice(4) as GroundClass] } : { base: new THREE.Color(m) }
    })
    const day = Array.from({ length: 32 }, (_, i) => this.recipe[i]?.base ?? new THREE.Color(0))
    const make = (side: THREE.Side) => landmarkMaterial(this.colors, day, this.glow, j.classes.indexOf('verre'), side)
    this.material = make(THREE.DoubleSide)
    this.solid = make(THREE.FrontSide)
    this.probes = [this.material, this.solid].map((m) => new THREE.Mesh(new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3)), m))
    for (const m of this.probes) {
      m.frustumCulled = m.visible = false
      this.object.add(m)
    }
    this.items = j.landmarks.map((e) => new Landmark(e))
  }

  pending() {
    return this.waiting + this.ready.length
  }

  update(f: Frame) {
    this.tint()
    for (const m of this.probes) m.visible = f.engine.warm
    const cam = f.camera.position
    const near = NEAR * f.engine.detail
    for (const l of this.items) {
      const d = Math.max(1, l.box.distanceToPoint(cam))
      const seen = l.radius / d > TINY
      if (seen && l.lods[1] === undefined) this.load(l, 1, d)
      if (d < near * 1.4 && l.lods[0] === undefined && l.lods[1]) this.load(l, 0, d)
      const a = l.lods[0]
      const b = l.lods[1]
      if (b) for (let i = 0; i < b.length; i++) {
        const c = b[i].userData.box as THREE.Box3
        // Hystérésis : un morceau proche le reste un peu plus loin qu'il ne l'est devenu
        const n = !!a?.[i] && c.distanceToPoint(cam) < near * (a[i].visible ? 1.1 : 1)
        if (b[i].visible !== (seen && !n) || (a?.[i] && a[i].visible !== n)) this.version++
        b[i].visible = seen && !n
        if (a?.[i]) a[i].visible = n
      }
    }
    while (this.ready.length && f.engine.takeBuildBudget()) {
      const t = performance.now()
      const { l, lod, d } = this.ready.shift()!
      l.lods[lod] = this.build(l, d)
      f.engine.spendBuildBudget(performance.now() - t)
    }
  }

  /** Couleurs de jour multipliées par la teinte de l'ambiance ; les chaussées suivent la palette du sol. */
  private tint() {
    const now = shared.uWall.value[5]
    const day = VALUES.jour.wall[5]
    for (let i = 0; i < this.recipe.length; i++) {
      const { base, ground } = this.recipe[i]
      const c = this.colors[i]
      if (base) c.setRGB((base.r * now.r) / day.r, (base.g * now.g) / day.g, (base.b * now.b) / day.b, THREE.LinearSRGBColorSpace)
      else c.copy(shared.uGround.value[ground!])
    }
  }

  private load(l: Landmark, lod: 0 | 1, priority: number) {
    l.lods[lod] = null
    this.waiting++
    this.engine.loader.request(`${this.engine.dataUrl}/landmarks/${l.e.id}-${lod}.bin`, priority).promise
      .then((d) => void this.ready.push({ l, lod, d }), (e) => {
        console.warn('Monument', l.e.id, e)
        setTimeout(() => (l.lods[lod] = undefined), 8000) // redemandé par update()
      })
      .finally(() => this.waiting--)
  }

  private build(l: Landmark, d: TileData) {
    const { position, aClass, index } = d.arrays
    return (d.meta.parts as Part[]).map((p) => {
      const g = new THREE.BufferGeometry()
      g.setAttribute('position', new THREE.BufferAttribute(position.subarray(p.v0 * 3, (p.v0 + p.nv) * 3), 3))
      g.setAttribute('aClass', new THREE.BufferAttribute(aClass.subarray(p.v0, p.v0 + p.nv), 1))
      const ix = index.subarray(p.i0, p.i0 + p.ni)
      g.setIndex(new THREE.BufferAttribute(p.nv < 65536 ? new Uint16Array(ix) : ix, 1))
      g.computeBoundingSphere()
      g.computeBoundingBox()
      const m = new THREE.Mesh(g, CLOS.has(l.e.id) ? this.solid : this.material)
      m.position.set(p.x, p.z, -p.y)
      m.scale.setScalar(this.step)
      m.castShadow = m.receiveShadow = true
      m.visible = false
      m.matrixAutoUpdate = false
      m.updateMatrix()
      m.updateMatrixWorld(true)
      m.userData = { box: g.boundingBox!.clone().applyMatrix4(m.matrix), landmark: l }
      this.object.add(m)
      return m
    })
  }

  pick({ ray, camera }: Pick) {
    this.ray.ray.copy(ray)
    this.ray.near = camera.near
    this.ray.far = Infinity
    const hit = this.ray.intersectObjects(this.object.children.filter((m) => m.visible && ray.intersectsBox(m.userData.box as THREE.Box3)), false)[0]
    if (!hit) return null
    const { e } = hit.object.userData.landmark as Landmark
    return { distance: hit.distance, selection: { kind: 'batiment' as const, id: e.id, title: e.nom, lines: [{ label: e.genre === 'pont' ? 'Pont' : 'Repère', value: e.info }] } }
  }

  dispose() {
    for (const m of this.object.children) (m as THREE.Mesh).geometry.dispose()
    this.object.clear()
    this.material?.dispose()
    this.solid?.dispose()
  }
}

/** Lambert à facettes, couleur par classe, éclairage de nuit doux. */
function landmarkMaterial(colors: THREE.Color[], day: THREE.Color[], glow: Float32Array, glass: number, side: THREE.Side) {
  const m = new THREE.MeshLambertMaterial({ color: 0xffffff, flatShading: true, side, shadowSide: THREE.BackSide })
  m.onBeforeCompile = (s) => {
    Object.assign(s.uniforms, shared, { uMat: { value: colors }, uDay: { value: day }, uGlow: { value: glow } })
    s.vertexShader = s.vertexShader
      .replace('#include <common>', '#include <common>\nin float aClass; flat out int vClass; out vec3 vWorld;')
      .replace('#include <beginnormal_vertex>', 'vec3 objectNormal = vec3(0.0, 1.0, 0.0);')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvClass = int(aClass + 0.5); vWorld = (modelMatrix * vec4(position, 1.0)).xyz;')
    s.fragmentShader = s.fragmentShader
      .replace('#include <common>', `#include <common>
        flat in int vClass; in vec3 vWorld;
        uniform vec3 uMat[32]; uniform vec3 uDay[32]; uniform float uGlow[32]; uniform float uLamps; uniform vec3 uSky;
        float hash21(vec2 p){ vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        diffuseColor.rgb = uMat[vClass];
        if (vClass == ${glass}) {
          float fres = pow(1.0 - abs(dot(normal, normalize(vViewPosition))), 3.0);
          diffuseColor.rgb = mix(diffuseColor.rgb, uSky, 0.55 * fres);
          if (uLamps > 0.01) {
            vec3 wn = inverseTransformDirection(normal, viewMatrix);
            vec2 t = normalize(vec2(-wn.z, wn.x) + 1e-5);
            vec2 cell = vec2(dot(vWorld.xz, t) / 3.0, vWorld.y / 3.6);
            float far = smoothstep(0.5, 1.2, max(fwidth(cell.x), fwidth(cell.y)));
            float h = hash21(floor(cell));
            float on = mix(step(h, 0.26), 0.17, far) * step(abs(wn.y), 0.8);
            totalEmissiveRadiance += mix(vec3(1.0, 0.74, 0.42), vec3(1.0, 0.88, 0.68), fract(h * 37.0)) * on * uLamps * 0.62;
          }
        } else if (uGlow[vClass] > 0.0 && uLamps > 0.01) {
          // Projecteurs au pied des façades : chauds, avec le relief des facettes, faibles sur les toits
          vec3 wn = inverseTransformDirection(normal, viewMatrix);
          float k = (0.55 + 0.45 * abs(dot(wn, vec3(0.62, 0.0, 0.78)))) * mix(1.0, 0.22, smoothstep(0.5, 0.95, wn.y));
          totalEmissiveRadiance += uDay[vClass] * vec3(0.62, 0.45, 0.27) * uGlow[vClass] * uLamps * uLamps * k;
        }`)
    withAO(s)
  }
  m.customProgramCacheKey = () => 'landmark'
  return m
}
