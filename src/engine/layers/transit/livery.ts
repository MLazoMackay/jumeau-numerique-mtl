import * as THREE from 'three'
import { shared } from '../../lighting/Lighting'
import { PART } from './geometry'
import { BIAS } from './lines'

/**
 * Livrées peintes par le nuanceur, en mètres dans le repère de la voiture : nettes à toute distance, sans texture.
 * Relevées sur les photos de REFERENCES.md. Chaque livrée écrit : c (couleur), glass (vitre), lit (vitre éclairée le soir),
 * glow (lumière propre). Disponibles : p (m), n (normale), zf (distance à l'avant), zr (à l'arrière), X = |x|, S = (zf, y),
 * F = (x, y), face / tail / side / roof (0 à 1), v (variante), head (1 phares, -1 feux arrière), line (couleur de ligne).
 */
export type Livery = 'bus' | 'azur' | 'mr73' | 'rem' | 'coach' | 'cab' | 'loco'

const col = (hex: string) => {
  const c = new THREE.Color(hex)
  return `vec3(${c.r.toFixed(4)}, ${c.g.toFixed(4)}, ${c.b.toFixed(4)})`
}
const AMBER = 'vec3(1.0, 0.55, 0.12)'
const DARK = col('#23282E')

const BUS_LIVERY = /* glsl */ `
  vec3 blue = ${col('#1F8FDB')}; vec3 white = ${col('#F2F4F6')};
  float rightDoor = step(p.x, 0.0);
  c = white;
  float glazed = rb(S, vec2(0.5 * len - 0.05, 1.93), vec2(0.5 * len - 0.95, 0.655), 0.1);
  if (v < 1.5) {
    if (v < 0.5) {
      // Nouvelle livrée : nez bleu coupé en diagonale, trois pétales à l'arrière
      float edge = y > 1.3 ? 1.54 + (y - 1.3) * 2.04 : 1.54 + (y - 1.3) * 1.25;
      c = mix(c, blue, on(zf - edge) * (1.0 - roof));
      c = mix(c, blue, roof * on(zf - 4.8 + 2.6 * smoothstep(1.05, 0.2, X)));
    } else {
      // Ancienne livrée : bande bleue sous les fenêtres, qui fait le tour par l'avant
      c = mix(c, ${col('#2F7FC1')}, on(rb(vec2(0.0, y), vec2(0.0, 1.0), vec2(9.0, 0.24), 0.0)) * (1.0 - roof) * (1.0 - tail));
    }
  } else {
    // Couronnes : caisse claire, bande et arrière à la couleur du transporteur
    if (v > 3.5) c = ${col('#C6CACD')};
    c = mix(c, line, max(on(zr - (3.4 + (y - 1.0) * 0.9)), on(abs(y - 0.98) - 0.17)) * (1.0 - roof));
    c = mix(c, line, roof * on(zr - 2.6));
  }
  float g = on(glazed) * side;
  // portes à droite
  float doors = min(rb(S, vec2(1.0, 1.55), vec2(0.6, 1.08), 0.06), min(rb(S, vec2(7.55, 1.55), vec2(0.6, 1.08), 0.06), len > 15.0 ? rb(S, vec2(14.0, 1.55), vec2(0.6, 1.08), 0.06) : 9.0));
  g = max(g, on(doors) * side * rightDoor);
  float frame = min(abs(fract((zf - 0.35) / 1.45) - 0.5) * 1.45, 9.0);
  float pillar = max(on(0.655 - frame), on(1.31 - y)) * g;
  glass = g * (1.0 - 0.75 * pillar);
  c = mix(c, vec3(0.02), g);
  lit = g * (1.0 - 0.9 * pillar);
  if (v < 0.5) {
    vec2 q = vec2(zr, y);
    float b = min(cap(q, vec2(3.51, 1.91), vec2(2.2, 2.47), 0.56, 0.45), cap(q, vec2(3.51, 1.91), vec2(2.2, 1.33), 0.56, 0.47));
    q.x += 1.02;
    float w = min(cap(q, vec2(3.51, 1.91), vec2(2.2, 2.47), 0.56, 0.45), cap(q, vec2(3.51, 1.91), vec2(2.2, 1.33), 0.56, 0.47));
    float back = on(zr - 1.0) * side;
    c = mix(c, white, back);
    float B = on(b) * side;
    float W = on(w) * side;
    c = mix(c, blue, B);
    c = mix(c, ${col('#E8D41F')}, W);
    c = mix(c, ${col('#1B8A50')}, B * W);
    float cover = max(max(B, W), back);
    glass *= 1.0 - cover;
    lit *= 1.0 - cover;
  }
  // Jupe grise, passages de roue, pare-chocs
  c = mix(c, ${col('#8C8E91')}, on(y - 0.77) * side);
  float arch = min(length(S - vec2(2.88, 0.45)), len > 15.0 ? min(length(S - vec2(8.6, 0.45)), length(S - vec2(len - 3.1, 0.45))) : length(S - vec2(9.1, 0.45)));
  c = mix(c, ${DARK}, on(arch - 0.62) * side);
  if (face > 0.0) {
    if (v < 0.5) c = mix(c, white, face * on(rb(F, vec2(0.0, 0.98), vec2(0.74, 0.27), 0.05)));
    float wind = on(rb(F, vec2(0.0, 1.98), vec2(1.12, 0.68), 0.18)) * face;
    float sign = on(rb(F, vec2(0.0, 2.8), vec2(0.95, 0.13), 0.04)) * face;
    glass = max(glass * (1.0 - face), max(wind, sign));
    lit = lit * (1.0 - face) + wind * 0.12;
    glow += ${AMBER} * sign * on(rb(F, vec2(0.0, 2.8), vec2(0.72, 0.05), 0.02)) * 0.9;
    float lamp = on(length(vec2(X - 0.98, y - 0.95)) - 0.12) * face;
    c = mix(c, vec3(0.95), lamp);
    glow += vec3(1.0, 0.95, 0.85) * lamp * max(head, 0.0) * (0.35 + 2.0 * uLamps);
  }
  if (tail > 0.0) {
    c = mix(c, v < 1.5 ? white : line, tail);
    float w = on(rb(F, vec2(0.0, 2.2), vec2(0.72, 0.33), 0.08)) * tail;
    glass = max(glass * (1.0 - tail), w);
    lit = lit * (1.0 - tail) + w * 0.6;
    float lamp = on(min(length(vec2(X - 1.05, y - 1.72)), length(vec2(X - 1.05, y - 1.0))) - 0.12) * tail;
    c = mix(c, vec3(0.6, 0.03, 0.02), lamp);
    glow += vec3(1.0, 0.06, 0.03) * lamp * (0.25 + 1.2 * uLamps);
  }
  c = mix(c, ${DARK}, max(face, tail) * on(y - 0.62));
`

/** Rangée de portes et de fenêtres entre les portes, communes aux métros. */
const METRO_SIDE = (doors: number, pitch: number, half: string, wide: string) => /* glsl */ `
  float dz = p.z - clamp(floor(p.z / ${pitch.toFixed(2)} ${doors % 2 ? '+ 0.5' : ''}) ${doors % 2 ? '' : '+ 0.5'}, ${(-(doors - 1) / 2).toFixed(1)}, ${((doors - 1) / 2).toFixed(1)}) * ${pitch.toFixed(2)};
  float door = on(rb(vec2(dz, y), vec2(0.0, 1.82), vec2(${half}, 1.12), 0.08)) * side;
  float leaf = on(rb(vec2(abs(dz), y), vec2(0.5 * ${half}, 2.2), vec2(0.5 * ${half} - 0.1, 0.52), 0.08)) * side;
  float mid = 0.5 * ${pitch.toFixed(2)} - abs(dz);
  float win = on(rb(vec2(mid, y), vec2(0.0, 2.2), vec2(${wide}, 0.5), 0.12)) * side * step(abs(p.z), 0.5 * len - 0.35);
`

const AZUR_LIVERY = /* glsl */ `
  c = ${col('#C4CACF')};
  c = mix(c, ${col('#DDE1E5')}, roof);
  ${METRO_SIDE(3, 5.4, '0.68', '1.62')}
  c = mix(c, ${DARK}, on(rb(vec2(0.0, y), vec2(0.0, 2.25), vec2(9.0, 0.68), 0.0)) * side);
  c = mix(c, ${col('#1F7FD0')}, max(door, on(abs(y - 1.0) - 0.1) * side));
  glass = max(leaf, win);
  lit = glass;
  // climatisation et joints du toit
  c = mix(c, ${col('#AEB5BC')}, roof * on(rb(vec2(X, abs(p.z)), vec2(0.0, 4.6), vec2(0.62, 1.9), 0.1)));
  if (face > 0.0) {
    float f = face;
    float mask = on(rb(F, vec2(0.0, 2.36), vec2(1.02, 1.16), 0.34)) * f;
    c = mix(c, ${col('#C4CACF')}, f);
    c = mix(c, vec3(0.012), mask);
    float wind = on(rb(F, vec2(0.0, 2.42), vec2(0.9, 0.62), 0.16)) * f;
    glass = max(glass * (1.0 - f), wind);
    lit = lit * (1.0 - f) + wind * 0.05;
    glow += ${AMBER} * on(rb(F, vec2(0.0, 3.24), vec2(0.5, 0.05), 0.02)) * f * 0.8;
    float bar = on(rb(F, vec2(0.0, 1.5), vec2(0.42, 0.055), 0.05)) * f;
    glow += (head > 0.0 ? vec3(1.0) : vec3(1.0, 0.05, 0.03)) * bar * (0.8 + 1.4 * uLamps);
  }
`
const MR73_LIVERY = /* glsl */ `
  vec3 blue = ${col('#3C86C4')};
  c = mix(blue, ${col('#9DB6CB')}, roof);
  ${METRO_SIDE(4, 4.1, '0.62', '1.12')}
  c = mix(c, ${col('#F1F2EF')}, on(abs(y - 1.2) - 0.17) * side);
  c = mix(c, ${col('#2E6FA8')}, max(0.0, door - on(rb(vec2(dz, y), vec2(0.0, 1.82), vec2(0.56, 1.06), 0.08)) * side));
  glass = max(leaf, win);
  lit = glass;
  if (face > 0.0) {
    c = mix(c, blue, face);
    c = mix(c, ${col('#F1F2EF')}, on(rb(F, vec2(0.0, 1.52), vec2(0.8, 0.2), 0.04)) * face);
    c = mix(c, vec3(0.02), on(rb(vec2(X, y), vec2(0.99, 1.55), vec2(0.15, 0.24), 0.05)) * face);
    float wind = on(rb(F, vec2(0.0, 2.48), vec2(1.06, 0.66), 0.16)) * face;
    glass = max(glass * (1.0 - face), wind);
    lit = lit * (1.0 - face) + wind * 0.1;
    float lamp = on(min(length(vec2(X - 0.99, y - 1.66)), length(vec2(X - 0.99, y - 1.45))) - 0.085) * face;
    glow += (head > 0.0 ? vec3(1.0, 0.95, 0.85) : vec3(1.0, 0.05, 0.03)) * lamp * (0.8 + 1.6 * uLamps) * abs(head);
  }
`
const REM_LIVERY = /* glsl */ `
  vec3 green = ${col('#88A631')}; vec3 white = ${col('#F3F5F5')};
  green = mix(green, ${col('#9CC52B')}, 0.45);
  c = white;
  float cabEdge = zf - (0.95 + (y - 1.0) * 0.36);
  float band = on(abs(y - 2.12) - 0.9) * side;
  c = mix(c, vec3(0.018, 0.022, 0.024), band);
  float d = min(abs(zf - 2.76), min(abs(zf - 9.5), abs(zf - 16.2)));
  float w = min(min(abs(zf - 5.1), abs(zf - 7.1)), min(abs(zf - 11.8), abs(zf - 13.85)));
  float leaf = on(rb(vec2(abs(d), y), vec2(0.37, 2.05), vec2(0.28, 0.6), 0.05)) * side;
  float win = on(rb(vec2(w, y), vec2(0.0, 2.2), vec2(0.8, 0.44), 0.1)) * side;
  glass = max(leaf, win);
  lit = glass;
  c = mix(c, ${col('#D9DDDE')}, on(abs(d - 0.74) - 0.02) * side * (1.0 - band));
  c = mix(c, green, on(abs(y - 0.84) - 0.05) * side);
  float nose = on(cabEdge) * on(0.98 - y);
  c = mix(c, green, nose);
  glass *= 1.0 - nose;
  lit *= 1.0 - nose;
  if (face > 0.0) {
    float mask = on(rb(F, vec2(0.0, 2.2), vec2(0.98, 1.08), 0.26)) * face;
    c = mix(c, vec3(0.012), mask);
    float wind = on(rb(vec2(X, y), vec2(0.46, 2.12), vec2(0.4, 0.56), 0.08)) * face;
    glass = max(glass, wind);
    lit += wind * 0.22;
    glow += ${AMBER} * on(rb(F, vec2(0.0, 2.98), vec2(0.5, 0.06), 0.02)) * face * 0.9;
    float bars = on(abs(y - 1.33) - 0.09) * on(abs(X - 0.52) - 0.34) * step(0.45, fract((p.x + y * 0.5) * 7.0)) * face;
    glow += (head > 0.0 ? vec3(1.0) : vec3(1.0, 0.05, 0.03)) * bars * (0.6 + 1.6 * uLamps) * abs(head);
  }
`
const EXO_SIDE = /* glsl */ `
  float base = on(y - 0.78) * side;
  float up = on(rb(vec2(abs(fract(p.z / 1.42) - 0.5) * 1.42, y), vec2(0.0, 3.28), vec2(0.56, 0.3), 0.08)) * step(abs(p.z), 9.93) * side;
  float low = on(rb(vec2(abs(fract(p.z / 1.42) - 0.5) * 1.42, y), vec2(0.0, 1.62), vec2(0.56, 0.32), 0.08)) * step(abs(p.z), 5.67) * side;
  float ends = on(rb(vec2(abs(abs(p.z) - 10.1), y), vec2(0.55, 2.35), vec2(0.42, 0.34), 0.08)) * side;
  float door = on(rb(vec2(abs(p.z) - 7.4, y), vec2(0.0, 1.78), vec2(0.7, 1.05), 0.06)) * side;
  float leaf = on(rb(vec2(abs(abs(p.z) - 7.4), y), vec2(0.33, 2.05), vec2(0.23, 0.6), 0.05)) * side;
`
const COACH_LIVERY = /* glsl */ `
  c = mix(${col('#AEB2B6')}, ${col('#C3C7CA')}, roof);
  ${EXO_SIDE}
  // Grand U plein sur les deux étages, bleu ou menthe d'une voiture à l'autre
  float u = max(rb(vec2(p.z, y), vec2(0.0, 3.3), vec2(3.7, 2.45), 1.5), -rb(vec2(p.z, y), vec2(0.0, 3.9), vec2(1.65, 2.5), 0.8));
  if (v < 1.5) c = mix(c, v < 0.5 ? ${col('#5585DC')} : ${col('#B4E6D5')}, on(u) * side);
  c = mix(c, ${col('#7F858B')}, door);
  c = mix(c, ${DARK}, base);
  glass = max(max(up, low), max(ends, leaf));
  lit = glass;
`
const CAB_LIVERY = /* glsl */ `
  c = ${col('#C2C6C9')};
  ${EXO_SIDE}
  float keep = step(2.6, zf);
  c = mix(c, ${col('#7F858B')}, door);
  c = mix(c, ${DARK}, base);
  glass = max(max(up, low), max(ends, leaf)) * keep;
  lit = glass;
  if (face > 0.0) {
    c = mix(c, ${col('#C2C6C9')}, face);
    c = mix(c, ${DARK}, on(rb(F, vec2(0.0, 0.95), vec2(0.8, 0.45), 0.1)) * face);
    float wind = on(rb(F, vec2(0.0, 3.05), vec2(1.16, 0.78), 0.26)) * face;
    glass = max(glass * (1.0 - face), wind);
    lit = lit * (1.0 - face) + wind * 0.08;
    glow += ${AMBER} * on(rb(F, vec2(0.0, 3.62), vec2(0.42, 0.06), 0.02)) * face * 0.9;
    float lamp = on(min(length(vec2(X - 0.17, y - 2.05)), length(vec2(X - 1.0, y - 1.45))) - 0.12) * face;
    glow += (head > 0.0 ? vec3(1.0, 0.95, 0.85) : vec3(1.0, 0.05, 0.03)) * lamp * (0.8 + 1.6 * uLamps) * abs(head);
  }
`
const LOCO_LIVERY = /* glsl */ `
  c = mix(${col('#B4B8BB')}, ${col('#8E9499')}, roof);
  c = mix(c, ${col('#30363C')}, on(y - 1.35) * side);
  // cabine et persiennes
  c = mix(c, ${col('#30363C')}, on(zf - (1.5 + (y - 1.35) * 0.35)) * side);
  float grid = on(rb(S, vec2(12.4, 2.75), vec2(5.6, 0.75), 0.06)) * side;
  c = mix(c, c * 0.62, grid * (0.55 + 0.45 * smoothstep(0.35, 0.65, abs(fract(zf / 0.8) - 0.5) * 2.0)));
  glass = on(rb(S, vec2(2.95, 2.85), vec2(0.5, 0.42), 0.08)) * side;
  lit = glass * 0.5;
  if (face > 0.0) {
    c = mix(c, ${col('#30363C')}, face);
    c = mix(c, ${col('#B4B8BB')}, on(rb(F, vec2(0.0, 1.55), vec2(1.3, 0.3), 0.1)) * face);
    float wind = on(rb(vec2(X, y), vec2(0.58, 2.85), vec2(0.48, 0.45), 0.1)) * face;
    glass = max(glass, wind);
    lit += wind * 0.06;
    float lamp = on(min(length(vec2(X - 0.16, y - 3.62)), length(vec2(X - 0.92, y - 1.55))) - 0.13) * face;
    glow += (head > 0.0 ? vec3(1.0, 0.95, 0.85) : vec3(1.0, 0.05, 0.03)) * lamp * (0.8 + 1.6 * uLamps) * abs(head);
  }
`
const LIVERIES: Record<Livery, string> = { bus: BUS_LIVERY, azur: AZUR_LIVERY, mr73: MR73_LIVERY, rem: REM_LIVERY, coach: COACH_LIVERY, cab: CAB_LIVERY, loco: LOCO_LIVERY }

/** Uniformes propres aux véhicules, écrits une fois par image par la couche. */
export const vehicleUniforms = {
  /** teinte de l'ambiance appliquée aux couleurs de caisse (blanc en plein jour) */
  uTint: { value: new THREE.Color(1, 1, 1) },
  /** 1 de près ; réduit le seuil de simplification quand les modèles sont grossis */
  uGrow: { value: 1 },
  /** 0 de près, 1 à distance moyenne : toit à la couleur de la ligne */
  uBand: { value: 0 },
}

const HELPERS = /* glsl */ `
  float pxm;
  float on(float d) { return clamp(0.5 - d / pxm, 0.0, 1.0); }
  float rb(vec2 q, vec2 o, vec2 h, float r) { q = abs(q - o) - h + r; return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r; }
  float cap(vec2 q, vec2 a, vec2 b, float ra, float rb_) { vec2 d = b - a; float t = clamp(dot(q - a, d) / dot(d, d), 0.0, 1.0); return length(q - a - d * t) - mix(ra, rb_, t); }
`
const PAINT = (livery: Livery) => /* glsl */ `
  vec3 p = vP; vec3 n = normalize(vN);
  pxm = max(0.004, 0.75 * (length(dFdx(p)) + length(dFdy(p))));
  float y = p.y; float X = abs(p.x); float zf = vPart.y; float len = vPart.z; float zr = len - zf;
  vec2 S = vec2(zf, y); vec2 F = p.xy;
  float roof = smoothstep(0.72, 0.9, n.y);
  float face = smoothstep(0.45, 0.62, n.z); float tail = smoothstep(0.45, 0.62, -n.z);
  float side = (1.0 - roof) * (1.0 - face) * (1.0 - tail);
  float v = vInst.x; float head = vInst.y; vec3 line = vLine;
  vec3 c = vec3(0.8); float glass = 0.0; float lit = 0.0; vec3 glow = vec3(0.0);
  int part = int(vPart.x + 0.5);
  if (part == ${PART.body}) {
    ${LIVERIES[livery]}
    c *= 0.84 + 0.16 * smoothstep(0.3, 1.3, y);
  } else if (part == ${PART.wheel}) {
    c = ${DARK};
    if (X > 1.2) c = mix(c, ${col('#8C8E91')}, 0.5 * smoothstep(0.8, 1.0, abs(n.x)));
  } else c = part == ${PART.grey} ? ${col('#9AA1A6')} : part == ${PART.white} ? ${col('#EDEFF1')} : ${DARK};
  glass = clamp(glass, 0.0, 1.0); lit = clamp(lit, 0.0, 1.0);
  float gloss = pow(1.0 - clamp(dot(normal, normalize(vViewPosition)), 0.0, 1.0), 3.0);
  // Vu de loin, le détail se fond dans une teinte claire : une rame reste lisible au lieu de devenir une barre sombre
  float haze = smoothstep(0.12, 0.7, pxm / uGrow);
  c = mix(c, mix(vec3(0.030, 0.038, 0.048), uSky, 0.10 + 0.4 * gloss + 0.22 * haze), glass);
  c = mix(c, vec3(0.90, 0.92, 0.94), 0.38 * haze + 0.45 * uBand * (1.0 - glass * 0.6));
  // À distance moyenne, le toit prend la couleur de la ligne, bordé de blanc : l'annonce de la pastille des vues lointaines
  float band = uBand * smoothstep(0.55, 0.8, n.y) * (1.0 - smoothstep(0.68, 0.84, X));
  c = mix(c, line, band) * uTint;
  totalEmissiveRadiance += mix(vec3(0.55), line, band) * uBand * mix(0.28 * (1.0 - roof), 0.42, uLamps);
  // le soir, un intérieur chaud et inégal derrière les vitres
  totalEmissiveRadiance += vec3(1.0, 0.80, 0.52) * lit * uLamps * (0.72 + 0.2 * sin(zf * 2.3 + vInst.z)) + glow;
`

const cache = new Map<string, THREE.MeshLambertMaterial>()
/**
 * Matériau d'une livrée. `ghost` : 0 = véhicule en surface, opaque ; 1 = rame souterraine vue à travers le sol ;
 * 2 = la même, là où un bâtiment la cache.
 */
export function vehicleMaterial(livery: Livery, ghost: 0 | 1 | 2 = 0): THREE.MeshLambertMaterial {
  const key = `${livery}-${ghost}`
  const hit = cache.get(key)
  if (hit) return hit
  const m = new THREE.MeshLambertMaterial({ color: 0xffffff, transparent: ghost > 0, depthWrite: ghost < 2, depthFunc: ghost === 2 ? THREE.GreaterDepth : THREE.LessEqualDepth })
  m.onBeforeCompile = (s) => {
    Object.assign(s.uniforms, { uLamps: shared.uLamps, uSky: shared.uSky }, vehicleUniforms)
    s.vertexShader = s.vertexShader
      .replace('#include <common>', `#include <common>
        ${BIAS}
        in vec3 aPart; in vec4 aInst; in vec3 aLine;
        out vec3 vP; out vec3 vN; out vec3 vPart; flat out vec4 vInst; flat out vec3 vLine;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vP = position; vN = normal; vPart = aPart; vInst = aInst; vLine = pow(aLine, vec3(2.2));`)
      .replace('#include <project_vertex>', `#include <project_vertex>
float far_ = max(1.0, -mvPosition.z); mvPosition.xyz *= nearer(far_, ${ghost ? '1.4' : '0.0'}) - 0.0005; gl_Position = projectionMatrix * mvPosition;`)
    s.fragmentShader = s.fragmentShader
      .replace('#include <common>', `#include <common>
        in vec3 vP; in vec3 vN; in vec3 vPart; flat in vec4 vInst; flat in vec3 vLine;
        uniform float uLamps; uniform vec3 uSky; uniform vec3 uTint; uniform float uGrow; uniform float uBand;
        ${HELPERS}`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        ${PAINT(livery)}
        ${ghost ? 'c = mix(c, line * mix(vec3(1.0), uTint, 0.5), (0.05 + 0.45 * gloss) * (1.0 - uBand)); totalEmissiveRadiance += line * (0.03 + 0.2 * gloss + 0.10 * uLamps) * (1.0 - uBand) + c * 0.18;' : ''}
        ${ghost === 2 ? 'if (part != 0) discard;' : ''}
        diffuseColor = vec4(c, ${ghost === 2 ? '(0.44 + 0.46 * uBand) * vInst.w' : ghost ? '0.94 * vInst.w' : '1.0'});`)
  }
  m.customProgramCacheKey = () => `vehicule-${key}`
  cache.set(key, m)
  return m
}
export function disposeVehicleMaterials() {
  for (const m of cache.values()) m.dispose()
  cache.clear()
}
