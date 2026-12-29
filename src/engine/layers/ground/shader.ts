/**
 * Corps du fragment shader, inséré après le calcul de la normale. Doit écrire `diffuseColor.rgb` ; peut ajouter à
 * `totalEmissiveRadiance`. Disponibles : vClass, vWorld (m, repère three.js), uGround[32], uRoof[8], uWall[8], uLamps,
 * uDistance, uSunDir, uSunColor, uSky, uTime, hash21(vec2).
 */
export const GROUND_FRAG = /* glsl */ `
  int k = int(vClass + 0.5);
  diffuseColor.rgb = uGround[k];
`
