import type { Engine } from '../../Engine'

/** amortissement de la caméra (CameraRig), 1/s : une cible en mouvement est anticipée d'autant pour rester centrée */
const RIG = 14
/** au-delà, les véhicules sont des pastilles : on s'approche en commençant le suivi */
const NEAR = 2200

/**
 * Suivi d'un véhicule par la caméra. L'utilisateur garde le zoom, le cap et l'inclinaison ; déplacer la carte arrête le suivi.
 */
export class Follow {
  /** appelé quand l'utilisateur déplace la carte */
  onStop: () => void = () => {}
  private on = false
  private hold = 0
  private ox = 0
  private oy = 0
  private x = 0
  private y = 0
  private down = new Map<number, { x: number; y: number; pan: boolean }>()
  private ac = new AbortController()

  constructor(private engine: Engine) {
    const el = engine.renderer.domElement
    const o = { signal: this.ac.signal }
    el.addEventListener('pointerdown', (e) => this.down.set(e.pointerId, { x: e.clientX, y: e.clientY, pan: e.button === 0 && !e.ctrlKey && !e.metaKey }), o)
    const up = (e: PointerEvent) => this.down.delete(e.pointerId)
    el.addEventListener('pointerup', up, o)
    el.addEventListener('pointercancel', up, o)
    el.addEventListener('pointermove', (e) => {
      const d = this.down.get(e.pointerId)
      if (this.on && d?.pan && this.down.size === 1 && Math.hypot(e.clientX - d.x, e.clientY - d.y) > 6) this.onStop()
    }, o)
    el.addEventListener('keydown', (e) => {
      if (this.on && e.key.startsWith('Arrow') && !e.shiftKey) this.onStop()
    }, o)
  }

  stop() {
    this.on = false
  }

  /** (x, y) : position du véhicule ; (vx, vy) : sa vitesse à l'écran, m par seconde réelle. */
  update(x: number, y: number, vx: number, vy: number, dt: number) {
    const { rig } = this.engine
    if (!this.on) {
      this.on = true
      // Approche : vol vers le point où le véhicule sera rendu, puis raccord en douceur
      const far = rig.now.distance > NEAR || Math.hypot(rig.now.x - x, rig.now.y - y) > rig.now.distance
      if (far) {
        this.hold = 1.6
        rig.flyTo({ x: x + vx * 1.6, y: y + vy * 1.6, distance: Math.min(rig.now.distance, 800) }, 1.6)
      }
      this.ox = rig.now.x - x
      this.oy = rig.now.y - y
    }
    // Véhicule reparu ailleurs (bus réel corrigé, passage au direct) : la caméra le rejoint en douceur au lieu de sauter avec lui
    else {
      const jx = x - this.x - vx * dt
      const jy = y - this.y - vy * dt
      if (Math.hypot(jx, jy) > 60 + 0.5 * Math.hypot(vx, vy) * dt) {
        this.ox -= jx
        this.oy -= jy
      }
    }
    this.x = x
    this.y = y
    if (this.hold > 0) {
      this.hold -= dt
      this.ox = rig.now.x - x
      this.oy = rig.now.y - y
      return
    }
    const k = Math.exp(-dt * 3.2)
    this.ox *= k
    this.oy *= k
    // Pendant qu'on tourne la vue, la caméra lit `goal` de la même façon : rien à faire de plus
    const lead = 1 / RIG
    rig.goal.x = x + this.ox + vx * lead
    rig.goal.y = y + this.oy + vy * lead
  }

  dispose() {
    this.ac.abort()
  }
}
