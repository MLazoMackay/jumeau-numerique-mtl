/**
 * Corps du fragment shader du sol, inséré après le calcul de la normale. Partagé par la couche `ground` et par tout objet qui
 * emploie cityMaterial('ground') (tabliers de pont). Écrit `diffuseColor.rgb`, corrige `normal`, ajoute à `totalEmissiveRadiance`.
 * Disponibles : vClass, vWorld (m, repère three.js), uGround[32], uLamps, uDistance, uSunDir, uSunColor, uSky, uTime, hash21(vec2).
 * GROUND_RELIEF (couche `ground` seulement) : uRelief, normales du terrain lissé, voir material.ts.
 */
export const GROUND_FRAG = /* glsl */ `
  int k = int(vClass + 0.5);
  vec3 tone = uGround[k];
  float px = length(dFdx(vWorld.xz)) + 1e-4;            // largeur d'un pixel au sol (m)
  vec3 eye = normalize(vViewPosition);                   // vers la caméra, repère caméra
  vec3 upV = normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz);

  // Relief : la normale vient du terrain lissé, jamais des triangles. Les murs de rive gardent la leur.
  vec3 facet = (vec4(normal, 0.0) * viewMatrix).xyz;
  bool wallFace = abs(facet.y) < 0.35;
  #ifdef GROUND_RELIEF
    vec2 slope = texture2D(uRelief, (vWorld.xz - uReliefBox.xy) * uReliefBox.zw).xy;
    normal = normalize((viewMatrix * vec4(normalize(vec3(slope.x, 1.0, slope.y)), 0.0)).xyz);
  #else
    normal = wallFace ? normal : upV;
  #endif
  // Soleil bas : un sol plat ne recevrait presque rien. On l'incline un peu vers la lumière ; les ombres gardent leur contraste.
  normal = normalize(normal + (viewMatrix * vec4(uSunDir, 0.0)).xyz * 0.32 * (1.0 - smoothstep(0.12, 0.5, uSunDir.y)));

  // Au loin, les détails se fondent dans l'îlot plutôt que de scintiller.
  if (k == 20) tone = mix(tone, uGround[8], smoothstep(0.12, 0.7, px));
  else if (k == 9) tone = mix(tone, uGround[1], 0.75 * smoothstep(3.0, 11.0, px));
  else if (k == 10 || k == 25) tone = mix(tone, uGround[1], 0.8 * smoothstep(1.2, 5.0, px));
  else if (k == 11) tone = mix(tone, uGround[1], smoothstep(0.8, 3.0, px));
  else if (k == 14) tone = mix(tone, uGround[18], 0.65 * smoothstep(5.0, 25.0, px));
  else if (k == 12 || k == 13) tone = mix(tone, uGround[3], 0.6 * smoothstep(1.0, 5.0, px));

  if (k == 3 || k == 4 || k == 5 || k == 23 || k == 24) {
    // Verdure : larges plages de ton, sans grain
    vec2 w = vWorld.xz;
    float big = sin(w.x * 0.0131 + 1.7 * sin(w.y * 0.0087)) * sin(w.y * 0.0117 + 1.3 * sin(w.x * 0.0069));
    float mid = sin(w.x * 0.061 + 2.1 * sin(w.y * 0.043)) * sin(w.y * 0.057 + 1.9 * sin(w.x * 0.039));
    tone *= 1.0 + 0.028 * big + 0.018 * mid * (1.0 - smoothstep(2.0, 8.0, px));
  }

  if (k == 6) {
    // Eau : quatre ondes de directions quelconques, déformées par une cinquième très longue pour casser toute répétition.
    // Chacune s'efface avant de passer sous le pixel : jamais de scintillement ni de moiré.
    vec2 w = vWorld.xz;
    float t = uTime;
    vec2 q = w + 9.0 * vec2(sin(w.y * 0.023 + t * 0.10), sin(w.x * 0.019 - t * 0.08)) + 2.0 * vec2(sin(w.y * 0.11), sin(w.x * 0.13));
    vec4 a = vec4(dot(q, vec2(0.140, 0.052)), dot(q, vec2(-0.170, 0.260)), dot(q, vec2(0.330, -0.410)), dot(q, vec2(0.620, 0.560)));
    vec4 c4 = cos(a + t * vec4(0.55, 0.75, 0.95, 1.25)) * (1.0 - smoothstep(vec4(3.0, 1.8, 1.0, 0.6), vec4(11.0, 5.5, 3.2, 2.0), vec4(px)));
    vec2 n = 0.011 * c4.x * vec2(0.94, 0.35) + 0.012 * c4.y * vec2(-0.55, 0.84) + 0.012 * c4.z * vec2(0.63, -0.78) + 0.012 * c4.w * vec2(0.74, 0.67);
    vec3 nW = normalize(vec3(-n.x, 1.0, -n.y));
    vec3 nV = normalize((viewMatrix * vec4(nW, 0.0)).xyz);
    float c = clamp(dot(nV, eye), 0.0, 1.0);
    float fres = 0.02 + 0.98 * pow(1.0 - c, 5.0);
    vec3 r = reflect(-eye, nV);
    vec3 rW = (vec4(r, 0.0) * viewMatrix).xyz;
    // Le reflet va de l'horizon (rasant) au zénith
    vec3 mirror = mix(fogColor, uSky, smoothstep(0.0, 0.55, rW.y));
    float current = sin(w.x * 0.0061 + 1.9 * sin(w.y * 0.0037)) * sin(w.y * 0.0049 - 1.4 * sin(w.x * 0.0029));
    tone *= 1.0 + 0.020 * current * (1.0 - smoothstep(6.0, 24.0, px)) + 0.8 * dot(n, vec2(0.6, -0.5));
    float mirrorK = clamp(fres * 0.75, 0.0, 0.6);
    tone *= 1.0 - mirrorK;
    totalEmissiveRadiance += mirror * mirrorK;
    // Éclat du soleil : large, étiré, plus présent quand le soleil est bas
    float s = max(0.0, dot(normalize(rW + vec3(0.0, 0.06, 0.0)), uSunDir));
    float low = 1.0 - smoothstep(0.15, 0.75, uSunDir.y);
    totalEmissiveRadiance += uSunColor * (pow(s, 260.0) * 0.55 + pow(s, 28.0) * 0.10 * low) * (1.0 - 0.8 * uLamps);
    normal = upV;
  } else if (uLamps > 0.01 && (k >= 7 && k <= 11 || k == 15 || k == 20 || k == 25)) {
    // Éclairage public : nappes ambrées alignées sur la trame des rues (axe à 30 degrés), qui se fondent en une lueur au loin
    vec2 g = mat2(0.866, 0.5, -0.5, 0.866) * vWorld.xz / 34.0;
    vec2 cell = fract(g) - 0.5;
    float glow = mix(exp(-4.5 * dot(cell, cell)), 0.62, 0.35 + 0.65 * smoothstep(1.2, 5.0, px));
    float amount = k <= 8 || k == 20 ? 1.0 : k == 9 ? 0.72 : k == 11 ? 0.30 : 0.22;
    totalEmissiveRadiance += vec3(1.0, 0.56, 0.22) * uLamps * uLamps * amount * (0.02 + 0.13 * glow);
  }
  diffuseColor.rgb = tone;
`
