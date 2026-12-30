import * as THREE from 'three'
import type { TransitMode } from '../../../state/store'
import { shared } from '../../lighting/Lighting'
import type { Timetable } from '../../transit/Timetable'
import type { Way } from './path'

/** Rang d'un groupe de tracés dans `uOn` (opacité par groupe). */
const GROUP: Record<TransitMode, number> = { metro: 0, bus: 1, rem: 2, train: 3 }
const SUBURBAN = 4
const CELL = 4000

/**
 * Rapproche la profondeur sans bouger l'image : ni papillotement avec le sol, ni trous sur les pentes quand le relief est
 * simplifié. Les véhicules reçoivent la même avance, sinon les tracés passeraient par-dessus. Le plafond compte pour les longs
 * tronçons dont un bout frôle la caméra : sans lui, l'interpolation les soulèverait au-dessus des véhicules.
 */
export const BIAS = /* glsl */ `
float nearer(float depth, float under) {
  return 1.0 - min(0.02 + 0.04 * under, (0.35 + 5.0 * under + depth * mix(0.002, 0.02, smoothstep(300.0, 2500.0, depth))) / depth);
}`

/** Uniformes communs aux tracés et aux repères, écrits une fois par image. */
export const screenUniforms = {
  /** taille du canvas, px CSS */
  uView: { value: new THREE.Vector2(1, 1) },
  uDpr: { value: 1 },
  /** px CSS par mètre à un mètre de la caméra */
  uK: { value: 1000 },
  uFog: { value: new THREE.Vector2(1e5, 2e5) },
  /** liseré : blanc le jour, sombre la nuit */
  uCasing: { value: new THREE.Color(1, 1, 1) },
  uD: shared.uDistance,
  uHorizon: shared.uHorizon,
  uLamps: shared.uLamps,
}
const lineUniforms = { ...screenUniforms, uOn: { value: [0, 0, 0, 0, 0] } }

/**
 * Ruban élargi à l'écran : largeur constante en pixels au loin, bornée par une largeur réelle de près.
 *   aT  tangente (xyz) et côté (w = -1 ou 1)
 *   aC  couleur, puis code : groupe + 8 si liseré + 16 si souterrain
 */
const VERT = /* glsl */ `
${BIAS}
attribute vec4 aT; attribute vec4 aC;
uniform vec2 uView; uniform float uK; uniform float uD; uniform float uDpr; uniform vec2 uFog; uniform float uOn[5];
varying vec3 vE; flat varying vec3 vCol; flat varying float vCase; varying float vUnder; varying float vFog; flat varying float vOn; flat varying float vGroup; varying float vNear;
void main() {
  int code = int(aC.a * 255.0 + 0.5);
  int g = code % 8;
  bool casing = (code / 8) % 2 == 1;
  vOn = uOn[g]; vGroup = float(g); vCase = casing ? 1.0 : 0.0; vUnder = float(code / 16);
  vCol = pow(aC.rgb, vec3(2.2));
  vec4 mv = viewMatrix * vec4(position, 1.0);
  float depth = max(1.0, -mv.z);
  mv.xyz *= nearer(depth, vUnder);
  vec4 a = projectionMatrix * mv;
  vec4 t = projectionMatrix * viewMatrix * vec4(normalize(aT.xyz), 0.0);
  // Dérivée de la projection le long du tracé, sans division : juste même derrière la caméra
  vec2 d = (t.xy * a.w - a.xy * t.w) * uView;
  float dl = length(d);
  vec2 nrm = dl > 1e-6 ? vec2(-d.y, d.x) / dl : vec2(0.0, 1.0);
  float away = pow(clamp(uD / depth, 0.05, 1.0), 0.4);
  float mid = smoothstep(450.0, 1700.0, uD);
  float far = 1.0 - 0.42 * smoothstep(9000.0, 40000.0, uD);
  float world; float px;
  if (g == 0) { world = 3.6; px = mix(3.0, 5.6, mid); }
  else if (g == 2) { world = 0.7; px = mix(2.0, 5.6, mid); }
  else if (g == 3) { world = 0.6; px = mix(1.6, 3.6, mid); }
  else { world = 0.0; px = mix(2.2, 1.5, smoothstep(2500.0, 7000.0, uD)); }
  float w = max(world * uK / depth, px * far * away);
  vNear = 1.0 - mid;
  float h = 0.5 * w + (casing ? mix(1.1, 1.9, mid) * far : 0.0);
  float e = (h + 0.8 / uDpr) * aT.w;
  gl_Position = a;
  gl_Position.xy += nrm * e * 2.0 / uView * a.w;
  vE = vec3(e, h, 1.0) * a.w;
  vFog = smoothstep(uFog.x, uFog.y, depth);
  if (vOn <= 0.001) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
}`
const FRAG = /* glsl */ `
uniform vec3 uCasing; uniform vec3 uHorizon; uniform float uDpr; uniform float uLamps; uniform float uHidden;
varying vec3 vE; flat varying vec3 vCol; flat varying float vCase; varying float vUnder; varying float vFog; flat varying float vOn; flat varying float vGroup; varying float vNear;
void main() {
  float e = abs(vE.x / vE.z); float h = vE.y / vE.z;
  float a = clamp((h - e) * uDpr + 0.5, 0.0, 1.0);
  vec3 c = vCol;
  int g = int(vGroup + 0.5);
  if (g == 1 || g == 4) {
    a *= 0.4;
  } else if (vCase > 0.5) {
    if (uHidden > 0.5) a *= vUnder * 0.6;
    c = uCasing;
    a *= (g == 0 ? 0.95 : 0.9) * (1.0 - vNear * (g == 0 ? 1.0 : 0.7));
  } else {
    // Métro de près : un tunnel vu à travers le sol, bords nets et fond translucide
    if (g == 0) a *= mix(1.0, 0.34 + 0.55 * smoothstep(2.2, 0.8, h - e), vNear);
    // REM : âme claire, comme sur les plans de réseau
    else if (g == 2) c = mix(c, uCasing, clamp((h * 0.34 - e) * uDpr + 0.5, 0.0, 1.0) * (1.0 - vNear) * smoothstep(1.4, 2.2, h) * 0.95);
    if (g != 0) a *= (1.0 - 0.3 * vUnder) * (1.0 - 0.25 * vNear);
    c *= 1.0 + 0.25 * uLamps;
  }
  c = mix(c, uHorizon, vFog * 0.75);
  // Passe cachée : de près, seuls les tunnels traversent la ville ; un tracé de surface marquerait les rames posées dessus
  a *= vOn * (1.0 - 0.6 * vFog) * (uHidden > 0.5 ? mix(0.3, mix(0.3, 0.68, vUnder), 1.0 - vNear) * (1.0 - vNear * (1.0 - vUnder)) : 1.0);
  if (a < 0.004) discard;
  gl_FragColor = vec4(c, a);
  #include <colorspace_fragment>
}`

function material(hidden: boolean) {
  return new THREE.ShaderMaterial({
    vertexShader: VERT, fragmentShader: FRAG, uniforms: { ...lineUniforms, uHidden: { value: hidden ? 1 : 0 } },
    transparent: true, depthWrite: false, depthFunc: hidden ? THREE.GreaterDepth : THREE.LessEqualDepth, side: THREE.DoubleSide,
  })
}

/** Accumulateur de rubans. */
class Ribbon {
  private p: number[] = []
  private t: number[] = []
  private c: number[] = []
  private ix: number[] = []

  add(w: Way, a: number, b: number, rgb: number, code: number) {
    const { P, y, under, n } = w
    for (let i = a; i <= b; i++) {
      const i0 = 3 * Math.max(0, i - 1)
      const i1 = 3 * Math.min(n - 1, i + 1)
      const tx = P[i1] - P[i0]
      const ty = y[i1 / 3] - y[i0 / 3]
      const tz = P[i0 + 1] - P[i1 + 1]
      const l = 127 / (Math.hypot(tx, ty, tz) || 1)
      const v = this.p.length / 3
      const k = code + (under[i] ? 16 : 0)
      for (const side of [-1, 1]) {
        this.p.push(P[3 * i], y[i] + 0.35, -P[3 * i + 1])
        this.t.push(tx * l, ty * l, tz * l, side * 127)
        this.c.push(rgb >> 16, (rgb >> 8) & 255, rgb & 255, k)
      }
      if (i > a) this.ix.push(v - 2, v - 1, v, v, v - 1, v + 1)
    }
  }
  geometry() {
    const g = new THREE.BufferGeometry()
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.p, 3))
    g.setAttribute('aT', new THREE.Int8BufferAttribute(this.t, 4, true))
    g.setAttribute('aC', new THREE.Uint8BufferAttribute(this.c, 4, true))
    g.setIndex(this.ix)
    g.computeBoundingSphere()
    return g
  }
}
const hex = (s: string) => parseInt(s.slice(1), 16)

/**
 * Rues déjà tracées, par sens : plusieurs lignes de bus sur la même voie ne donnent qu'un trait, sinon les transparences
 * s'additionnent. Grille de 12 m, un bit par huitième de tour.
 */
export class Coverage {
  private static STEP = 12
  private static X0 = -42_000
  private static Y0 = -22_000
  private static W = 5000
  private static H = 4700
  private grid = new Uint8Array(Coverage.W * Coverage.H)

  /** Par tronçon du tracé : 1 s'il reste à dessiner. Marque ensuite le tracé entier. */
  fresh(w: Way): Uint8Array {
    const { P, S, n } = w
    const { STEP, X0, Y0, W, H } = Coverage
    const out = new Uint8Array(n)
    const each = (k: number, f: (c: number, bit: number) => boolean) => {
      const x = P[3 * k]
      const y = P[3 * k + 1]
      const dx = P[3 * k + 3] - x
      const dy = P[3 * k + 4] - y
      const m = Math.max(1, Math.ceil(Math.hypot(dx, dy) / STEP))
      const dir = Math.round((Math.atan2(dy, dx) / Math.PI) * 4) & 7
      for (let j = 0; j <= m; j++) {
        const c = Math.floor((x + (dx * j) / m - X0) / STEP)
        const r = Math.floor((y + (dy * j) / m - Y0) / STEP)
        if (c < 1 || r < 1 || c >= W - 1 || r >= H - 1) continue
        if (!f(r * W + c, dir)) return false
      }
      return true
    }
    const near = (c: number, dir: number) => {
      const mask = (1 << dir) | (1 << ((dir + 1) & 7)) | (1 << ((dir + 7) & 7))
      for (let r = -W; r <= W; r += W) if ((this.grid[c + r - 1] | this.grid[c + r] | this.grid[c + r + 1]) & mask) return true
      return false
    }
    for (let k = 0; k < n - 1; k++) out[k] = each(k, near) ? 0 : 1
    // Un trou de moins de 60 m entre deux bouts à dessiner est comblé : pas de pointillés aux carrefours
    for (let k = 0, last = -1; k < n - 1; k++) {
      if (!out[k]) continue
      if (last >= 0 && last < k - 1 && S[k] - S[last + 1] < 60) out.fill(1, last + 1, k)
      last = k
    }
    for (let k = 0; k < n - 1; k++) {
      each(k, (c, dir) => {
        this.grid[c] |= 1 << dir
        return true
      })
    }
    return out
  }
}

/** Tracés des lignes. Rail : un seul maillage, dessiné dans l'ordre (liseré puis couleur, mode par mode). Bus : un maillage par carré de 4 km. */
export class Lines {
  /** `rail` : tracés du métro, du REM et des trains tels que dessinés, coupés aux terminus. */
  readonly object = new THREE.Group()
  private front = material(false)
  private hidden = material(true)
  private jobs: Generator<void>[] = []
  private seen?: Coverage
  private packs = 0

  constructor(private tt: Timetable, private way: (path: number) => Way, private rail = way) {
    this.object.name = 'traces'
  }

  buildRail() {
    const r = new Ribbon()
    const drawn = new Map((['train', 'rem', 'metro'] as const).flatMap((m) => this.tt.tracks(m)).map((i) => [i, this.rail(i)]))
    for (const mode of ['train', 'rem', 'metro'] as const) {
      for (const casing of [8, 0]) {
        for (const i of this.tt.tracks(mode)) {
          const w = drawn.get(i)!
          r.add(w, 0, w.n - 1, hex(this.tt.lines[this.tt.path(i).line].color), GROUP[mode] + casing)
        }
      }
    }
    const g = r.geometry()
    this.add(g, this.hidden, 699)
    this.add(g, this.front, 700)
  }
  private add(g: THREE.BufferGeometry, m: THREE.Material, order: number, cull = false) {
    const mesh = new THREE.Mesh(g, m)
    mesh.renderOrder = order
    mesh.frustumCulled = cull
    mesh.matrixAutoUpdate = false
    this.object.add(mesh)
  }

  /** Bus de la STM ou des couronnes : construits par petites tranches dans le budget de l'image. */
  queueBus(suburban: boolean) {
    this.jobs.push(this.bus(suburban))
  }
  private *bus(suburban: boolean): Generator<void> {
    const cells = new Map<string, Ribbon>()
    const seen = (this.seen ??= new Coverage())
    let n = 0
    for (const i of this.tt.tracks('bus')) {
      const line = this.tt.lines[this.tt.path(i).line]
      if (line.suburban !== suburban) continue
      const w = this.way(i)
      const fresh = seen.fresh(w)
      const key = (k: number) => `${Math.floor(w.P[3 * k] / CELL)}_${Math.floor(w.P[3 * k + 1] / CELL)}`
      // Suites de tronçons encore jamais dessinés, coupées aux limites des carrés
      let a = -1
      for (let k = 0; k < w.n; k++) {
        const on = k < w.n - 1 && fresh[k] === 1
        if (a < 0) {
          if (on) a = k
          continue
        }
        const ka = key(a)
        if (on && key(k) === ka) continue
        let r = cells.get(ka)
        if (!r) cells.set(ka, (r = new Ribbon()))
        r.add(w, a, k, hex(line.color), line.suburban ? SUBURBAN : GROUP.bus)
        a = on ? k : -1
      }
      n += w.n
      if (n > 1500) {
        n = 0
        yield
      }
    }
    if (++this.packs === 2) this.seen = undefined
    for (const r of cells.values()) {
      const g = r.geometry()
      this.add(g, this.front, 690, true)
      yield
    }
  }
  get pending() {
    return this.jobs.length
  }

  /** Avance la construction et les fondus d'affichage. */
  update(on: Record<TransitMode, boolean>, suburban: boolean, tracks: boolean, distance: number, dt: number, budget: () => boolean, spend: (ms: number) => void) {
    while (this.jobs.length && budget()) {
      const t = performance.now()
      if (this.jobs[0].next().done) this.jobs.shift()
      spend(performance.now() - t)
    }
    const u = lineUniforms.uOn.value
    const k = 1 - Math.exp(-dt * 9)
    const busFar = distance < 9000 ? 1 : distance < 16000 ? 1 - (distance - 9000) / 7000 : 0
    const set = (i: number, goal: number) => {
      u[i] += (goal - u[i]) * k
      if (Math.abs(goal - u[i]) < 0.004) u[i] = goal
    }
    set(0, tracks && on.metro ? 1 : 0)
    set(1, tracks && on.bus ? busFar : 0)
    set(2, tracks && on.rem ? 1 : 0)
    set(3, tracks && on.train ? 1 : 0)
    set(4, tracks && on.bus && suburban ? busFar : 0)
    this.object.visible = u[0] + u[1] + u[2] + u[3] + u[4] > 0
  }

  dispose() {
    for (const m of this.object.children as THREE.Mesh[]) m.geometry.dispose()
    this.front.dispose()
    this.hidden.dispose()
  }
}
