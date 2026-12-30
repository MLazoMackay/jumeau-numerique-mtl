import * as THREE from 'three'
import { shared } from './Lighting'

const VERT = /* glsl */ `out vec2 vUv; void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }`

/** Occlusion par points échantillonnés en spirale (formulation « Scalable Ambient Obscurance »). */
const AO_FRAG = /* glsl */ `
  in vec2 vUv; out vec4 o;
  uniform sampler2D tDepth; uniform mat4 uInv; uniform vec2 uSize; uniform vec2 uProj;
  vec3 at(vec2 uv) { vec4 p = uInv * vec4(vec3(uv, texture(tDepth, uv).r) * 2.0 - 1.0, 1.0); return p.xyz / p.w; }
  void main() {
    if (texture(tDepth, vUv).r >= 0.99999) { o = vec4(1.0); return; }
    vec2 t = 1.0 / uSize;
    vec3 P = at(vUv);
    vec3 l = P - at(vUv - vec2(t.x, 0.0)), r = at(vUv + vec2(t.x, 0.0)) - P, b = P - at(vUv - vec2(0.0, t.y)), a = at(vUv + vec2(0.0, t.y)) - P;
    vec3 N = normalize(cross(abs(l.z) < abs(r.z) ? l : r, abs(b.z) < abs(a.z) ? b : a));
    float z = -P.z, R = clamp(z * 0.022, 3.0, 48.0), R2 = R * R;
    vec2 px = uProj * 0.5 * R / z;
    float phi = 6.2831853 * fract(52.9829189 * fract(dot(floor(gl_FragCoord.xy), vec2(0.06711056, 0.00583715))));
    float s = 0.0;
    for (int i = 0; i < 14; i++) {
      float k = (float(i) + 0.5) / 14.0, g = phi + float(i) * 2.3999632;
      vec3 v = at(vUv + vec2(cos(g), sin(g)) * k * px) - P;
      float vv = dot(v, v), f = max(R2 - vv, 0.0) / R2;
      s += f * f * max((dot(v, N) - 0.004 * z * 0.25) / (sqrt(vv) + 0.02 * R), 0.0);
    }
    float ao = clamp(1.0 - s * (2.6 / 14.0), 0.0, 1.0);
    o = vec4(mix(ao, 1.0, smoothstep(5000.0, 9000.0, z)), clamp(z / 12000.0, 0.0, 1.0), 0.0, 1.0);
  }`

/**
 * Lissage 4 x 4 qui respecte les arêtes : efface le grain sans déborder d'un mur sur la rue derrière. Le pixel central compte
 * toujours : une barre d'un pixel n'a aucun voisin à sa profondeur, et une somme sans poids la noircirait.
 */
const BLUR_FRAG = /* glsl */ `
  in vec2 vUv; out vec4 o;
  uniform sampler2D tAO; uniform vec2 uSize;
  void main() {
    vec2 t = 1.0 / uSize; vec2 c = texture(tAO, vUv).rg; float s = c.r, w = 1.0;
    for (int y = -2; y < 2; y++) for (int x = -2; x < 2; x++) {
      vec2 q = texture(tAO, vUv + (vec2(x, y) + 0.5) * t).rg;
      float k = exp(-abs(q.g - c.g) / (c.g * 0.012 + 1e-4)); s += q.r * k; w += k;
    }
    o = vec4(s / w, 0.0, 0.0, 1.0);
  }`

const CAST = new Set(['ground', 'buildings', 'structures', 'landmarks'])

/**
 * Occlusion ambiante calculée AVANT l'image : profondeur seule du sol et du bâti, puis occlusion, puis lissage.
 * Les matériaux de la ville la lisent (uAO) pour leur seule lumière : étiquettes, lignes et véhicules ne sont pas touchés.
 */
export class AmbientOcclusion {
  private depth = new THREE.WebGLRenderTarget(4, 4, { depthTexture: new THREE.DepthTexture(4, 4, THREE.UnsignedIntType) })
  private raw = this.target()
  private out = this.target()
  private flat = new THREE.MeshBasicMaterial({ colorWrite: false, fog: false })
  private ao = this.pass(AO_FRAG, { tDepth: { value: this.depth.depthTexture }, uInv: { value: new THREE.Matrix4() }, uSize: { value: new THREE.Vector2() }, uProj: { value: new THREE.Vector2() } })
  private blur = this.pass(BLUR_FRAG, { tAO: { value: this.raw.texture }, uSize: { value: new THREE.Vector2() } })
  private quad = new THREE.Mesh(new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3)))
  private stage = new THREE.Scene()
  private eye = new THREE.Camera()
  private hidden: THREE.Object3D[] = []

  constructor(private renderer: THREE.WebGLRenderer, private scene: THREE.Scene) {
    this.quad.frustumCulled = false
    this.stage.add(this.quad)
    shared.uAO.value = this.out.texture
  }
  private target() {
    return new THREE.WebGLRenderTarget(4, 4, { format: THREE.RGFormat, type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter })
  }
  private pass(fragmentShader: string, uniforms: Record<string, THREE.IUniform>) {
    return new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3, vertexShader: VERT, fragmentShader, uniforms, depthTest: false, depthWrite: false })
  }

  resize(w: number, h: number) {
    for (const t of [this.depth, this.raw, this.out]) t.setSize(w, h)
    this.ao.uniforms.uSize.value.set(w, h)
    this.blur.uniforms.uSize.value.set(w, h)
  }

  /** @param on faux : aucun calcul, les matériaux ignorent la texture */
  render(camera: THREE.PerspectiveCamera, on: boolean, stale = true) {
    shared.uAOOn.value = on ? 1 : 0
    if (!on || !stale) return
    const { renderer: r, scene } = this
    for (const o of scene.children) if (o.visible && !CAST.has(o.name) && !(o as THREE.Light).isLight) this.hidden.push(o)
    for (const o of this.hidden) o.visible = false
    const auto = r.shadowMap.autoUpdate
    r.shadowMap.autoUpdate = false
    scene.overrideMaterial = this.flat
    r.setRenderTarget(this.depth)
    r.clear()
    r.render(scene, camera)
    scene.overrideMaterial = null
    r.shadowMap.autoUpdate = auto
    for (const o of this.hidden) o.visible = true
    this.hidden.length = 0
    this.ao.uniforms.uInv.value.copy(camera.projectionMatrixInverse)
    this.ao.uniforms.uProj.value.set(camera.projectionMatrix.elements[0], camera.projectionMatrix.elements[5])
    for (const [m, t] of [[this.ao, this.raw], [this.blur, this.out]] as const) {
      this.quad.material = m
      r.setRenderTarget(t)
      r.render(this.stage, this.eye)
    }
    r.setRenderTarget(null)
  }

  dispose() {
    for (const t of [this.depth, this.raw, this.out]) t.dispose()
    for (const m of [this.ao, this.blur, this.flat]) m.dispose()
    this.quad.geometry.dispose()
  }
}
