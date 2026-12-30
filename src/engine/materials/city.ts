import * as THREE from 'three'
import { BUILDING_FRAG } from '../layers/buildings/shader'
import { GROUND_FRAG } from '../layers/ground/shader'
import { shared } from '../lighting/Lighting'
import { withAO } from './ao'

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
    withAO(s)
  }
  m.customProgramCacheKey = () => `city-${kind}`
  cache.set(kind, m)
  return m
}
