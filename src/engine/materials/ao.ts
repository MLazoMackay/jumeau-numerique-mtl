/** Branche l'occlusion ambiante (voir lighting/AmbientOcclusion.ts) dans un MeshLambertMaterial. À appeler après `Object.assign(s.uniforms, shared)`. */
export function withAO(s: { fragmentShader: string }) {
  s.fragmentShader = s.fragmentShader
    .replace('#include <common>', '#include <common>\nuniform sampler2D uAO; uniform float uAOOn; uniform vec2 uView;')
    .replace('#include <aomap_fragment>', `#include <aomap_fragment>
      if (uAOOn > 0.5) {
        float creux = texture(uAO, gl_FragCoord.xy / uView).r;
        reflectedLight.indirectDiffuse *= creux;
        reflectedLight.directDiffuse *= mix(1.0, creux, 0.4);
      }`)
}
