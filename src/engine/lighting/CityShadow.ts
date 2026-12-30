import * as THREE from 'three'
import { SunLightShadow } from 'three/addons/lights/SunLightShadow.js'

/** Altitudes entre lesquelles tient toute la ville (m) : fond des carrières de Laval, antennes du mont Royal. */
const LOW = -50
const TOP = 340
/** Cran de la plage ajustée. La taille du texel reste fixe pendant un déplacement : sans cela, les bords d'ombre fourmillent. */
const STEP = Math.log(1.05)
const v = new THREE.Vector3()
const m = new THREE.Matrix4()

/** Six plans de la caméra d'ombre, plus ceux de la tranche visible qui restent valables quand on la balaie vers le soleil. */
class Casters extends THREE.Frustum {
  readonly extra = Array.from({ length: 6 }, () => new THREE.Plane())
  n = 0
  override intersectsSphere(s: THREE.Sphere) {
    if (!super.intersectsSphere(s)) return false
    for (let i = 0; i < this.n; i++) if (this.extra[i].distanceToPoint(s.center) < -s.radius) return false
    return true
  }
  override intersectsBox(b: THREE.Box3) {
    if (!super.intersectsBox(b)) return false
    for (let i = 0; i < this.n; i++) {
      const p = this.extra[i]
      const n = p.normal
      v.set(n.x > 0 ? b.max.x : b.min.x, n.y > 0 ? b.max.y : b.min.y, n.z > 0 ? b.max.z : b.min.z)
      if (p.distanceToPoint(v) < 0) return false
    }
    return true
  }
}

/** Champs internes de SunLightShadow (three est épinglé à 0.187.0). */
interface Inside {
  _cameras: THREE.OrthographicCamera[]
  _matrices: THREE.Matrix4[]
  _frustums: Casters[]
  _viewports: THREE.Vector4[]
  _cascadeData: THREE.Vector4[]
  _updateMatrix(c: THREE.Camera, m: THREE.Matrix4, f: THREE.Frustum, v: THREE.Vector4): void
}

/** Cascades ajustées à la tranche de vue qui contient la ville, et projeteurs limités à ceux dont l'ombre peut s'y voir. */
export class CityShadow extends SunLightShadow {
  private fit = new THREE.PerspectiveCamera()
  private slice = new THREE.Frustum()
  private toSun = new THREE.Vector3()

  constructor() {
    super()
    ;(this as unknown as Inside)._frustums = [new Casters(), new Casters()]
  }

  override updateMatrices(light: THREE.Light, view?: THREE.Camera) {
    const cam = view as THREE.PerspectiveCamera | undefined
    if (!cam?.isPerspectiveCamera) return super.updateMatrices(light, view)
    const self = this as unknown as Inside
    const range = Math.min(this.camera.far, cam.far)
    const y = cam.position.y
    let near = Infinity
    let far = 0
    for (let i = 0; i < 4; i++) {
      // Rayon de coin ramené à une profondeur de 1 m : v.y est la descente par mètre de profondeur
      v.set(i & 1 ? 1 : -1, i & 2 ? 1 : -1, 0.5).applyMatrix4(cam.projectionMatrixInverse)
      v.divideScalar(-v.z).applyQuaternion(cam.quaternion)
      const down = -v.y
      near = Math.min(near, y <= TOP ? cam.near : down > 1e-6 ? (y - TOP) / down : Infinity)
      far = Math.max(far, down > 1e-6 ? (y - LOW) / down : Infinity)
    }
    // 12 % de marge : la dernière cascade s'efface sur le dernier dixième de sa plage
    far = Math.min(range, Math.exp(Math.ceil(Math.log(far * 1.12) / STEP) * STEP))
    near = Math.min(far * 0.9, Math.max(cam.near, near > cam.near ? Math.exp(Math.floor(Math.log(near) / STEP) * STEP) : 0))
    const { fit, toSun, slice } = this
    fit.fov = cam.fov
    fit.aspect = cam.aspect
    fit.near = near
    fit.far = far
    fit.updateProjectionMatrix()
    fit.matrixWorld.copy(cam.matrixWorld)
    super.updateMatrices(light, fit)
    toSun.setFromMatrixPosition(light.matrixWorld).normalize()
    for (let i = 0; i < 2; i++) {
      const c = self._cameras[i]
      const f = self._frustums[i]
      const d = self._cascadeData[i]
      // three lève le plafond des projeteurs d'une portée : on garde l'ancienne, sinon les tours perdent leur ombre longue
      c.position.addScaledVector(toSun, range - far)
      c.far += range - far
      c.updateProjectionMatrix()
      c.updateMatrixWorld()
      self._updateMatrix(c, self._matrices[i], f, self._viewports[i])
      fit.near = i ? d.x : near
      fit.far = d.y
      fit.updateProjectionMatrix()
      slice.setFromProjectionMatrix(m.multiplyMatrices(fit.projectionMatrix, cam.matrixWorldInverse))
      f.n = 0
      for (const p of slice.planes)
        if (p.normal.dot(toSun) >= 0) {
          const e = f.extra[f.n++].copy(p)
          e.constant += (3 * (c.right - c.left)) / this.mapSize.x // rayon du flou
        }
    }
  }
}
