import * as THREE from 'three'
import { shared } from './Lighting'

/** Dôme de ciel : dégradé horizon vers zénith, halo autour du soleil et étoiles discrètes la nuit. Suit la caméra. */
export class Sky extends THREE.Mesh<THREE.SphereGeometry, THREE.ShaderMaterial> {
  constructor() {
    super(
      new THREE.SphereGeometry(1, 48, 24),
      new THREE.ShaderMaterial({
        side: THREE.BackSide,
        depthWrite: false,
        fog: false,
        uniforms: { uSky: shared.uSky, uHorizon: shared.uHorizon, uSunColor: shared.uSunColor, uSunDir: shared.uSunDir, uLamps: shared.uLamps },
        vertexShader: /* glsl */ `
          varying vec3 vDir;
          void main() {
            vDir = position;
            gl_Position = projectionMatrix * vec4(mat3(viewMatrix) * position * 100.0, 1.0);
            gl_Position.z = gl_Position.w * 0.99999;
          }`,
        fragmentShader: /* glsl */ `
          varying vec3 vDir;
          uniform vec3 uSky, uHorizon, uSunColor, uSunDir;
          uniform float uLamps;
          float h31(vec3 p) { p = fract(p * 0.1031); p += dot(p, p.zyx + 31.32); return fract((p.x + p.y) * p.z); }
          void main() {
            vec3 d = normalize(vDir);
            float up = max(d.y, 0.0);
            vec3 c = mix(uHorizon, uSky, 1.0 - pow(1.0 - up, 3.2));
            float s = max(dot(d, uSunDir), 0.0);
            float low = 1.0 - smoothstep(0.1, 0.6, uSunDir.y);
            c += uSunColor * (pow(s, 6.0) * 0.16 * low + pow(s, 48.0) * 0.10) * (1.0 - uLamps * 0.7);
            float n = smoothstep(0.85, 1.0, uLamps) * smoothstep(0.05, 0.35, up);
            if (n > 0.0) {
              vec3 g = d * 220.0;
              float r = h31(floor(g));
              c += vec3(0.75, 0.82, 1.0) * step(0.9975, r) * smoothstep(0.5, 0.1, length(fract(g) - 0.5)) * n * 0.8;
            }
            gl_FragColor = vec4(c, 1.0);
            #include <colorspace_fragment>
          }`,
      }),
    )
    this.frustumCulled = false
    this.renderOrder = 10 // après tous les opaques : seul le fond encore vide est calculé
    this.name = 'ciel'
  }
}
