import * as THREE from 'three'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_VIEW, useApp } from '../src/state/store'
import { type CameraState, CameraRig, twoFingers } from '../src/engine/CameraRig'
import { elapsed, Engine } from '../src/engine/Engine'
import { slopes } from '../src/engine/layers/ground/material'
import { CityShadow } from '../src/engine/lighting/CityShadow'
import { shared } from '../src/engine/lighting/Lighting'
import { Terrain } from '../src/engine/terrain'
import { Coupure } from '../src/engine/tiles/codec'
import { ANNULE, TileLoader } from '../src/engine/tiles/loader'
import { rank, TileLayer, type TileLayerOptions } from '../src/engine/tiles/TileLayer'
import type { Frame } from '../src/engine/types'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('file de téléchargement', () => {
  const sent: { id: number; url: string }[] = []
  const workers: { onerror?: () => void }[] = []
  beforeEach(() => {
    sent.length = 0
    vi.stubGlobal('document', { baseURI: 'http://carte/' })
    workers.length = 0
    vi.stubGlobal('Worker', class {
      onerror?: () => void
      constructor() {
        workers.push(this)
      }
      postMessage(m: { id: number; url: string }) {
        sent.push(m)
      }
      terminate() {}
    })
  })

  it('envoie la plus prioritaire et oublie celles qu\'on retire de la file', async () => {
    const l = new TileLoader(1, 1)
    const a = l.request('a.bin', 50)
    const b = l.request('b.bin', 10)
    b.promise.catch(() => undefined)
    const c = l.request('c.bin', 30)
    l.reprioritize(c.id, 5)
    l.cancel(a.id)
    await expect(a.promise).rejects.toThrow(ANNULE)
    l.pump()
    expect(sent.map((m) => m.url)).toEqual(['http://carte/c.bin'])
    l.cancel(c.id) // déjà partie : sans effet
    expect(l.pending).toBe(2)
  })
  it('remplace un travailleur dont le script n\'est pas arrivé, et lui redonne ses demandes', () => {
    vi.useFakeTimers()
    const l = new TileLoader(2, 1)
    for (const u of ['a', 'b', 'c']) l.request(u, 0)
    l.pump()
    workers[0].onerror!()
    vi.advanceTimersByTime(3500)
    vi.useRealTimers()
    expect(workers).toHaveLength(3)
    expect(sent.map((m) => m.url.slice(-1))).toEqual(['a', 'b', 'a'])
    expect(l.pending).toBe(3)
  })
})

describe('adresse des données', () => {
  const load = async (version?: string) => {
    if (version) vi.stubEnv('VITE_DONNEES', version)
    vi.resetModules()
    return (await import('../src/engine/tiles/codec')).fetchData
  }
  it('distingue une coupure, à retenter, d\'une absence', async () => {
    const lire = await load()
    const { Coupure } = await import('../src/engine/tiles/codec') // celle du module que load() vient de relire
    const cut = new ReadableStream({ start: (c) => c.error(new TypeError('network error')) })
    for (const f of [() => Promise.reject(new TypeError('Failed to fetch')), async () => new Response('x', { status: 503 }), async () => new Response(cut)]) {
      vi.stubGlobal('fetch', f)
      await expect(lire('./data/a.json')).rejects.toBeInstanceOf(Coupure)
    }
    vi.stubGlobal('fetch', async () => new Response('x', { status: 404 }))
    expect((await lire('./data/a.json')).status).toBe(404)
  })
  it('en développement, demande le fichier tel quel', async () => {
    vi.stubEnv('VITE_DONNEES', undefined)
    const f = vi.fn(async (_u: string, _o: RequestInit) => new Response('x'))
    vi.stubGlobal('fetch', f)
    await (await load())('./data/a.json')
    expect(f.mock.calls.map(([u, o]) => [u, o.cache])).toEqual([['./data/a.json', undefined]])
  })
  it('publiée, porte la version, se sert du cache et n\'y garde pas une absence', async () => {
    let n = 0
    const f = vi.fn(async (_u: string, _o: RequestInit) => new Response('x', { status: n++ ? 200 : 404 }))
    vi.stubGlobal('fetch', f)
    const r = await (await load('abc'))('./data/a.json')
    expect(r.ok).toBe(true)
    expect(f.mock.calls.map(([u, o]) => [u, o.cache])).toEqual([['./data/a.json?v=abc', 'force-cache'], ['./data/a.json?v=abc', 'reload']])
  })
})

/** Couche tuilée sur un faux chargeur : `ask` = demandes en cours, par « niveau/clé ». */
async function layer(levels: Record<number, string[]>, o: Partial<TileLayerOptions> = {}) {
  const ask = new Map<string, { id: number; priority: number; ok: () => void; ko: (m?: string) => void }>()
  const all: string[] = []
  const camera = new THREE.PerspectiveCamera(32, 1.6, 5, 60_000)
  const frustum = new THREE.Frustum()
  let seq = 0
  const engine = {
    dataUrl: 'data', detail: 1, frustum, takeBuildBudget: () => true, spendBuildBudget: () => undefined,
    loader: {
      request(url: string, priority: number) {
        const k = url.slice('data/essai/'.length, -4)
        const id = ++seq
        all.push(k)
        const promise = new Promise((resolve, reject) => ask.set(k, {
          id, priority,
          ok: () => (ask.delete(k), resolve({ meta: {}, arrays: {}, sizes: {} })),
          ko: (m = '503') => (ask.delete(k), reject(new Error(m))),
        }))
        return { id, promise }
      },
      reprioritize(id: number, p: number) {
        for (const j of ask.values()) if (j.id === id) j.priority = p
      },
      cancel(id: number) {
        for (const j of ask.values()) if (j.id === id) j.ko(ANNULE)
      },
    },
  } as unknown as Engine
  const manifest = { levels: Object.entries(levels).map(([lod, keys]) => ({ lod: +lod, size: 500 << +lod, tiles: Object.fromEntries(keys.map((k) => [k, [1000, 0, 50]])) })) }
  vi.stubGlobal('fetch', async () => Response.json(manifest))
  const l = new TileLayer({ id: 'essai', refine: 2, build: () => new THREE.Object3D(), ...o })
  await l.init(engine)
  const look = (x: number, y: number, z: number, tx: number, ty: number) => {
    camera.position.set(x, y, z)
    camera.lookAt(tx, 0, ty)
    camera.updateMatrixWorld(true)
    frustum.setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse))
  }
  const step = async (n = 1) => {
    for (let i = 0; i < n; i++) {
      l.update({ engine, camera, dt: 0.016, simTime: 0, distance: 1000 } as Frame)
      await new Promise((r) => setTimeout(r))
    }
  }
  return { l, ask, all, look, step, seen: () => l.visibleTiles().map((n) => `${n.lod}/${n.key}`).sort() }
}

describe('tuiles : ordre, annulation, échecs', () => {
  const four = ['0_0', '1_0', '0_1', '1_1']

  it('classe le champ du plus grossier au plus fin, puis du plus proche au plus loin, et le reste après', () => {
    const order = [rank(3, 9000, true), rank(2, 100, true), rank(2, 6000, true), rank(1, 500, true), rank(0, 50, true), rank(0, 900, true), rank(3, 0, false)]
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })

  it('garde le parent quand un enfant échoue, puis montre les quatre enfants d\'un coup', async () => {
    const t = await layer({ 0: four, 1: ['0_0'] }, { rootLod: 1 })
    t.look(500, 700, -500, 501, -501)
    await t.step()
    expect(t.ask.get('1/0_0')!.priority).toBeLessThan(t.ask.get('0/0_0')!.priority)
    t.ask.get('1/0_0')!.ok()
    await t.step(2)
    expect(t.seen()).toEqual(['1/0_0'])
    const v = t.l.version
    for (const k of four.slice(1)) t.ask.get(`0/${k}`)!.ok()
    t.ask.get('0/0_0')!.ko()
    await t.step(3)
    expect(t.seen()).toEqual(['1/0_0'])
    expect(t.l.version).toBe(v)
    vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 9000)
    await t.step()
    t.ask.get('0/0_0')!.ok()
    await t.step(2)
    vi.restoreAllMocks()
    expect(t.seen()).toEqual(four.map((k) => `0/${k}`).sort())
    expect(t.l.version).toBeGreaterThan(v)
  })

  it('redemande le parent manquant quand un enfant échoue à côté de ses frères affichés', async () => {
    const t = await layer({ 0: four, 1: ['0_0'] }, { rootLod: 1 })
    t.look(500, 700, -500, 501, -501)
    await t.step()
    for (const k of four.slice(1)) t.ask.get(`0/${k}`)!.ok()
    t.ask.get('0/0_0')!.ko('404')
    t.ask.get('1/0_0')!.ko()
    await t.step(3)
    expect(t.seen()).toEqual(four.slice(1).map((k) => `0/${k}`).sort())
    vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 9000)
    await t.step()
    t.ask.get('0/0_0')!.ko('404')
    t.ask.get('1/0_0')!.ok()
    await t.step(3)
    vi.restoreAllMocks()
    expect(t.seen()).toEqual(['1/0_0'])
  })

  it('retire de la file ce qui a quitté le champ, et le redemande au retour', async () => {
    const t = await layer({ 3: ['0_0', '9_0'] })
    t.look(2000, 3000, -2000, 2001, -2001)
    await t.step()
    expect([...t.ask.keys()]).toEqual(['3/0_0'])
    t.look(38_000, 3000, -2000, 38_001, -2001)
    await t.step(8)
    expect([...t.ask.keys()]).toEqual(['3/9_0'])
    expect(t.l.pending()).toBe(1)
    t.look(2000, 3000, -2000, 2001, -2001)
    await t.step()
    expect(t.all).toEqual(['3/0_0', '3/9_0', '3/0_0'])
  })

  it('ne charge les racines lointaines hors champ que pour le fond de carte', async () => {
    const t = await layer({ 3: ['0_0', '9_0'] }, { prefetch: true })
    t.look(2000, 3000, -2000, 2001, -2001)
    await t.step()
    expect([...t.ask.keys()].sort()).toEqual(['3/0_0', '3/9_0'])
  })
})

describe('clavier et boutons de zoom', () => {
  const setup = (reduced = false) => {
    const el = Object.assign(new EventTarget(), { style: {} }) as unknown as HTMLElement
    vi.stubGlobal('window', new EventTarget())
    vi.stubGlobal('matchMedia', () => ({ matches: reduced }))
    const rig = new CameraRig(el, () => 0)
    rig.set({ distance: 1200 })
    /** renvoie vrai si la carte a gardé la touche pour elle */
    const key = (type: 'keydown' | 'keyup', code: string, key: string, mod: Partial<KeyboardEvent> = {}) => {
      const e = Object.assign(new Event(type, { cancelable: true }), { code, key, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, ...mod })
      ;(type === 'keydown' ? el : window).dispatchEvent(e)
      return e.defaultPrevented
    }
    const run = (s: number) => {
      for (let t = 0; t < s; t += 0.016) rig.update(0.016)
      return rig.goal.distance
    }
    return { rig, key, run }
  }
  const shift = { shiftKey: true }

  it.each([['+', '=', 'Equal'], ['_', '-', 'Minus']])('arrête le zoom de %s même si Maj est relâchée en premier', (avec, sans, code) => {
    const { key, run } = setup()
    key('keydown', 'ShiftLeft', 'Shift', shift)
    key('keydown', code, avec, shift)
    const d = run(0.2)
    expect(d < 1200).toBe(avec === '+')
    expect(d).not.toBe(1200)
    key('keyup', 'ShiftLeft', 'Shift')
    key('keyup', code, sans)
    expect(run(0.5)).toBe(d)
  })
  it('suit le caractère et non la position de la touche : claviers français et allemand', () => {
    const { key, run } = setup()
    key('keydown', 'Digit6', '-')
    const loin = run(0.2)
    expect(loin).toBeGreaterThan(1200)
    key('keyup', 'Digit6', '-')
    key('keydown', 'BracketRight', '+')
    expect(run(0.2)).toBeLessThan(loin)
  })
  it('laisse au navigateur son propre zoom', () => {
    const { key, run } = setup()
    expect(key('keydown', 'Equal', '=', { ctrlKey: true })).toBe(false)
    expect(key('keydown', 'Minus', '-', { metaKey: true })).toBe(false)
    expect(run(0.2)).toBe(1200)
    expect(key('keydown', 'Equal', '=')).toBe(true)
  })
  it('zoome sur l\'arrivée d\'un vol en cours, sans à-coup et au même endroit', () => {
    const { rig, run } = setup()
    rig.flyTo({ x: 500, y: -300, distance: 1000 }, 2)
    run(1)
    const mid = { ...rig.now }
    rig.zoomBy(0.6)
    rig.update(0.016)
    expect(Math.abs(rig.now.distance / mid.distance - 1)).toBeLessThan(0.02)
    run(3)
    expect(rig.now).toMatchObject({ x: 500, y: -300 } satisfies Partial<CameraState>)
    expect(rig.now.distance).toBeCloseTo(600, 3)
    rig.zoomBy(1e-6)
    expect(rig.goal.distance).toBe(60)
  })
  it('mène aussi au bon zoom quand les animations sont réduites', () => {
    const { rig } = setup(true)
    rig.flyTo({ distance: 1000 })
    rig.zoomBy(0.6)
    expect(rig.goal.distance).toBeCloseTo(600, 6)
  })
})

describe('démarrage', () => {
  it('redemande ce que le réseau n\'a pas livré, le signale, et n\'insiste pas sur un fichier illisible', async () => {
    vi.useFakeTimers()
    const logs = [vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')].map((s) => s.mockImplementation(() => undefined))
    const e = { over: false, cut: new Set<string>() }
    const persist = (name: string, f: () => Promise<void>) => (Engine.prototype as unknown as { persist(n: string, f: () => Promise<void>): Promise<void> }).persist.call(e, name, f)
    const cut = () => useApp.getState().live.coupure
    let up = false
    const a = vi.fn(async () => {
      if (!up) throw new Coupure('a')
    })
    const b = vi.fn(async () => {
      throw new Error('illisible')
    })
    const done = Promise.all([persist('a', a), persist('b', b)])
    await vi.advanceTimersByTimeAsync(3500) // essais à 0, 1 et 3 s
    expect([a.mock.calls.length, b.mock.calls.length, cut()]).toEqual([3, 1, true])
    up = true
    await vi.advanceTimersByTimeAsync(4000)
    await done
    expect([a.mock.calls.length, cut()]).toEqual([4, false])
    vi.useRealTimers()
    for (const l of logs) l.mockRestore()
  })
})

describe('horloge, qualité automatique et clic', () => {
  it('ne rattrape pas le temps passé onglet caché', () => {
    expect(elapsed(16.7, 300)).toBeCloseTo(5010)
    expect(elapsed(3_600_000, 300)).toBe(300_000)
    expect(elapsed(0, 60)).toBe(0)
  })

  it('espace de plus en plus ses essais quand un cran de qualité ne tient pas', () => {
    vi.stubGlobal('document', { hidden: false })
    let t = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => t * 1000)
    const e = { view: { quality: 'auto' }, pending: () => 0, fps: 60, slow: 0, patience: 20, raisedAt: -Infinity, autoQuality: 'elevee' }
    const adapt = (Engine.prototype as unknown as { adapt(dt: number): void }).adapt
    const run = (s: number, fps: () => number) => {
      let n = 0
      for (const end = t + s; t < end; t += 0.1) {
        const q = e.autoQuality
        e.fps = fps()
        adapt.call(e, 0.1)
        if (e.autoQuality !== q) n++
      }
      return n
    }
    // 38 images/s en élevée, 60 en moyenne : 51 changements en 10 minutes avant la correction
    expect(run(600, () => (e.autoQuality === 'elevee' ? 38 : 60))).toBeLessThan(12)
    expect(['moyenne', 'elevee']).toContain(e.autoQuality)
    // Un poste trop lent partout s'arrête au plus bas, et un poste rapide remonte jusqu'en haut
    run(60, () => 20)
    expect(e.autoQuality).toBe('basse')
    run(4000, () => 120)
    expect(e.autoQuality).toBe('elevee')
    clock.mockRestore()
  })

  it('ne sélectionne pas ce qu\'une colline cache', () => {
    const camera = new THREE.PerspectiveCamera(32, 1, 5, 9000)
    camera.position.set(0, 100, 0)
    camera.lookAt(0, 90, -1000)
    camera.updateMatrixWorld(true)
    const hit = (distance: number, hill: number) => {
      const e = {
        el: { clientWidth: 100, clientHeight: 100 }, ray: new THREE.Raycaster(), rig: { camera },
        terrain: { at: (_x: number, y: number) => (y > 400 && y < 600 ? hill : 0) },
        layers: [{ object: { visible: true }, pick: () => ({ distance, selection: { kind: 'batiment', id: 'b', title: 'B', lines: [] } }) }],
      }
      Engine.prototype.pick.call(e as unknown as Engine, 50, 50)
      return useApp.getState().live.selection?.id ?? null
    }
    expect(hit(1000, 60)).toBe('b')
    expect(hit(1000, 160)).toBeNull()
    expect(hit(300, 160)).toBe('b') // devant la colline
    expect(hit(1, 160)).toBe('b') // véhicule ou station dessiné par-dessus la ville
    useApp.getState().setLive({ selection: null })
  })
})

describe('ombrage des collines', () => {
  it('donne les mêmes pentes que l\'altitude lue point par point', () => {
    const grid = { x0: -400, y0: 100, step: 40, w: 14, h: 11, scale: 0.1 }
    const z = Int16Array.from({ length: grid.w * grid.h }, (_, i) => 900 * Math.sin(i * 1.7) + 300 * Math.cos(i * 0.31))
    const t = new Terrain()
    t.grid = grid
    t.z = z
    const px = slopes(z, grid)
    const [w, h, s] = [grid.w - 1, grid.h - 1, grid.step]
    for (let r = 1; r < h - 1; r++)
      for (let c = 1; c < w - 1; c++) {
        const x = grid.x0 + (c + 0.5) * s
        const y = grid.y0 + (h - r - 0.5) * s
        const i = 2 * (r * w + c)
        expect(THREE.DataUtils.fromHalfFloat(px[i])).toBeCloseTo((t.at(x - s, y) - t.at(x + s, y)) / (2 * s), 2)
        expect(THREE.DataUtils.fromHalfFloat(px[i + 1])).toBeCloseTo((t.at(x, y + s) - t.at(x, y - s)) / (2 * s), 2)
      }
  })
})

describe('ombres du soleil', () => {
  const setup = (altitude: number, move = 0) => {
    const cam = new THREE.PerspectiveCamera(32, 16 / 9, 100, 20_000)
    cam.position.set(move, 1300, 2000)
    cam.lookAt(move, 0, 0)
    cam.updateMatrixWorld(true)
    const sun = new THREE.Object3D() as THREE.Light
    const h = altitude * (Math.PI / 180)
    sun.position.set(-Math.cos(h), Math.sin(h), 0) // soleil à gauche de l'image
    sun.updateMatrixWorld(true)
    const s = new CityShadow()
    s.mapSize.set(4096, 4096)
    s.camera.far = 8000
    s.updateMatrices(sun, cam)
    return s
  }
  const tower = (x: number, y = 200) => new THREE.Box3(new THREE.Vector3(x - 20, 0, -20), new THREE.Vector3(x + 20, y, 20))
  const cast = (s: CityShadow, b: THREE.Box3) => [0, 1].some((i) => (s.getFrustum(i) as THREE.Frustum).intersectsBox(b))

  it('garde une tour hors champ dont l\'ombre entre dans l\'image, écarte celle dont l\'ombre s\'en va', () => {
    const low = setup(9)
    expect(cast(low, tower(0))).toBe(true)
    expect(cast(low, tower(-1900))).toBe(true) // à gauche, côté soleil : 200 m de haut, 1260 m d'ombre
    expect(cast(low, tower(1900))).toBe(false) // à droite : son ombre s'éloigne
  })
  it('garde la même taille de texel pendant un petit déplacement : pas de fourmillement', () => {
    const a = setup(48)
    const b = setup(48, 30)
    for (const i of [0, 1]) expect((b.getCamera(i) as THREE.OrthographicCamera).right).toBeCloseTo((a.getCamera(i) as THREE.OrthographicCamera).right, 6)
  })
})

describe('ombres et occlusion gardées d\'une image à l\'autre', () => {
  it('sont refaites dès que la vue, le décalage des panneaux, le soleil ou les tuiles changent, jamais au repos', () => {
    const camera = new THREE.PerspectiveCamera(32, 1.6, 100, 9000)
    camera.position.set(0, 1000, 1000)
    const tiles = { version: 0 }
    const v = new THREE.Vector3()
    const e = {
      view: DEFAULT_VIEW, layers: [tiles, {}], rig: { camera, now: { distance: 1400 } },
      drawn: { view: null, version: 0, near: false, lens: new THREE.Vector4(), pos: v.clone(), quat: new THREE.Quaternion(), sun: v.clone() },
    }
    const stale = (near = true) => (Engine.prototype as unknown as { stale(n: boolean): boolean }).stale.call(e, near)
    const once = () => expect([stale(), stale()]).toEqual([true, false])
    once()
    camera.position.x += 0.001 // fin d'un mouvement amorti : bien moins d'un pixel
    expect(stale()).toBe(false)
    camera.position.x += 1
    once()
    camera.setViewOffset(1280, 720, -40, 0, 1280, 720) // panneau qui s'ouvre, caméra immobile
    once()
    tiles.version++
    once()
    shared.uSunDir.value.set(0.6, 0.8, 0)
    once()
    e.view = { ...DEFAULT_VIEW, treeDensity: 0.5 }
    once()
    expect([stale(false), stale(true), stale(true)]).toEqual([true, true, false])
  })
})

describe('gestes à deux doigts', () => {
  /** Rejoue des chemins de doigts comme un téléphone : à chaque pas, un événement par doigt, l'un après l'autre. */
  const swipe = (a: [number, number, number, number], b: [number, number, number, number], steps = 12) => {
    const el = Object.assign(new EventTarget(), { style: {}, setPointerCapture() {}, focus() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 390, height: 760 }) }) as unknown as HTMLElement
    vi.stubGlobal('window', new EventTarget())
    vi.stubGlobal('matchMedia', () => ({ matches: false }))
    const rig = new CameraRig(el, () => 0)
    rig.set({ distance: 1500, pitch: 45, heading: 0 })
    rig.update(0.016)
    const send = (type: string, id: number, x: number, y: number) => el.dispatchEvent(Object.assign(new Event(type), { pointerId: id, clientX: x, clientY: y, button: 0, ctrlKey: false, metaKey: false }))
    send('pointerdown', 1, a[0], a[1])
    send('pointerdown', 2, b[0], b[1])
    for (let i = 1; i <= steps; i++) {
      for (const [id, q] of [[1, a], [2, b]] as const) send('pointermove', id, q[0] + ((q[2] - q[0]) * i) / steps, q[1] + ((q[3] - q[1]) * i) / steps)
      rig.update(0.016)
    }
    return rig.goal
  }
  it('incline quand deux doigts côte à côte montent ou descendent ensemble', () => {
    const up = swipe([120, 500, 125, 380], [270, 510, 268, 385])
    expect(up.pitch).toBeGreaterThan(80 - 20)
    expect(up.distance).toBe(1500)
    expect(up.heading).toBe(0)
    const down = swipe([120, 380, 125, 500], [270, 385, 268, 510])
    expect(down.pitch).toBeLessThan(5)
    expect(down.distance).toBe(1500)
  })
  it('incline même quand un doigt avance par grands pas avant l\'autre', () => {
    const g = swipe([120, 500, 120, 380], [270, 500, 270, 380], 5)
    expect(g.pitch).toBeGreaterThan(60)
    expect(g.heading).toBe(0)
  })
  it('zoome sans incliner quand les doigts s\'écartent, et tourne quand ils pivotent', () => {
    const z = swipe([180, 400, 80, 400], [210, 400, 310, 400])
    expect(z.distance).toBeLessThan(700)
    expect(z.pitch).toBe(45)
    const v = swipe([195, 380, 195, 300], [195, 420, 195, 500])
    expect(v.distance).toBeLessThan(1000)
    expect(v.pitch).toBe(45)
    const r = swipe([100, 400, 130, 330], [290, 400, 260, 470])
    expect(Math.abs(r.heading)).toBeGreaterThan(20)
    expect(r.pitch).toBe(45)
  })
  it('déplace la carte quand deux doigts glissent de côté', () => {
    const g = swipe([100, 400, 200, 402], [220, 400, 320, 402])
    expect(g.x).toBeLessThan(-50)
    expect(g.pitch).toBe(45)
    expect(g.distance).toBeCloseTo(1500, 0)
  })
  it('attend le deuxième doigt avant de décider', () => {
    const from = [{ x: 100, y: 400 }, { x: 250, y: 400 }]
    expect(twoFingers(from, [{ x: 100, y: 385 }, { x: 250, y: 400 }], 10)).toBeUndefined()
    expect(twoFingers(from, [{ x: 100, y: 385 }, { x: 250, y: 400 }], 300)).toBe('zoom')
    expect(twoFingers(from, [{ x: 100, y: 385 }, { x: 250, y: 388 }], 20)).toBe('tilt')
  })
})
