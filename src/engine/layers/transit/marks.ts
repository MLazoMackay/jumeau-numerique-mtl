import * as THREE from 'three'
import { screenUniforms } from './lines'

const quad = () => new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3)
const instanced = () => {
  const g = new THREE.InstancedBufferGeometry()
  g.setAttribute('position', quad())
  g.setIndex([0, 1, 2, 0, 2, 3])
  g.instanceCount = 0
  return g
}
const mesh = (g: THREE.BufferGeometry, m: THREE.Material, order: number) => {
  const o = new THREE.Mesh(g, m)
  o.frustumCulled = false
  o.matrixAutoUpdate = false
  o.renderOrder = order
  return o
}

/** Capsule d'épaisseur constante à l'écran entre deux points du monde : pastille d'un bus, corps d'une rame vue de loin. */
const PILL_VERT = /* glsl */ `
attribute vec4 aA; attribute vec4 aB; attribute vec4 aC;
uniform vec2 uView; uniform vec2 uFog; uniform vec3 uCasing; uniform float uLamps;
varying vec2 vQ; flat varying float vL; flat varying float vR; varying vec4 vC; varying float vFog;
void main() {
  vec4 a = projectionMatrix * viewMatrix * vec4(aA.xyz, 1.0);
  vec4 b = projectionMatrix * viewMatrix * vec4(aB.xyz, 1.0);
  if (a.w < 1.0 || b.w < 1.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  vec2 pa = a.xy / a.w * 0.5 * uView; vec2 pb = b.xy / b.w * 0.5 * uView;
  vec2 d = pb - pa; vL = length(d);
  vec2 t = vL > 0.01 ? d / vL : vec2(1.0, 0.0);
  vR = aA.w;
  float R = vR + 1.0;
  float along = position.x > 0.0 ? vL + R : -R;
  vQ = vec2(along, position.y * R);
  gl_Position = vec4((pa + t * vQ.x + vec2(-t.y, t.x) * vQ.y) / uView * 2.0, -0.9998, 1.0);
  vC = vec4(aC.a < 0.5 ? uCasing : pow(aC.rgb, vec3(2.2)) * (1.0 + 0.25 * uLamps), aB.w);
  vFog = smoothstep(uFog.x, uFog.y, a.w);
}`
const PILL_FRAG = /* glsl */ `
uniform float uDpr; uniform vec3 uHorizon;
varying vec2 vQ; flat varying float vL; flat varying float vR; varying vec4 vC; varying float vFog;
void main() {
  float d = length(vec2(vQ.x - clamp(vQ.x, 0.0, vL), vQ.y)) - vR;
  float a = clamp(0.5 - d * uDpr, 0.0, 1.0) * vC.a * (1.0 - 0.5 * vFog);
  if (a < 0.004) discard;
  gl_FragColor = vec4(mix(vC.rgb, uHorizon, vFog * 0.5), a);
  #include <colorspace_fragment>
}`

const MAX = 8192
export class Pills {
  n = 0
  private a = new THREE.InstancedBufferAttribute(new Float32Array(MAX * 4), 4).setUsage(THREE.DynamicDrawUsage)
  private b = new THREE.InstancedBufferAttribute(new Float32Array(MAX * 4), 4).setUsage(THREE.DynamicDrawUsage)
  private c = new THREE.InstancedBufferAttribute(new Uint8Array(MAX * 4), 4, true).setUsage(THREE.DynamicDrawUsage)
  private ranges = [0, 1, 2].map(() => ({ start: 0, count: 0 }))
  private g = instanced()
  private m = new THREE.ShaderMaterial({ vertexShader: PILL_VERT, fragmentShader: PILL_FRAG, uniforms: screenUniforms, transparent: true, depthWrite: false, depthTest: false })
  readonly object: THREE.Mesh

  constructor() {
    this.g.setAttribute('aA', this.a)
    this.g.setAttribute('aB', this.b)
    this.g.setAttribute('aC', this.c)
    this.object = mesh(this.g, this.m, 820)
  }
  /** `rgb` < 0 : couleur du liseré. Rayon en px. */
  push(ax: number, ay: number, az: number, bx: number, by: number, bz: number, r: number, alpha: number, rgb: number) {
    if (this.n >= MAX) return
    const o = this.n++ * 4
    const A = this.a.array
    const B = this.b.array
    const C = this.c.array
    A[o] = ax
    A[o + 1] = ay
    A[o + 2] = az
    A[o + 3] = r
    B[o] = bx
    B[o + 1] = by
    B[o + 2] = bz
    B[o + 3] = alpha
    C[o] = rgb >> 16
    C[o + 1] = (rgb >> 8) & 255
    C[o + 2] = rgb & 255
    C[o + 3] = rgb < 0 ? 0 : 255
  }
  commit() {
    this.object.visible = this.n > 0
    this.g.instanceCount = this.n
    if (!this.n) return
    const at = [this.a, this.b, this.c]
    for (let i = 0; i < 3; i++) {
      this.ranges[i].count = this.n * 4
      at[i].updateRanges.length = 0
      at[i].updateRanges.push(this.ranges[i])
      at[i].needsUpdate = true
    }
  }
  dispose() {
    this.g.dispose()
    this.m.dispose()
  }
}

/** Écart entre pastilles, px : celui de la couche `labels`, dont les pastilles se posent exactement sur celles-ci. */
export const DOT_STEP = 12.1

/** Repère de station : pilule claire et une pastille par ligne. n = 0 : simple arrêt de bus. */
const STOP_VERT = /* glsl */ `
attribute vec4 aP; attribute vec4 aC0; attribute vec4 aC1; attribute vec4 aC2; attribute vec4 aC3; attribute float aS;
uniform vec2 uView; uniform float uD; uniform vec2 uFog; uniform float uScale; uniform float uBias;
varying vec2 vQ; flat varying vec4 vC[4]; flat varying float vN; flat varying float vS; varying float vFog;
void main() {
  vec4 mv = viewMatrix * vec4(aP.xyz, 1.0);
  float depth = max(1.0, -mv.z);
  if (-mv.z < 1.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  if (uBias > 0.0) mv.xyz *= 1.0 - min(0.5, (uBias + 0.01 * depth) / depth);
  vec4 q = projectionMatrix * mv;
  vN = aP.w; vC[0] = aC0; vC[1] = aC1; vC[2] = aC2; vC[3] = aC3;
  vS = uScale * aS * clamp(pow(uD / depth, 0.35), 0.55, 1.15);
  vec2 h = vN > 0.5 ? vec2((vN - 1.0) * 0.5 * ${DOT_STEP.toFixed(1)} + 10.0, 10.0) : vec2(6.0);
  vQ = position.xy * h;
  q.xy += vQ * vS * 2.0 / uView * q.w;
  gl_Position = uBias > 0.0 ? q : vec4(q.xy / q.w, -0.9997, 1.0);
  vFog = smoothstep(uFog.x, uFog.y, depth);
}`
const STOP_FRAG = /* glsl */ `
uniform vec3 uCasing; uniform vec3 uInk; uniform float uDpr; uniform float uAlpha; uniform float uLamps;
varying vec2 vQ; flat varying vec4 vC[4]; flat varying float vN; flat varying float vS; varying float vFog;
void main() {
  float k = uDpr * vS;
  float a; vec3 c;
  if (vN < 0.5) {
    float d = length(vQ);
    a = clamp((4.2 - d) * k + 0.5, 0.0, 1.0);
    c = mix(pow(vC[0].rgb, vec3(2.2)), uCasing, clamp((2.4 - d) * k + 0.5, 0.0, 1.0));
  } else {
    float w = (vN - 1.0) * 0.5 * ${DOT_STEP.toFixed(1)};
    float d = length(vec2(max(abs(vQ.x) - w, 0.0), vQ.y));
    a = clamp((8.6 - d) * k + 0.5, 0.0, 1.0);
    c = mix(uInk, uCasing, clamp((7.3 - d) * k + 0.5, 0.0, 1.0));
    for (int i = 0; i < 4; i++) {
      if (float(i) > vN - 0.5) break;
      float e = length(vQ - vec2((float(i) - (vN - 1.0) * 0.5) * ${DOT_STEP.toFixed(1)}, 0.0));
      c = mix(c, pow(vC[i].rgb, vec3(2.2)) * (1.0 + 0.2 * uLamps), clamp((4.7 - e) * k + 0.5, 0.0, 1.0));
    }
  }
  a *= uAlpha * (1.0 - 0.6 * vFog);
  if (a < 0.004) discard;
  gl_FragColor = vec4(c, a);
  #include <colorspace_fragment>
}`

export interface StopMark {
  x: number
  /** altitude */
  y: number
  z: number
  /** '#RRGGBB', quatre au plus */
  colors: string[]
  /** faux : arrêt de bus */
  station: boolean
  scale: number
}
/** Repères de stations (toujours visibles) ou d'arrêts de bus (cachés par les bâtiments). */
export class Stops {
  readonly uniforms = { ...screenUniforms, uScale: { value: 1 }, uAlpha: { value: 1 }, uBias: { value: 0 }, uInk: { value: new THREE.Color() } }
  readonly object: THREE.Mesh
  private g = instanced()
  private m: THREE.ShaderMaterial

  constructor(hidden: boolean, order: number) {
    this.uniforms.uBias.value = hidden ? 3 : 0
    this.m = new THREE.ShaderMaterial({ vertexShader: STOP_VERT, fragmentShader: STOP_FRAG, uniforms: this.uniforms, transparent: true, depthWrite: false, depthTest: hidden })
    this.object = mesh(this.g, this.m, order)
    this.object.visible = false
  }
  get count() {
    return this.g.instanceCount
  }
  set(marks: StopMark[]) {
    const n = marks.length
    this.g.dispose()
    this.g = instanced()
    const P = new Float32Array(n * 4)
    const S = new Float32Array(n)
    const C = [0, 1, 2, 3].map(() => new Uint8Array(n * 4))
    marks.forEach((m, i) => {
      P.set([m.x, m.y, m.z, m.station ? Math.min(4, m.colors.length) : 0], i * 4)
      S[i] = m.scale
      m.colors.slice(0, 4).forEach((h, k) => {
        const v = parseInt(h.slice(1), 16)
        C[k].set([v >> 16, (v >> 8) & 255, v & 255, 255], i * 4)
      })
    })
    this.g.setAttribute('aP', new THREE.InstancedBufferAttribute(P, 4))
    this.g.setAttribute('aS', new THREE.InstancedBufferAttribute(S, 1))
    C.forEach((c, k) => this.g.setAttribute(`aC${k}`, new THREE.InstancedBufferAttribute(c, 4, true)))
    this.g.instanceCount = n
    this.object.geometry = this.g
  }
  dispose() {
    this.g.dispose()
    this.m.dispose()
  }
}
