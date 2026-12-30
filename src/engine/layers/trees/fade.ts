/**
 * Densité selon la distance. D = distance à la caméra / engine.detail. Les tuiles changent de niveau à D = 2400
 * (LOD 0 vers 1), 4800 (1 vers 2) et 9600 (2 vers 3) : les seuils ci-dessous rendent ces passages invisibles.
 */
/** part des arbres présente au LOD 1 : F1 de pipeline/trees.py */
export const KEEP1 = 0.4
/** largeur du fondu en rang : un arbre grandit ou rapetisse sur ce dixième au lieu d'apparaître d'un coup */
const W = 0.1
const mix = (a: number, b: number, x: number) => a + (b - a) * Math.min(1, Math.max(0, x))

/** Part des arbres gardée à la distance D. */
export function keepTrees(D: number) {
  return D < 2300 ? mix(1, KEEP1 / (1 + W), (D - 700) / 1600) : mix(KEEP1 / (1 + W), 0.2, (D - 2300) / 2300)
}
/** Part des massifs gardée à la distance D. */
export function keepClumps(D: number) {
  return mix(1, 0.45, (D - 16000) / 30000)
}
/** Échelle de l'instance de rang r (0 à 1) quand la part k est gardée. Miroir de `shown` dans le shader. */
export const shown = (k: number, r: number) => Math.min(1, Math.max(0, (k * (1 + W) - r) / W))
/** Nombre d'instances à dessiner pour une tuile de n rangs couvrant [0, span] : les suivantes ont une échelle nulle. */
export const drawn = (n: number, k: number, span: number) => Math.min(n, Math.ceil((n * k * (1 + W)) / span + 1))

export const FADE_GLSL = /* glsl */ `
  float ramp(float a, float b, float x){ return mix(a, b, clamp(x, 0.0, 1.0)); }
  float keepTrees(float D){ return D < 2300.0 ? ramp(1.0, ${(KEEP1 / (1 + W)).toFixed(5)}, (D - 700.0) / 1600.0) : ramp(${(KEEP1 / (1 + W)).toFixed(5)}, 0.2, (D - 2300.0) / 2300.0); }
  float keepClumps(float D){ return ramp(1.0, 0.45, (D - 16000.0) / 30000.0); }
  float shown(float k, float r){ return clamp((k * ${(1 + W).toFixed(2)} - r) / ${W.toFixed(2)}, 0.0, 1.0); }`
