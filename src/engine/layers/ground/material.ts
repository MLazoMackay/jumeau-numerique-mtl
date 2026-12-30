import { withAO } from '../../materials/ao'
import * as THREE from 'three'
import { shared } from '../../lighting/Lighting'
import type { Grid, Terrain } from '../../terrain'
import { GROUND_FRAG } from './shader'

const relief = {
  /** pentes du terrain lissé (dx, dz), 40 m par texel */
  uRelief: { value: flat() },
  /** coin nord-ouest (x, z) et inverse des dimensions */
  uReliefBox: { value: new THREE.Vector4(0, 0, 1, 1) },
}
let material: THREE.MeshLambertMaterial | undefined

function flat() {
  const t = new THREE.DataTexture(new Uint16Array(2), 1, 1, THREE.RGFormat, THREE.HalfFloatType)
  t.needsUpdate = true
  return t
}

/**
 * Pentes du relief, une valeur par maille de la grille : ouest moins est, nord moins sud, entre les centres des mailles voisines.
 * Rangée 0 = nord, car z croît vers le sud. Lecture directe de la grille : passer par `Terrain.at` donnerait la même chose en deux à trois fois plus de temps.
 */
export function slopes(z: ArrayLike<number>, { w: W, h: H, step, scale }: Grid) {
  const w = W - 1
  const h = H - 1
  const px = new Uint16Array(w * h * 2)
  const enc = THREE.DataUtils.toHalfFloat
  // Hauteur au centre d'une maille = moyenne de ses quatre coins ; deux mailles d'écart
  const k = scale / (8 * step)
  const sum = (c: number, r: number) => {
    const i = Math.min(h - 1, Math.max(0, r)) * W + Math.min(w - 1, Math.max(0, c))
    return z[i] + z[i + 1] + z[i + W] + z[i + W + 1]
  }
  for (let r = h - 1, i = 0; r >= 0; r--)
    for (let c = 0; c < w; c++, i += 2) {
      px[i] = enc((sum(c - 1, r) - sum(c + 1, r)) * k)
      px[i + 1] = enc((sum(c, r + 1) - sum(c, r - 1)) * k)
    }
  return px
}

/** L'ombrage des collines vient du relief de la caméra : il est continu et ignore la triangulation. */
export function loadRelief({ z, grid }: Terrain) {
  if (!z) return
  const w = grid.w - 1
  const h = grid.h - 1
  const t = new THREE.DataTexture(slopes(z, grid), w, h, THREE.RGFormat, THREE.HalfFloatType)
  t.magFilter = t.minFilter = THREE.LinearFilter
  t.needsUpdate = true
  relief.uRelief.value = t
  relief.uReliefBox.value.set(grid.x0, -(grid.y0 + h * grid.step), 1 / (w * grid.step), 1 / (h * grid.step))
}

/** Matériau du sol : celui de cityMaterial('ground') plus l'ombrage du relief lissé. */
export function groundMaterial() {
  if (material) return material
  const m = (material = new THREE.MeshLambertMaterial({ color: 0xffffff, flatShading: true, depthFunc: THREE.LessDepth }))
  m.onBeforeCompile = (s) => {
    Object.assign(s.uniforms, shared, relief)
    s.vertexShader = s.vertexShader
      .replace('#include <common>', `#include <common>
        in float aClass; flat out float vClass; out vec3 vWorld;`)
      .replace('#include <beginnormal_vertex>', 'vec3 objectNormal = vec3(0.0, 1.0, 0.0);')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vClass = aClass; vWorld = (modelMatrix * vec4(position, 1.0)).xyz;`)
    s.fragmentShader = s.fragmentShader
      .replace('#include <common>', `#include <common>
        #define GROUND_RELIEF
        flat in float vClass; in vec3 vWorld;
        uniform sampler2D uRelief; uniform vec4 uReliefBox;
        uniform vec3 uGround[32]; uniform float uLamps; uniform float uDistance; uniform vec3 uSunDir;
        uniform vec3 uSunColor; uniform vec3 uSky; uniform float uTime;
        float hash21(vec2 p){ vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        ${GROUND_FRAG}`)
    withAO(s)
  }
  m.customProgramCacheKey = () => 'ground-relief'
  return m
}
