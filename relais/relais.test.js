import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import relais, { Gardien } from './relais.js'

// Octets et JSON fabriqués : ils vérifient le transport, pas le contenu réel de la STM
const SITE = 'https://mlazomackay.github.io'
const CLE = 'cle-factice-0123'
const MIN = 60_000

let env, stm, rangs, bac, journal

/** Ce que Cloudflare fournit autour de `Gardien` : un exemplaire, un stockage qui copie les valeurs et plafonne leur taille. */
const cloudflare = () => {
  let gardien, pret
  const storage = {
    get: async (cles) => new Map(cles.filter((c) => bac.has(c)).map((c) => [c, structuredClone(bac.get(c))])),
    put: async (lignes) => {
      for (const [c, v] of Object.entries(lignes)) {
        if (v.length > 2_000_000) throw new Error('valeur trop grande')
        bac.set(c, structuredClone(v)); rangs++
      }
    },
  }
  const naitre = () => { gardien = new Gardien({ storage, blockConcurrencyWhile: (f) => { pret = f() } }, env) }
  return {
    veille: () => { gardien = undefined },
    GARDIEN: { idFromName: (nom) => nom, get: () => ({ fetch: async (url) => { if (!gardien) naitre(); await pret; return gardien.fetch(new Request(url)) } }) },
  }
}
const demande = (chemin, { origine = SITE, ...init } = {}) =>
  relais.fetch(new Request(`https://relais.example${chemin}`, { ...init, headers: origine ? { origin: origine } : {} }), env)
const avancer = (ms) => vi.setSystemTime(Date.now() + ms)
const octets = async (r) => new Uint8Array(await r.arrayBuffer())

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 })
  bac = new Map(); rangs = 0; journal = []
  stm = vi.fn(async () => new Response(new Uint8Array([10, 2, 8, 1]), { headers: { 'content-type': 'application/octet-stream' } }))
  vi.stubGlobal('fetch', stm)
  for (const voie of ['log', 'warn', 'error', 'info']) vi.spyOn(console, voie).mockImplementation((...a) => { journal.push(a.join(' ')) })
  env = { STM_CLE: `${CLE}\n` }
  Object.assign(env, cloudflare())
})
afterEach(() => {
  expect(journal.join('\n')).not.toContain(CLE)
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks()
})

test('chaque chemin rend la réponse de la STM telle quelle, avec son heure', async () => {
  for (const [chemin, fin, type] of [
    ['/bus', 'gtfs-rt/ic/v2/vehiclePositions', 'application/x-protobuf'],
    ['/trajets', 'gtfs-rt/ic/v2/tripUpdates', 'application/x-protobuf'],
    ['/etat', 'i3/v2/messages/etatservice', 'application/json; charset=utf-8'],
  ]) {
    const r = await demande(`${chemin}?x=https://ailleurs.example`)
    expect(r.status).toBe(200)
    expect(await octets(r)).toEqual(new Uint8Array([10, 2, 8, 1]))
    expect(r.headers.get('content-type')).toBe(type)
    expect(r.headers.get('x-recu')).toBe(String(Date.now()))
    expect(r.headers.get('access-control-allow-origin')).toBe(SITE)
    expect(r.headers.get('access-control-expose-headers')).toBe('x-recu')
    const [adresse, init] = stm.mock.lastCall
    expect(adresse).toBe(`https://api.stm.info/pub/od/${fin}`)
    expect(init.headers).toEqual({ apikey: CLE })
    expect(init.redirect).toBe('manual')
    expect(init.signal).toBeInstanceOf(AbortSignal)
  }
})

test('origines : le site et le poste local seulement, les autres sont refusées sans en-tête CORS', async () => {
  for (const origine of [SITE, 'http://localhost:5173', 'http://127.0.0.1:4173', 'http://[::1]:5173'])
    expect((await demande('/bus', { origine })).headers.get('access-control-allow-origin')).toBe(origine)
  stm.mockClear()
  avancer(60 * MIN)
  for (const origine of [undefined, 'null', `${SITE}.example`, 'https://ailleurs.example', 'http://mlazomackay.github.io', 'http://localhost.example', 'https://localhost:5173@x.example'])
    for (const method of ['GET', 'OPTIONS', 'POST']) {
      const r = await demande('/bus', { origine: origine ?? '', method })
      expect(r.status).toBe(403)
      expect(r.headers.get('access-control-allow-origin')).toBeNull()
    }
  expect(stm).not.toHaveBeenCalled()
})

test('méthodes et chemins : GET et OPTIONS sur trois adresses fixes', async () => {
  const pre = await demande('/bus', { method: 'OPTIONS' })
  expect([pre.status, pre.headers.get('access-control-allow-methods')]).toEqual([204, 'GET, OPTIONS'])
  for (const method of ['POST', 'PUT', 'DELETE', 'HEAD']) expect((await demande('/bus', { method })).status).toBe(405)
  for (const chemin of ['/', '/bus/', '/BUS', '/constructor', '/https://ailleurs.example', '//ailleurs.example/bus'])
    expect((await demande(chemin)).status).toBe(404)
  expect(stm).not.toHaveBeenCalled()
})

test('une seule demande à la STM pour des visiteurs simultanés, puis une par durée', async () => {
  const lot = await Promise.all(Array.from({ length: 50 }, () => demande('/bus')))
  expect(lot.every((r) => r.status === 200)).toBe(true)
  expect(stm).toHaveBeenCalledTimes(1)
  const recu = lot[0].headers.get('x-recu')
  avancer(14_900)
  expect((await demande('/bus')).headers.get('x-recu')).toBe(recu)
  expect(stm).toHaveBeenCalledTimes(1)
  avancer(200)
  expect((await demande('/bus')).headers.get('x-recu')).toBe(String(Date.now()))
  expect(stm).toHaveBeenCalledTimes(2)
})

test('une grosse réponse survit à la mise en veille, sans nouvelle demande', async () => {
  const gros = new Uint8Array(4_300_000).map((_, i) => i % 251)
  stm.mockImplementation(async () => new Response(gros))
  const recu = (await demande('/trajets')).headers.get('x-recu')
  env.veille(); avancer(30_000)
  const r = await demande('/trajets')
  expect(r.headers.get('x-recu')).toBe(recu)
  expect(Buffer.compare(await octets(r), gros)).toBe(0)
  expect(stm).toHaveBeenCalledTimes(1)
})

test('une journée entière de visiteurs, avec mises en veille, reste sous la limite de la STM et du stockage gratuit', async () => {
  for (const panne of [false, true]) {
    stm.mockClear(); bac.clear(); env.veille(); rangs = 0
    if (panne) stm.mockImplementation(async () => new Response('', { status: 500 }))
    for (let t = 0; t < 86_400; t += 5) {
      await Promise.all(['/bus', '/trajets', '/etat'].map((c) => demande(c)))
      if (t % 60 === 0) env.veille()
      avancer(5_000)
    }
    expect(stm.mock.calls.length).toBe(7_920)
    expect(rangs).toBeLessThan(50_000)
  }
}, 60_000)

test.each([
  ['panne', async () => new Response('', { status: 500 }), 'La STM ne répond pas.'],
  ['réseau coupé', async (_, { headers }) => { throw new TypeError(`en-tête ${headers.apikey}`) }, 'La STM ne répond pas.'],
  ['redirection', async () => new Response(null, { status: 302, headers: { location: 'https://ailleurs.example' } }), 'La STM ne répond pas.'],
  ['page HTML à la place des données', async () => new Response('<html>', { headers: { 'content-type': 'text/html' } }), 'La STM ne répond pas.'],
  ['réponse vide', async () => new Response(''), 'La STM ne répond pas.'],
  ['limite 429', async () => new Response('', { status: 429 }), 'La limite de requêtes de la STM est atteinte.'],
  ['clé inconnue de la STM', async () => new Response('Invalid API Key', { status: 400 }), 'La STM refuse la clé du relais.'],
  ['clé refusée', async () => new Response(`clé ${CLE} inconnue`, { status: 403 }), 'La STM refuse la clé du relais.'],
])('%s : dernière bonne copie pendant 2 minutes, avec sa vraie heure, puis 503', async (_, echec, erreur) => {
  const bonne = stm.getMockImplementation()
  const recu = (await demande('/bus')).headers.get('x-recu')
  stm.mockImplementation(echec)
  avancer(20_000)
  const copie = await demande('/bus')
  expect([copie.status, copie.headers.get('x-recu')]).toEqual([200, recu])
  avancer(114_000)
  expect((await demande('/bus')).status).toBe(200)
  avancer(2_000)
  for (const veille of [false, true]) {
    if (veille) env.veille()
    const r = await demande('/bus')
    expect([r.status, r.headers.get('access-control-allow-origin'), await r.json()]).toEqual([503, SITE, { erreur }])
  }
  stm.mockImplementation(bonne)
  avancer(MIN)
  expect((await demande('/bus')).headers.get('x-recu')).toBe(String(Date.now()))
})

test('après un 429, aucune demande pendant une minute', async () => {
  stm.mockImplementation(async () => new Response('', { status: 429 }))
  for (let t = 0; t < 60; t += 5) { await demande('/bus'); avancer(5_000) }
  expect(stm).toHaveBeenCalledTimes(1)
  await demande('/bus')
  expect(stm).toHaveBeenCalledTimes(2)
})

test('clé absente ou illisible : 503 clair, et jamais la clé', async () => {
  // Un caractère interdit dans un en-tête : le message d'erreur du navigateur citerait la clé
  stm.mockImplementation(async (url, init) => { new Headers(init.headers); return new Response('x') })
  env.STM_CLE = `${CLE}\u2019`
  const r = await demande('/bus')
  expect([r.status, await r.json()]).toEqual([503, { erreur: 'La STM ne répond pas.' }])
  for (const vide of [undefined, '', '  ']) {
    env.STM_CLE = vide; env.veille(); stm.mockClear()
    expect(await (await demande('/bus')).json()).toEqual({ erreur: 'La clé de la STM manque au relais.' })
    expect((await (await demande('/bus', { origine: '' })).json()).erreur).toContain('clé STM_CLE absente')
    expect(stm).not.toHaveBeenCalled()
  }
  env.STM_CLE = CLE
  const vu = await (await demande('/bus', { origine: '' })).text()
  expect(vu).toContain('clé enregistrée')
  expect(vu).not.toContain(CLE)
})

test('objet durable en panne ou absent : 503 lisible par le site', async () => {
  for (const GARDIEN of [undefined, { idFromName: () => 1, get: () => ({ fetch: async () => { throw new Error(CLE) } }) }]) {
    env.GARDIEN = GARDIEN
    const r = await demande('/bus')
    expect([r.status, r.headers.get('access-control-allow-origin'), await r.json()]).toEqual([503, SITE, { erreur: 'Le relais est indisponible.' }])
  }
})
