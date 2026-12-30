import { ATLAS_H, ATLAS_W, BASE, CELL, FS, RADIUS } from './font'

/**
 * Un quadrilatère par glyphe, trois passes : fantôme (parties cachées par les bâtiments), halo, texte.
 *   aP  x, y, z de l'ancre du glyphe ; w = hauteur / avance pour un texte couché au sol, -1 pour un texte face à l'écran
 *   aQ  au sol : axe d'avance en mètres par cadratin, w = pente de l'italique ; à l'écran : décalage px, corps px, italique
 *   aG  glyphe, style, opacité, drapeaux (1 = sans halo)
 *   aC  couleur propre (style brut)
 */
export const LABEL_VERT = /* glsl */ `
attribute vec4 aP; attribute vec4 aQ; attribute vec4 aG; attribute vec4 aC;
uniform vec2 uView; uniform float uSnap; uniform vec2 uFog;
uniform vec3 uFill[16]; uniform float uHaloW[16];
varying vec2 vUv; varying vec4 vColor; flat varying float vHalo; flat varying float vHaloA;
const float CELL = ${CELL}.0; const float FS = ${FS}.0; const vec2 ATLAS = vec2(${ATLAS_W}.0, ${ATLAS_H}.0);
void main() {
  vec2 c = position.xy;
  float g = aG.x;
  float cols = ATLAS.x / CELL;
  vUv = (vec2(mod(g, cols), floor(g / cols)) + c) * CELL / ATLAS;
  vec2 em = vec2((c.x - 0.5) * CELL, c.y * CELL - ${BASE}.0) / FS;
  em.x += (em.y - 0.36) * aQ.w;
  int st = int(aG.y + 0.5);
  vColor = vec4(st == 15 ? pow(aC.rgb, vec3(2.2)) : uFill[st], aG.z / 255.0);
  vHalo = aG.w > 0.5 ? 0.0 : uHaloW[st];
  float depth;
  vHaloA = aP.w >= 0.0 ? 0.82 : 0.92;
  if (aP.w >= 0.0) {
    vec3 a = aQ.xyz;
    vec3 p = aP.xyz + a * em.x + vec3(a.z, 0.0, -a.x) * aP.w * em.y;
    vec4 mv = viewMatrix * vec4(p, 1.0);
    depth = -mv.z;
    // Rapproche la profondeur sans bouger le texte à l'écran : pas de papillotement avec le sol, et de loin
    // les toits ordinaires ne mangent plus de lettres
    mv.xyz *= 1.0 - min(0.5, (2.5 + depth * 0.006 + max(0.0, depth - 1200.0) * 0.022) / max(1.0, depth));
    gl_Position = projectionMatrix * mv;
    vColor.a *= 1.0 - 0.8 * smoothstep(uFog.x, uFog.y, depth);
  } else {
    vec4 q = projectionMatrix * viewMatrix * vec4(aP.xyz, 1.0);
    depth = q.w;
    vec2 px = (q.xy / q.w * 0.5 + 0.5) * uView;
    px = mix(px, floor(px + 0.5), uSnap);
    px += aQ.xy + em * aQ.z;
    gl_Position = vec4(px / uView * 2.0 - 1.0, -0.9999, 1.0);
    vColor.a *= 1.0 - 0.45 * smoothstep(uFog.x, uFog.y, depth);
  }
}`

export const LABEL_FRAG = /* glsl */ `
uniform sampler2D uAtlas; uniform vec3 uHalo; uniform float uHaloK; uniform float uPass; uniform float uDpr;
varying vec2 vUv; varying vec4 vColor; flat varying float vHalo; flat varying float vHaloA;
void main() {
  // distance au contour en px de l'atlas, puis en px de l'écran
  float d = (texture2D(uAtlas, vUv).r - 0.5) * ${(2 * RADIUS).toFixed(1)};
  vec2 t = vUv * vec2(${ATLAS_W}.0, ${ATLAS_H}.0);
  float k = 0.5 * (length(dFdx(t)) + length(dFdy(t)));
  float s = d / max(k, 1e-4);
  float a = vColor.a;
  vec3 col = vColor.rgb;
  if (uPass < 0.5) {
    if (vHalo <= 0.0) discard;
    float w = min(vHalo * uDpr, ${(RADIUS - 1).toFixed(1)} / max(k, 1e-4));
    a *= vHaloA * smoothstep(-w - 0.6, -w * 0.3, s);
    col = uHalo * uHaloK;
  } else {
    a *= clamp(s + 0.5, 0.0, 1.0) * (uPass > 1.5 ? 0.14 : 1.0);
  }
  if (a < 0.004) discard;
  gl_FragColor = vec4(col, a);
  #include <colorspace_fragment>
}`
