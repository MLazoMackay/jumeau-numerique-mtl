/**
 * Corps du fragment shader, inséré après le calcul de la normale. Doit écrire `diffuseColor.rgb` ; peut ajouter à
 * `totalEmissiveRadiance`. Disponibles : vClass, vWorld (m, repère three.js), uGround[32], uRoof[8], uWall[8], uLamps,
 * uDistance, uSunDir, uSunColor, uSky, uTime, hash21(vec2), vSeed (0 à 255), vH (m au-dessus du sol).
 *
 * Fenêtres : la grille suit un seul axe du monde (le plus parallèle au mur) et la hauteur. Projeter sur la tangente
 * multiplierait le bruit de la normale (dérivées écran) par des coordonnées de plusieurs kilomètres : les fenêtres trembleraient.
 * La nuit, la maille double chaque fois qu'elle devient trop petite à l'écran, en fondu : les points de lumière restent
 * rares et nets à toute distance, sans scintiller puisque la grille est fixée au monde.
 */
export const BUILDING_FRAG = /* glsl */ `
  int k = int(vClass + 0.5);
  vec3 wn = inverseTransformDirection(normal, viewMatrix);
  float isRoof = smoothstep(0.25, 0.45, wn.y);
  float seed = vSeed / 255.0;
  float tone = 0.975 + 0.05 * seed;
  vec3 wall = uWall[k] * tone;
  // contact doux avec le sol, puis très léger éclaircissement vers le haut des tours
  wall *= (1.0 - 0.14 * exp(-0.26 * vH)) * (0.985 + 0.04 * smoothstep(0.0, 120.0, vH));
  // Vue très lointaine : un mur fait moins d'un pixel. On rapproche son ton et son ombrage de ceux du toit, sinon les
  // quartiers bas deviennent un semis de points sombres. Les tours gardent leur relief.
  float far = smoothstep(9000.0, 20000.0, uDistance) * (1.0 - smoothstep(25.0, 70.0, vH));
  if (far > 0.0) {
    wall = mix(wall, uRoof[k] * tone, 0.5 * far);
    normal = normalize(mix(normal, (viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz, 0.65 * far));
  }
  vec2 cell = vec2(abs(wn.x) > abs(wn.z) ? vWorld.z : vWorld.x, vH) / vec2(2.7, 3.4);
  vec2 fw = fwidth(cell);
  float px = max(fw.x, fw.y);
  if (isRoof < 0.5) {
    // de jour : à peine un rythme de fenêtres, de près seulement
    float day = (1.0 - smoothstep(0.10, 0.24, px)) * (1.0 - uLamps);
    if (day > 0.0) {
      vec2 f = abs(fract(cell) - vec2(0.5, 0.54));
      vec2 w = smoothstep(vec2(0.30, 0.26) + fw, vec2(0.30, 0.26) - fw, f);
      wall *= 1.0 - 0.05 * w.x * w.y * day * step(0.8, vH);
    }
    if (uLamps > 0.01) {
      float busy = k == 1 || k == 2 ? 0.27 : mix(0.06, 0.19, fract(seed * 7.3));
      // les fenêtres s'allument peu à peu au crépuscule, et en dernier sur les façades encore au soleil
      busy *= 0.15 + 0.85 * smoothstep(0.2, 0.85, uLamps);
      busy *= 1.0 - 0.9 * smoothstep(0.05, 0.4, dot(wn, uSunDir)) * (1.0 - smoothstep(0.4, 0.8, uLamps));
      float level = clamp(log2(max(px, 1e-4) / 0.24), 0.0, 4.0);
      float base = min(floor(level), 3.0);
      float t = smoothstep(0.15, 0.85, level - base);
      float lit = 0.0;
      float tint = 0.0;
      for (int i = 0; i < 2; i++) {
        float n = base + float(i);
        float s = exp2(n);
        vec2 id = floor(cell / s);
        vec2 f = abs(fract(cell / s) - vec2(0.5, 0.54));
        vec2 e = fw / s;
        vec2 half_ = n < 0.5 ? vec2(0.29, 0.25) : vec2(0.20, 0.20);
        vec2 w = smoothstep(half_ + e, half_ - e, f);
        // des étages plus occupés que d'autres
        float r = hash21(id + vSeed * 7.31 + n * 19.7);
        float on = step(r, busy * (0.45 + 1.1 * hash21(vec2(id.y + n * 5.1, vSeed))));
        float a = (i == 0 ? 1.0 - t : t) * on * w.x * w.y * (0.55 + 0.75 * fract(r * 37.0)) * (1.0 - 0.13 * n);
        lit += a;
        tint += a * fract(r * 91.0);
      }
      tint = lit > 0.0 ? tint / lit : 0.3;
      lit *= smoothstep(0.4, 1.4, vH) * (1.0 - smoothstep(3.2, 4.0, level));
      vec3 glow = mix(vec3(1.0, 0.62, 0.28), vec3(1.0, 0.86, 0.62), tint) * lit;
      // vitrines des rues commerçantes, puis reflet des lampadaires au pied des murs
      glow += vec3(1.0, 0.68, 0.36) * (k == 1 ? 0.22 * (1.0 - smoothstep(2.4, 4.2, vH)) : 0.0);
      glow += vec3(1.0, 0.62, 0.30) * (0.030 * exp(-0.45 * vH) + busy * 0.05);
      totalEmissiveRadiance += glow * uLamps;
    }
  }
  diffuseColor.rgb = mix(wall, uRoof[k] * tone, isRoof);
`
