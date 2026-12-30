import * as THREE from 'three'
import { shared } from '../../lighting/Lighting'
import { FADE_GLSL } from './fade'

/** Uniformes propres aux arbres, écrits une fois par image par la couche. */
export const treeUniforms = {
  uEye: { value: new THREE.Vector3() },
  uDetail: { value: 1 },
  uDensity: { value: 1 },
  /** en deçà de ce rayon (m), les arbres du LOD 0 sont dessinés par le bassin de près */
  uNear: { value: 0 },
  uWind: { value: 1 },
}

/** Instances : iP = position au sol (quantifiée ou en mètres) et graine ; iA = hauteur, diamètre, drapeaux, rang (0 à 255). */
const VERT = /* glsl */ `
  in vec3 aCone; in vec3 aConeN; in float aPart; in vec4 iP; in vec4 iA;
  uniform vec3 uEye; uniform float uDetail; uniform float uDensity; uniform float uNear; uniform float uWind; uniform float uTime;
  uniform vec3 uTree[3]; uniform vec3 uSunColor; uniform float uLamps;
  ${FADE_GLSL}
  // Écrit la position locale (repère quantifié de la tuile), la normale et la couleur
  void tree(out vec3 p, out vec3 n, out vec3 c) {
    vec3 S = vec3(modelMatrix[0][0], modelMatrix[1][1], modelMatrix[2][2]);
    vec3 foot = (modelMatrix * vec4(iP.xyz, 1.0)).xyz;
    float dist = distance(uEye, foot);
    float D = dist / uDetail;
    float seed = fract(iP.w * 0.6180339 + 0.5);
    float seed2 = fract(iP.w * 0.7548776 + 0.25);
    int flags = int(iA.z + 0.5);
    int type = flags & 3;
    float rank = iA.w / 255.0;
    float h = iA.x * 0.2;
    float r = iA.y * 0.1;
    float size; vec3 q; vec3 nn; float g;
    bool cone = type == 1;
    if (aPart > 1.5) {
      // Massif : relais des arbres au loin
      float k = keepClumps(D);
      size = shown(k * uDensity, rank) * ((flags & 128) != 0 ? 1.0 : smoothstep(2900.0, 4100.0, D));
      r *= 2.5 * pow(k, -0.42);
      vec3 e = vec3(r, h, r);
      q = position * e;
      // Modelé de plus en plus plat au loin : la canopée devient une nappe douce au lieu d'une suite de bosses
      float soft = smoothstep(4500.0, 11000.0, D);
      nn = mix(normalize(normal / e), vec3(0.0, 1.0, 0.0), 0.4 + 0.35 * soft);
      g = mix(0.38 + 0.44 * position.y, 0.62, 0.6 * soft);
    } else {
      float k = keepTrees(D);
      size = shown(k * uDensity, rank) * (1.0 - smoothstep(3500.0, 4700.0, D));
      r *= pow(k, -0.4);
      #ifdef TREE_DEPTH
        r *= 0.93;
      #elif defined(TREE_NEAR)
        if (dist >= uNear) size = 0.0;
      #else
        if ((flags & 64) != 0 && dist < uNear) size = 0.0;
      #endif
      float ch = cone ? h * 0.93 : type == 2 ? h * 0.88 : clamp(r * 3.3, h * 0.5, h * 0.82);
      if (type == 2) r = min(r, h * 0.21);
      if (cone) r = min(r, h * 0.33);
      float foot0 = h - ch;
      if (aPart > 0.5) {
        float w = clamp(0.018 * h + 0.03 * r, 0.09, 0.55);
        q = vec3(position.x * w, position.y * (foot0 + ch * 0.25), position.z * w);
        nn = normal; g = 0.0;
      } else {
        vec3 u = cone ? aCone : position;
        q = vec3(u.x * r, foot0 + u.y * ch, u.z * r);
        nn = (cone ? aConeN : normal) / vec3(r, ch * 0.5, r);
        g = 0.5 * u.y + 0.5 * (0.5 + 0.5 * normalize(nn).y);
      }
      #ifdef TREE_NEAR
        float sw = uWind * q.y * q.y / max(h, 1.0) * 0.011;
        q.x += sw * sin(uTime * 1.1 + seed * 6.28 + foot.x * 0.03);
        q.z += sw * cos(uTime * 0.87 + seed2 * 6.28 + foot.z * 0.03);
      #endif
    }
    float a = seed * 6.2831853;
    mat2 R = mat2(cos(a), sin(a), -sin(a), cos(a));
    q.xz = R * q.xz; nn.xz = R * nn.xz;
    p = iP.xyz + q * size / S;
    n = normalize(nn);
    // Dégradé vertical doux : clair à la cime, sombre dessous, légère variation d'un arbre à l'autre
    vec3 lo = mix(uTree[2], vec3(dot(uTree[2], vec3(0.3, 0.6, 0.1))), 0.12) * 1.12; vec3 mi = uTree[1]; vec3 hi = uTree[0];
    if (cone) { lo = mix(uTree[2], uTree[2] * vec3(0.78, 0.92, 0.95), 0.8); mi = mix(uTree[2], uTree[1], 0.45); hi = uTree[1]; }
    c = g < 0.5 ? mix(lo, mi, smoothstep(0.05, 0.5, g)) : mix(mi, hi, smoothstep(0.5, 1.0, g));
    c *= mix(vec3(0.93, 0.95, 0.95), vec3(1.05, 1.03, 0.97), seed2);
    // Le feuillage garde une part de son vert sous un soleil très chaud ou très froid
    c *= mix(vec3(1.0), dot(uSunColor, vec3(0.3, 0.6, 0.1)) / max(uSunColor, vec3(0.05)), 0.22);
    // La nuit : un peu plus de présence, et la lueur des lampadaires sous les arbres publics
    c *= 1.0 + 0.35 * uLamps;
    if (aPart < 1.5 && (flags & 12) == 0) c += uLamps * vec3(1.0, 0.62, 0.3) * 0.13 * (1.0 - smoothstep(0.0, 0.55, g));
    if (aPart > 0.5 && aPart < 1.5) c = dot(uTree[2], vec3(0.3, 0.6, 0.1)) * vec3(1.08, 0.98, 0.84);
  }`

const cache = new Map<string, THREE.Material>()

/** Matériau d'affichage : Lambert à normales lisses, ombres reçues, brume. `near` ajoute le vent et ignore le bassin. */
export function treeMaterial(near: boolean) {
  const key = near ? 'near' : 'tile'
  let m = cache.get(key) as THREE.MeshLambertMaterial | undefined
  if (m) return m
  m = new THREE.MeshLambertMaterial({ color: 0xffffff })
  if (near) m.defines = { TREE_NEAR: '' }
  m.onBeforeCompile = (s) => {
    Object.assign(s.uniforms, shared, treeUniforms)
    s.vertexShader = s.vertexShader
      .replace('#include <common>', `#include <common>\n${VERT}\nout vec3 vTree;`)
      .replace('#include <beginnormal_vertex>', `vec3 treeP; vec3 treeN; tree(treeP, treeN, vTree);
        // normalMatrix contient l'échelle anisotrope de la tuile : on la compense
        vec3 objectNormal = treeN * vec3(modelMatrix[0][0], modelMatrix[1][1], modelMatrix[2][2]);`)
      .replace('#include <begin_vertex>', 'vec3 transformed = treeP;')
    s.fragmentShader = s.fragmentShader
      .replace('#include <common>', '#include <common>\nin vec3 vTree;')
      .replace('#include <color_fragment>', 'diffuseColor.rgb = vTree;')
  }
  m.customProgramCacheKey = () => `tree-${key}`
  cache.set(key, m)
  return m
}

/** Ombres portées : même placement, houppier un peu rétréci pour éviter les taches sur l'arbre lui-même. */
export function treeDepthMaterial() {
  let m = cache.get('depth') as THREE.MeshDepthMaterial | undefined
  if (m) return m
  m = new THREE.MeshDepthMaterial()
  m.defines = { TREE_DEPTH: '' }
  m.onBeforeCompile = (s) => {
    Object.assign(s.uniforms, shared, treeUniforms)
    s.vertexShader = s.vertexShader
      .replace('#include <common>', `#include <common>\n${VERT}`)
      .replace('#include <begin_vertex>', 'vec3 transformed; vec3 treeN; vec3 treeC; tree(transformed, treeN, treeC);')
  }
  m.customProgramCacheKey = () => 'tree-depth'
  cache.set('depth', m)
  return m
}
