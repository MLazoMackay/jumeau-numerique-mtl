import * as THREE from 'three'
import { SunLight } from 'three/addons/lights/SunLight.js'
import { MOBILE, type ViewState } from '../../state/store'
import { CityShadow } from './CityShadow'
import { type LightPreset, mix, type MoodValues, moodForAltitude, MOODS, VALUES, values } from './palette'
import { sunPosition } from './sun'

const D2R = Math.PI / 180
/** Soleil idéalisé par ambiance : azimut depuis le nord vrai, hauteur. Modifiable dans le panneau Vue. */
export const PRESET_SUN: Record<LightPreset, { azimuth: number; altitude: number }> = {
  aube: { azimuth: 78, altitude: 9 },
  jour: { azimuth: 205, altitude: 48 },
  coucher: { azimuth: 292, altitude: 9 },
  soir: { azimuth: 250, altitude: 32 },
  nuit: { azimuth: 160, altitude: 40 },
}

/** Uniformes partagés par tous les matériaux. Une seule écriture par image change toute la ville. */
export const shared = {
  uGround: { value: VALUES.jour.ground.map((c) => c.clone()) },
  uRoof: { value: VALUES.jour.roof.map((c) => c.clone()) },
  uWall: { value: VALUES.jour.wall.map((c) => c.clone()) },
  uTree: { value: VALUES.jour.tree.map((c) => c.clone()) },
  uLabel: { value: new THREE.Color() },
  uHalo: { value: new THREE.Color() },
  uSky: { value: new THREE.Color() },
  uHorizon: { value: new THREE.Color() },
  uSunColor: { value: new THREE.Color() },
  uSunDir: { value: new THREE.Vector3(0, 1, 0) },
  uLamps: { value: 0 },
  uTime: { value: 0 },
  /** distance caméra-cible (m) */
  uDistance: { value: 1000 },
  /** occlusion ambiante de l'image, taille du canvas en pixels, activation */
  uAO: { value: null as THREE.Texture | null },
  uAOOn: { value: 0 },
  uView: { value: new THREE.Vector2(1, 1) },
}

export class Lighting {
  readonly sun = new SunLight(0xffffff, 2)
  readonly hemi = new THREE.HemisphereLight(0xffffff, 0xffffff, 1)
  readonly current: MoodValues = values(MOODS.jour)
  private target: MoodValues = values(MOODS.jour)
  private started = false
  /** direction affichée, amortie */
  azimuth = 205
  altitude = 48
  /** hauteur réelle du soleil à l'heure simulée, utile au thème de l'interface */
  realAltitude = 0

  constructor(private scene: THREE.Scene, private renderer: THREE.WebGLRenderer) {
    this.sun.shadow = new CityShadow()
    this.sun.castShadow = true // dès avant la première image : ce que les couches compilent en s'ouvrant servira
    this.sun.shadow.mapSize.setScalar(MOBILE ? 2048 : 4096)
    this.sun.shadow.bias = -0.0004
    this.sun.shadow.normalBias = 0.6
    this.sun.shadow.radius = 2.5
    scene.add(this.sun, this.hemi)
    scene.fog = new THREE.Fog(0xffffff, 1000, 5000)
  }

  /** Ambiance dominante actuelle, pour le thème clair ou sombre de l'interface. */
  get dark() {
    return this.current.n.lamps > 0.6
  }

  update(view: ViewState, simTime: number, dt: number, distance: number, shadows: number) {
    const real = sunPosition(simTime)
    this.realAltitude = real.altitude
    let az = view.sunAzimuth
    let alt = view.sunAltitude
    if (view.lightMode === 'reel') {
      const [a, b, t] = moodForAltitude(real.altitude, real.azimuth < 180)
      mix(this.target, VALUES[a], VALUES[b], t)
      az = real.azimuth
      alt = real.altitude
      // Sous l'horizon : la « lune » éclaire depuis l'opposé, assez haut pour garder du modelé
      if (alt < 2) {
        const k = THREE.MathUtils.smoothstep(-alt, -2, 6)
        alt = THREE.MathUtils.lerp(2, 38, k)
        az = (az + 180 * k) % 360
      }
    } else mix(this.target, VALUES[view.lightPreset], VALUES[view.lightPreset], 0)
    const k = this.started ? 1 - Math.exp(-dt * 4.5) : 1
    this.started = true
    mix(this.current, this.current, this.target, k)
    this.azimuth += (THREE.MathUtils.euclideanModulo(az - this.azimuth + 180, 360) - 180) * k
    this.altitude += (Math.max(2, alt) - this.altitude) * k

    const m = this.current
    const h = this.altitude * D2R
    const a = this.azimuth * D2R
    const dir = shared.uSunDir.value.set(Math.sin(a) * Math.cos(h), Math.sin(h), -Math.cos(a) * Math.cos(h))
    this.sun.position.copy(dir)
    this.sun.color.copy(m.c.sun)
    this.sun.intensity = m.n.sunI * view.sunIntensity
    this.hemi.color.copy(m.c.ambientSky)
    this.hemi.groundColor.copy(m.c.ambientGround)
    this.hemi.intensity = m.n.ambientI * view.ambient
    // Au-delà de ~9 km, les ombres d'immeubles sont plus petites qu'un pixel : la carte n'est plus redessinée.
    // castShadow ne dépend pas de la distance : le changer recompile tous les matériaux éclairés.
    this.sun.castShadow = shadows > 0
    this.renderer.shadowMap.enabled = shadows > 0
    this.sun.shadow.camera.far = THREE.MathUtils.clamp(distance * 3.2, 500, 14_000)
    this.sun.shadow.intensity = view.shadowStrength * (1 - THREE.MathUtils.smoothstep(distance, 7000, 9000))

    shared.uGround.value.forEach((c, i) => c.copy(m.ground[i]))
    shared.uRoof.value.forEach((c, i) => c.copy(m.roof[i]))
    shared.uWall.value.forEach((c, i) => c.copy(m.wall[i]))
    shared.uTree.value.forEach((c, i) => c.copy(m.tree[i]))
    shared.uLabel.value.copy(m.c.label)
    shared.uHalo.value.copy(m.c.halo)
    shared.uSky.value.copy(m.c.sky)
    shared.uHorizon.value.copy(m.c.horizon)
    shared.uSunColor.value.copy(m.c.sun)
    shared.uLamps.value = m.n.lamps
    shared.uDistance.value = distance

    const fog = this.scene.fog as THREE.Fog
    fog.color.copy(m.c.horizon)
    fog.near = (distance * 1.6 + 1200) / Math.max(0.15, view.haze)
    fog.far = (distance * 9 + 14_000) / Math.max(0.15, view.haze)
  }
}
