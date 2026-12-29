/**
 * Corps du fragment shader, inséré après le calcul de la normale. Doit écrire `diffuseColor.rgb` ; peut ajouter à
 * `totalEmissiveRadiance`. Disponibles : vClass, vWorld (m, repère three.js), uGround[32], uRoof[8], uWall[8], uLamps,
 * uDistance, uSunDir, uSunColor, uSky, uTime, hash21(vec2), vSeed (0 à 255), vH (m au-dessus du sol).
 */
export const BUILDING_FRAG = /* glsl */ `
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
