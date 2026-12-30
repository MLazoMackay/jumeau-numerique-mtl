import * as THREE from 'three'

export interface CameraState {
  /** cible au sol, mètres locaux (est, nord) */
  x: number
  y: number
  /** distance caméra-cible (m) */
  distance: number
  /** cap en degrés : 0 = on regarde vers le nord vrai, sens horaire */
  heading: number
  /** inclinaison en degrés : 0 = vue du dessus, 85 = rasante */
  pitch: number
}
const D2R = Math.PI / 180
export const LIMITS = { minDistance: 60, maxDistance: 60_000 }
const clamp = THREE.MathUtils.clamp

interface Finger { x: number; y: number }
interface Pinch { d: number; a: number; cx: number; cy: number }

/**
 * Reconnaît un geste à deux doigts à partir du chemin de CHAQUE doigt : le navigateur annonce leurs mouvements l'un après l'autre,
 * donc l'écart et l'angle entre eux varient toujours un peu, même quand ils glissent ensemble.
 * Incliner : deux doigts côte à côte qui montent ou descendent ensemble. Sinon : pincer, tourner, déplacer. Indécis : undefined.
 */
export function twoFingers(from: Finger[], to: Finger[], ms: number): 'tilt' | 'zoom' | undefined {
  const [a, b] = [0, 1].map((i) => ({ x: to[i].x - from[i].x, y: to[i].y - from[i].y }))
  const la = Math.hypot(a.x, a.y)
  const lb = Math.hypot(b.x, b.y)
  if (Math.max(la, lb) < 6) return
  // L'un des deux n'a pas encore bougé : on lui laisse le temps d'arriver
  if (Math.min(la, lb) < 3) return ms < 120 && Math.max(la, lb) < 40 ? undefined : 'zoom'
  const upright = (v: Finger) => Math.abs(v.y) > Math.abs(v.x) * 1.2
  // Doigts l'un au-dessus de l'autre : un glissement vertical est alors un pincement
  const beside = Math.abs(from[0].x - from[1].x) > Math.abs(from[0].y - from[1].y) * 0.6
  return beside && a.y * b.y > 0 && upright(a) && upright(b) && Math.min(la, lb) > Math.max(la, lb) * 0.35 ? 'tilt' : 'zoom'
}

/**
 * Caméra de carte : glisser = déplacer, clic droit ou Ctrl+glisser = tourner et incliner, molette = zoom vers
 * le curseur, deux doigts = pincer, tourner, déplacer, ou incliner s'ils glissent ensemble vers le haut ou le bas.
 * Tout passe par un état cible amorti, donc l'interface peut écrire dans `goal` ou appeler `flyTo` sans à-coup.
 */
export class CameraRig {
  readonly camera = new THREE.PerspectiveCamera(32, 1, 5, 60_000)
  goal: CameraState = { x: 0, y: 0, distance: 1800, heading: 0, pitch: 55 }
  now: CameraState = { ...this.goal }
  bounds = { x0: -36_000, y0: -14_000, x1: 10_000, y1: 26_000 }
  groundY = 0
  moving = false
  private flight?: { from: CameraState; to: CameraState; t: number; dur: number; hop: number }
  private pointers = new Map<number, { x: number; y: number }>()
  private drag?: { mode: 'pan' | 'orbit'; grab?: THREE.Vector3 }
  private pinch?: Pinch & { mode?: 'tilt' | 'zoom' }
  /** position des deux doigts au début du geste, et heure du premier mouvement */
  private pair?: { from: Finger[]; since: number }
  /** touches enfoncées : touche physique vers caractère. Relâcher Maj change `e.key`, jamais `e.code` */
  private keys = new Map<string, string>()
  private ray = new THREE.Raycaster()
  private plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0)
  private vel = { x: 0, y: 0 }
  private ac = new AbortController()

  constructor(private el: HTMLElement, private heightAt: (x: number, y: number) => number) {
    const o = { signal: this.ac.signal }
    el.style.touchAction = 'none'
    el.addEventListener('pointerdown', this.down, o)
    el.addEventListener('pointermove', this.move, o)
    el.addEventListener('pointerup', this.up, o)
    el.addEventListener('pointercancel', this.up, o)
    el.addEventListener('wheel', this.wheel, { ...o, passive: false })
    el.addEventListener('dblclick', (e) => this.zoomAt(e.clientX, e.clientY, e.shiftKey ? 2 : 0.5), o)
    el.addEventListener('contextmenu', (e) => e.preventDefault(), o)
    el.addEventListener('keydown', (e) => { if (!e.ctrlKey && !e.metaKey && !e.altKey && /^(Arrow|[+\-=_]$)/.test(e.key)) { this.keys.set(e.code, e.key + (e.shiftKey ? '!' : '')); e.preventDefault() } }, o)
    window.addEventListener('keyup', (e) => this.keys.delete(e.code), o)
    window.addEventListener('blur', () => this.keys.clear(), o)
  }

  /** Inclinaison maximale selon la distance : rasante de près, plus verticale vue de haut. */
  static maxPitch(distance: number) {
    const t = clamp(Math.log(distance / 1500) / Math.log(25_000 / 1500), 0, 1)
    return 82 - 44 * t
  }

  set(s: Partial<CameraState>) {
    this.flight = undefined
    Object.assign(this.goal, s)
    this.limit(this.goal)
    this.now = { ...this.goal }
  }

  flyTo(s: Partial<CameraState>, seconds?: number) {
    const to = this.limit({ ...this.now, ...s })
    to.heading = this.now.heading + THREE.MathUtils.euclideanModulo(to.heading - this.now.heading + 180, 360) - 180
    const d = Math.hypot(to.x - this.now.x, to.y - this.now.y)
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return this.set(to)
    this.flight = { from: { ...this.now }, to, t: 0, dur: seconds ?? clamp(0.9 + Math.log1p(d / 800) * 0.55, 0.7, 3.5), hop: Math.max(0, d * 0.9 - Math.max(to.distance, this.now.distance)) }
  }

  /** Zoom sur la cible. Pendant un vol, c'est l'arrivée qui change : écrire dans `goal` serait perdu. */
  zoomBy(factor: number) {
    const v = this.flight
    if (v) return this.flyTo({ ...v.to, distance: v.to.distance * factor }, Math.max(0.5, (1 - v.t) * v.dur))
    this.goal.distance *= factor
    this.limit(this.goal)
  }

  update(dt: number) {
    const g = this.goal
    const n = this.now
    const before = { ...n }
    this.keyboard(dt)
    if (this.flight) {
      const f = this.flight
      f.t = Math.min(1, f.t + dt / f.dur)
      const e = f.t < 0.5 ? 4 * f.t ** 3 : 1 - (-2 * f.t + 2) ** 3 / 2
      const L = THREE.MathUtils.lerp
      n.x = L(f.from.x, f.to.x, e)
      n.y = L(f.from.y, f.to.y, e)
      n.heading = L(f.from.heading, f.to.heading, e)
      n.pitch = L(f.from.pitch, f.to.pitch, e)
      n.distance = Math.exp(L(Math.log(f.from.distance), Math.log(f.to.distance), e)) + f.hop * Math.sin(Math.PI * e)
      Object.assign(g, n)
      if (f.t >= 1) {
        Object.assign(g, f.to)
        this.flight = undefined
      }
    } else {
      if (!this.drag && (Math.abs(this.vel.x) > 0.01 || Math.abs(this.vel.y) > 0.01)) {
        g.x += this.vel.x * dt
        g.y += this.vel.y * dt
        const k = Math.exp(-dt * 5)
        this.vel.x *= k
        this.vel.y *= k
      }
      this.limit(g)
      const a = 1 - Math.exp(-dt * 14)
      n.x += (g.x - n.x) * (this.drag?.mode === 'pan' ? 1 : a)
      n.y += (g.y - n.y) * (this.drag?.mode === 'pan' ? 1 : a)
      n.heading += (g.heading - n.heading) * a
      n.pitch += (g.pitch - n.pitch) * a
      n.distance *= Math.exp(Math.log(g.distance / n.distance) * a)
    }
    const h = this.heightAt(n.x, n.y)
    this.groundY += (h - this.groundY) * (1 - Math.exp(-dt * 6))
    this.apply()
    this.moving = Math.abs(before.x - n.x) + Math.abs(before.y - n.y) > n.distance * 1e-5 || Math.abs(before.distance / n.distance - 1) > 1e-5 || Math.abs(before.heading - n.heading) + Math.abs(before.pitch - n.pitch) > 1e-3
  }

  snapGround() {
    this.groundY = this.heightAt(this.now.x, this.now.y)
    this.apply()
  }

  private apply() {
    const { x, y, distance: d, heading, pitch } = this.now
    const p = pitch * D2R
    const h = heading * D2R
    const c = this.camera
    c.position.set(x - Math.sin(h) * Math.sin(p) * d, this.groundY + Math.cos(p) * d, -(y - Math.cos(h) * Math.sin(p) * d))
    const floor = this.heightAt(c.position.x, -c.position.z) + 12
    if (c.position.y < floor) c.position.y = floor
    c.up.set(Math.sin(h), 0, -Math.cos(h)).lerp(new THREE.Vector3(0, 1, 0), Math.min(1, pitch / 8)).normalize()
    c.lookAt(x, this.groundY, -y)
    // Plans proches et lointains serrés : précision de profondeur et cascades d'ombres nettes
    const alt = c.position.y - this.groundY
    c.near = clamp(alt * 0.12, 2, 4000)
    c.far = Math.min(120_000, Math.max(4000, alt * (pitch > 60 ? 45 : 18) + d * 3))
    c.updateProjectionMatrix()
    c.updateMatrixWorld(true)
  }

  private limit(s: CameraState) {
    s.distance = clamp(s.distance, LIMITS.minDistance, LIMITS.maxDistance)
    s.pitch = clamp(s.pitch, 0, CameraRig.maxPitch(s.distance))
    s.x = clamp(s.x, this.bounds.x0, this.bounds.x1)
    s.y = clamp(s.y, this.bounds.y0, this.bounds.y1)
    return s
  }

  /** Point du sol (plan horizontal à l'altitude de la cible) sous un pixel. */
  groundPoint(cx: number, cy: number) {
    const r = this.el.getBoundingClientRect()
    this.ray.setFromCamera(new THREE.Vector2(((cx - r.left) / r.width) * 2 - 1, 1 - ((cy - r.top) / r.height) * 2), this.camera)
    this.plane.constant = -this.groundY
    const p = this.ray.ray.intersectPlane(this.plane, new THREE.Vector3())
    return p && p.distanceTo(this.camera.position) < this.now.distance * 6 ? p : null
  }

  zoomAt(cx: number, cy: number, factor: number) {
    this.flight = undefined
    const g = this.goal
    const p = this.groundPoint(cx, cy)
    const d0 = g.distance
    g.distance = clamp(d0 * factor, LIMITS.minDistance, LIMITS.maxDistance)
    const k = 1 - g.distance / d0
    if (p) {
      g.x += (p.x - g.x) * k
      g.y += (-p.z - g.y) * k
    }
    this.limit(g)
  }
  zoom(factor: number) {
    const r = this.el.getBoundingClientRect()
    this.zoomAt(r.left + r.width / 2, r.top + r.height / 2, factor)
  }

  private down = (e: PointerEvent) => {
    this.el.setPointerCapture(e.pointerId)
    this.el.focus({ preventScroll: true })
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
    this.flight = undefined
    this.vel = { x: 0, y: 0 }
    this.goal = { ...this.now }
    if (this.pointers.size === 1) this.drag = e.button === 2 || e.button === 1 || e.ctrlKey || e.metaKey ? { mode: 'orbit' } : { mode: 'pan', grab: this.groundPoint(e.clientX, e.clientY) ?? undefined }
    else {
      this.drag = undefined
      this.pinch = this.measure()
      this.pair = { from: [...this.pointers.values()].map((p) => ({ ...p })), since: 0 }
    }
  }
  private lastMove = 0
  private move = (e: PointerEvent) => {
    const p = this.pointers.get(e.pointerId)
    if (!p) return
    const dx = e.clientX - p.x
    const dy = e.clientY - p.y
    p.x = e.clientX
    p.y = e.clientY
    const g = this.goal
    if (this.pinch && this.pointers.size === 2) {
      const m = this.measure()
      const q = this.pinch
      const start = this.pair!
      start.since ||= e.timeStamp
      const mode = q.mode ?? twoFingers(start.from, [...this.pointers.values()], e.timeStamp - start.since)
      if (!mode) return
      if (mode === 'tilt') g.pitch -= (m.cy - q.cy) * 0.4
      else {
        const p0 = this.groundPoint(q.cx, q.cy)
        const p1 = this.groundPoint(m.cx, m.cy)
        if (p0 && p1) {
          g.x += clamp(p0.x - p1.x, -this.now.distance, this.now.distance)
          g.y += clamp(p1.z - p0.z, -this.now.distance, this.now.distance)
        }
        this.zoomAt(m.cx, m.cy, q.d / m.d)
        g.heading -= Math.atan2(Math.sin(m.a - q.a), Math.cos(m.a - q.a)) / D2R
      }
      this.pinch = { ...m, mode }
      this.limit(g)
      return
    }
    if (!this.drag) return
    if (this.drag.mode === 'orbit') {
      g.heading += dx * 0.28
      g.pitch -= dy * 0.22
      this.limit(g)
      return
    }
    const q = this.groundPoint(e.clientX, e.clientY)
    if (!q || !this.drag.grab) return
    const mx = clamp(this.drag.grab.x - q.x, -this.now.distance, this.now.distance)
    const my = clamp(-(this.drag.grab.z - q.z), -this.now.distance, this.now.distance)
    g.x += mx
    g.y += my
    this.limit(g)
    this.now.x = g.x
    this.now.y = g.y
    this.apply()
    const t = performance.now()
    const dt = Math.max(8, t - this.lastMove) / 1000
    this.lastMove = t
    this.vel.x += (mx / dt - this.vel.x) * 0.35
    this.vel.y += (my / dt - this.vel.y) * 0.35
  }
  private up = (e: PointerEvent) => {
    this.pointers.delete(e.pointerId)
    this.pinch = undefined
    if (performance.now() - this.lastMove > 60) this.vel = { x: 0, y: 0 }
    const rest = [...this.pointers.values()][0]
    this.drag = rest ? { mode: 'pan', grab: this.groundPoint(rest.x, rest.y) ?? undefined } : undefined
  }
  private measure(): Pinch {
    const [a, b] = [...this.pointers.values()]
    return { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, a: Math.atan2(b.y - a.y, b.x - a.x), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 }
  }
  private wheel = (e: WheelEvent) => {
    e.preventDefault()
    const unit = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? 400 : 1
    this.zoomAt(e.clientX, e.clientY, Math.exp(clamp(e.deltaY * unit, -240, 240) * (e.ctrlKey ? 0.008 : 0.0022)))
  }
  private keyboard(dt: number) {
    if (!this.keys.size) return
    this.flight = undefined
    const g = this.goal
    const h = g.heading * D2R
    const v = g.distance * 0.9 * dt
    const held = [...this.keys.values()]
    const has = (k: string) => held.includes(k)
    const mv = (r: number, u: number) => {
      g.x += (Math.cos(h) * r + Math.sin(h) * u) * v
      g.y += (-Math.sin(h) * r + Math.cos(h) * u) * v
    }
    if (has('ArrowUp')) mv(0, 1)
    if (has('ArrowDown')) mv(0, -1)
    if (has('ArrowLeft')) mv(-1, 0)
    if (has('ArrowRight')) mv(1, 0)
    if (has('ArrowLeft!')) g.heading -= 70 * dt
    if (has('ArrowRight!')) g.heading += 70 * dt
    if (has('ArrowUp!')) g.pitch += 45 * dt
    if (has('ArrowDown!')) g.pitch -= 45 * dt
    if (has('+') || has('+!') || has('=')) g.distance *= Math.exp(-1.6 * dt)
    if (has('-') || has('_!')) g.distance *= Math.exp(1.6 * dt)
    this.limit(g)
  }
  dispose() {
    this.ac.abort()
  }
}
