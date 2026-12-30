import { withAO } from '../../materials/ao'
import * as THREE from 'three'
import type { Engine } from '../../Engine'
import { shared } from '../../lighting/Lighting'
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

/** Pentes à 40 m tirées du relief de la caméra : l'ombrage des collines est continu et ignore la triangulation. */
export function loadRelief(engine: Engine, box = [-40_000, -20_000, 16_000, 32_000], step = 40) {
  const [x0, y0, x1, y1] = box
  const w = (x1 - x0) / step
  const h = (y1 - y0) / step
  const at = engine.terrain.at
  const px = new Uint16Array(w * h * 2)
  const enc = THREE.DataUtils.toHalfFloat
  for (let r = 0, i = 0; r < h; r++)
    for (let c = 0; c < w; c++, i += 2) {
      // ligne 0 = nord, car z croît vers le sud
      const x = x0 + (c + 0.5) * step
      const y = y1 - (r + 0.5) * step
      px[i] = enc((at(x - step, y) - at(x + step, y)) / (2 * step))
      px[i + 1] = enc((at(x, y + step) - at(x, y - step)) / (2 * step))
    }
  const t = new THREE.DataTexture(px, w, h, THREE.RGFormat, THREE.HalfFloatType)
  t.magFilter = t.minFilter = THREE.LinearFilter
  t.needsUpdate = true
  relief.uRelief.value = t
  relief.uReliefBox.value.set(x0, -y1, 1 / (x1 - x0), 1 / (y1 - y0))
}

/** Matériau du sol : celui de cityMaterial('ground') plus l'ombrage du relief lissé. */
export function groundMaterial() {
  if (material) return material
  const m = (material = new THREE.MeshLambertMaterial({ color: 0xffffff, flatShading: true }))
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
