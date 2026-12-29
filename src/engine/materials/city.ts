import * as THREE from 'three'
import { shared } from '../lighting/Lighting'

type Kind = 'ground' | 'building'
const cache = new Map<string, THREE.MeshLambertMaterial>()

/**
 * Matériau unique de la ville : Lambert + palette par classe. Reçoit et projette les ombres, suit la brume.
 *
 * Attributs attendus (géométrie indexée, positions Int16 quantifiées) :
 *   ground   : position (3 x i16), aClass (u8)
 *   building : position (3 x i16), aClass (u8), aSeed (u8), aH (u16, décimètres au-dessus du sol)
 * Les normales viennent des dérivées écran (facettes nettes) : pas d'attribut normal.
 */
export function cityMaterial(kind: Kind): THREE.MeshLambertMaterial {
  const hit = cache.get(kind)
  if (hit) return hit
  const m = new THREE.MeshLambertMaterial({ color: 0xffffff, flatShading: true })
  if (kind === 'building') m.shadowSide = THREE.BackSide
  m.onBeforeCompile = (s) => {
    Object.assign(s.uniforms, shared)
    const b = kind === 'building'
    s.vertexShader = s.vertexShader
      .replace('#include <common>', `#include <common>
        in float aClass; flat out float vClass; out vec3 vWorld;
        ${b ? 'in float aSeed; in float aH; flat out float vSeed; out float vH;' : ''}`)
      .replace('#include <beginnormal_vertex>', 'vec3 objectNormal = vec3(0.0, 1.0, 0.0);')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vClass = aClass; vWorld = (modelMatrix * vec4(position, 1.0)).xyz;
        ${b ? 'vSeed = aSeed; vH = aH * 0.1;' : ''}`)
    s.fragmentShader = s.fragmentShader
      .replace('#include <common>', `#include <common>
        flat in float vClass; in vec3 vWorld;
        uniform vec3 uGround[32]; uniform vec3 uRoof[8]; uniform vec3 uWall[8];
        uniform float uLamps; uniform float uDistance; uniform vec3 uSunDir; uniform vec3 uSunColor; uniform vec3 uSky; uniform float uTime;
        ${b ? 'flat in float vSeed; in float vH;' : ''}
        float hash21(vec2 p){ vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        ${b ? BUILDING_FRAG : GROUND_FRAG}`)
  }
  m.customProgramCacheKey = () => `city-${kind}`
  cache.set(kind, m)
  return m
}

const GROUND_FRAG = /* glsl */ `
  int k = int(vClass + 0.5);
  diffuseColor.rgb = uGround[k];
`
const BUILDING_FRAG = /* glsl */ `
  int k = int(vClass + 0.5);
  vec3 wn = inverseTransformDirection(normal, viewMatrix);
  float isRoof = smoothstep(0.25, 0.45, wn.y);
  float tone = 0.97 + 0.05 * (vSeed / 255.0);
  vec3 wall = uWall[k] * tone;
  // léger assombrissement au pied des murs : contact doux avec le sol
  wall *= mix(0.90, 1.0, smoothstep(0.0, 9.0, vH));
  diffuseColor.rgb = mix(wall, uRoof[k] * tone, isRoof);
  if (uLamps > 0.01 && isRoof < 0.5) {
    vec2 t = normalize(vec2(-wn.z, wn.x) + 1e-5);
    vec2 cell = vec2(dot(vWorld.xz, t) / 2.6, vH / 3.3);
    vec2 id = floor(cell);
    vec2 f = fract(cell);
    float px = max(fwidth(cell.x), fwidth(cell.y));
    float win = smoothstep(0.18, 0.18 + px, f.x) * smoothstep(0.82, 0.82 - px, f.x) * smoothstep(0.30, 0.30 + px, f.y) * smoothstep(0.80, 0.80 - px, f.y);
    float on = step(hash21(id + vSeed * 7.31), 0.36);
    float lit = mix(win * on, 0.115, smoothstep(0.35, 0.9, px)) * step(0.6, vH);
    vec3 warm = mix(vec3(1.0, 0.72, 0.38), vec3(1.0, 0.88, 0.68), hash21(id.yx + vSeed));
    totalEmissiveRadiance += warm * lit * uLamps * (k == 1 || k == 2 ? 0.95 : 0.75);
  }
`
