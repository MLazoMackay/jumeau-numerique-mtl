// SIMULATEUR, pour le développement seulement. Il imite le relais (relais/) sans clé ni réseau. Le site publié ne l'utilise jamais, et
// l'app écrit « simulation » partout où elle écrirait « en direct », parce que chaque réponse porte l'en-tête x-simulateur.
//
//   node scripts/relais-essai.mjs [--port 8787] [--dossier échantillons]
//   VITE_RELAIS=http://127.0.0.1:8787 npm run dev
//
// Sans --dossier : bus fictifs tirés de l'horaire compilé (public/data/transit), avec des retards, du bruit et des cas difficiles.
// Avec --dossier : fichiers réels servis tels quels, dans l'ordre de leur nom, un toutes les 15 s. Ils sont reconnus à leur nom
// (vehicle ou bus, trip ou trajet, etat) ; l'heure de l'app doit alors être celle de la capture (horloge du navigateur à régler).
// Avec --dossier et --bilan : ne sert rien, dit ce que contiennent ces fichiers (champs présents, âge, rattachement) et s'arrête.
// Pannes à la demande : GET /essai?panne=1 (503), ?fige=1 (positions figées), ?incident=1 (métro), ?tout=0 (retour à la normale).
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { message, tripUpdate, vehicle } from './gtfs-rt.mjs'

const TOUS = { metro: false, bus: true, rem: false, train: false }
/** retards (s) répartis entre les départs */
const RETARDS = [-60, 0, 0, 45, 90, 90, 150, 240, 360, 600]
const tirage = (n, sel) => {
  let h = Math.imul(n ^ (sel * 0x9e3779b1), 0x85ebca6b)
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}
const hms = (s) => [s / 3600, (s / 60) % 60, s % 60].map((x) => String(Math.floor(x)).padStart(2, '0')).join(':')

/**
 * Flotte fictive : chaque bus suit son départ avec un retard fixe et donne sa position toutes les 10 à 30 s.
 * `tt` : Timetable ; `origine` : serviceOrigin ; `lonlat` : localToLonLat.
 */
export function simulation(tt, origine, lonlat) {
  const o = { x: 0, y: 0, z: 0, heading: 0, pitch: 0, level: 0 }
  const bus = new Map()
  let fait = 0
  let numero = 0
  const jourDe = (run) => {
    const j = Math.round(run.start / 86_400_000)
    const d = [j - 2, j - 1, j, j + 1].findLast((x) => origine(x) <= run.start)
    return { start: hms((run.start - origine(d)) / 1000), date: new Date(d * 86_400_000).toISOString().slice(0, 10).replaceAll('-', '') }
  }
  /** Avance d'une seconde en seconde jusqu'à t (ms). `vrai` garde la position exacte de chaque bus, pour mesurer l'erreur. */
  const avancer = (t) => {
    const fin = Math.floor(t / 1000)
    for (let s = Math.max(fait + 1, fin - 30); s <= fin; s++) {
      for (const [k, retard] of RETARDS.entries()) {
        const f = tt.at((s - retard) * 1000, TOUS, false)
        for (let i = 0; i < f.count; i++) {
          const trip = f.trip[i]
          if (f.fade[i] < 1 || Math.floor(tirage(trip, 1) * RETARDS.length) !== k) continue
          let b = bus.get(trip)
          if (!b) {
            const run = tt.run(trip, s * 1000)
            const cas = tirage(trip, 2)
            bus.set(trip, (b = {
              trip, run, retard, cas: cas < 0.02 ? 'detour' : cas < 0.05 ? 'sansheure' : cas < 0.06 ? 'inconnue' : cas < 0.07 ? 'muet' : cas < 0.08 ? 'annule' : 'normal',
              pas: 10 + Math.floor(tirage(trip, 3) * 21), id: String(20_000 + numero++), pos: null, vu: s,
              titre: { id: String(300_000_000 + (trip & 0x7ffff)), line: tt.lines[f.line[i]].short, ...jourDe(run) },
            }))
          }
          b.vu = s
          b.vrai = { path: f.path[i], s: f.s[i], v: f.speed[i] }
          if (b.pos && ((s + trip) % b.pas || b.cas === 'muet')) continue
          tt.locate(f.path[i], f.s[i], o)
          // Bruit du GPS : quelques mètres ; un détour passe une rue plus loin
          const d = b.cas === 'detour' ? 220 : 0
          const x = o.x + Math.cos(o.heading) * d + (tirage(trip ^ s, 4) - 0.5) * 18
          const y = o.y - Math.sin(o.heading) * d + (tirage(trip ^ s, 5) - 0.5) * 18
          const [lon, lat] = lonlat(x, y)
          let q = 0
          while (q < b.run.s.length - 1 && b.run.s[q] < f.s[i] - 5) q++
          b.pos = { lat, lon, bearing: ((o.heading * 180) / Math.PI + 360) % 360, speed: f.speed[i], time: s, stop: q + 1, status: f.speed[i] < 0.3 ? 1 : 2, occupancy: Math.floor(tirage(trip, 6) * 6) }
        }
      }
      fait = s
    }
    for (const [k, b] of bus) if (fait - b.vu > 5) bus.delete(k)
  }
  const annule = (b) => b.cas === 'annule'
  const titre = (b) => (b.cas === 'sansheure' ? { id: b.titre.id, line: b.titre.line } : b.cas === 'inconnue' ? { ...b.titre, line: '999' } : b.titre)
  return {
    bus, avancer,
    positions: (t) => message(Math.floor(t / 1000), [...bus.values()].filter((b) => b.pos && !annule(b)).map((b) => vehicle({ id: b.id, trip: titre(b), ...b.pos }))),
    trajets: (t) => message(Math.floor(t / 1000), [...bus.values()].map((b) => tripUpdate({
      trip: { ...titre(b), relation: annule(b) ? 3 : 0 },
      stops: annule(b) ? [] : [...b.run.dep].map((d, i) => ({ stop: i + 1, time: Math.round(b.run.start / 1000) + d + b.retard })),
    }))),
  }
}

/** Réponse de l'état du service, avec ou sans incident fictif. Forme supposée : voir src/engine/transit/live/status.ts. */
export const etat = (t, incident) => ({
  header: { timestamp: Math.floor(t / 1000) },
  alerts: ['1', '2', '4', '5'].map((l) => ({
    active_periods: { start: Math.floor(t / 1000) - 600, end: null },
    informed_entities: [{ route_short_name: l }],
    header_texts: [{ language: 'fr', text: 'État du service' }, { language: 'en', text: 'Service status' }],
    description_texts: incident && l === '2'
      ? [{ language: 'fr', text: 'SIMULATION : service ralenti sur la ligne orange entre Berri-UQAM et Henri-Bourassa.' }, { language: 'en', text: 'SIMULATION: slower service.' }]
      : [{ language: 'fr', text: 'Service normal du métro' }, { language: 'en', text: 'Normal métro service' }],
  })).concat(incident ? [{
    informed_entities: [{ route_short_name: '24' }, { direction_id: 'O' }],
    description_texts: [{ language: 'fr', text: 'SIMULATION : arrêt Sherbrooke / Peel déplacé de 50 m vers l\'ouest.' }],
  }] : []),
})

/** Modules de l'app, lus tels quels. */
const modules = async (...f) => {
  const { createServer: vite } = await import('vite')
  const v = await vite({ server: { middlewareMode: true, hmr: false, ws: false, watch: null }, appType: 'custom', logLevel: 'error' })
  return Promise.all(f.map((x) => v.ssrLoadModule(x)))
}

/** Horaire compilé des bus de la STM, et de quoi en tirer une simulation. */
async function horaire() {
  const [{ Timetable, serviceOrigin }, { decode }, { localToLonLat }] = await modules('/src/engine/transit/Timetable.ts', '/src/engine/tiles/codec.ts', '/src/engine/geo.ts')
  const base = new URL('../public/data/transit/', import.meta.url)
  const tt = new Timetable(JSON.parse(readFileSync(new URL('index.json', base), 'utf8')), async (f) => {
    const b = gunzipSync(readFileSync(new URL(f, base)))
    return decode(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))
  })
  await tt.load('stm')
  return { tt, sim: () => simulation(tt, serviceOrigin, localToLonLat) }
}

/** Ce que disent de vrais échantillons : à lire avant de se fier au direct. */
async function bilan(reels) {
  const { tt } = await horaire()
  const [{ readVehicles, readTripUpdates }, { match }, { readStatus }, { lonLatToLocal }] = await modules(
    '/src/engine/transit/live/proto.ts', '/src/engine/transit/live/match.ts', '/src/engine/transit/live/status.ts', '/src/engine/geo.ts')
  const part = (l, f) => `${Math.round((100 * l.filter(f).length) / (l.length || 1))} %`
  const mediane = (l) => [...l].sort((a, b) => a - b)[l.length >> 1]
  for (const f of reels['/bus']) {
    const { time, list, cut } = readVehicles(readFileSync(f))
    const m = list.filter((v) => v.trip.line).map((v) => match(tt, v, ...lonLatToLocal(v.lon, v.lat), v.speed === 0 ? NaN : v.bearing, null, 0))
    console.log(f, {
      heure: new Date(time * 1000).toISOString(), vehicules: list.length, coupe: cut, 'âge médian (s)': mediane(list.map((v) => time - v.time)), 'âge maximal (s)': Math.max(...list.map((v) => time - v.time)),
      ligne: part(list, (v) => v.trip.line), depart: part(list, (v) => v.trip.start >= 0), jour: part(list, (v) => v.trip.day >= 0), cap: part(list, (v) => v.bearing > 0), vitesse: part(list, (v) => v.speed >= 0),
      'vitesse maximale': Math.max(...list.map((v) => v.speed || 0)), affluence: part(list, (v) => v.occupancy >= 0), affluences: [...new Set(list.map((v) => v.occupancy))].sort(), relations: [...new Set(list.map((v) => v.trip.relation))],
      'sur son départ': part(m, (x) => x.kind === 'trip'), 'sur sa ligne': part(m, (x) => x.kind === 'line'), 'au sol': part(m, (x) => x.kind === 'ground'), 'écart médian au tracé (m)': mediane(m.filter((x) => x.run).map((x) => Math.round(x.off))),
      'lignes inconnues': [...new Set(m.map((x) => tt.lines[x.line]).filter((l) => !l.long).map((l) => l.short))],
    })
  }
  for (const f of reels['/trajets']) {
    const u = readTripUpdates(readFileSync(f))
    // Un rang d'arrêt qui ne désigne pas le même arrêt que l'horaire compilé donnerait des écarts absurdes
    const ecarts = u.trips.flatMap((t, i) => {
      const ids = t.start >= 0 && t.day >= 0 ? tt.departures(tt.stmLine(t.line), t.day, t.start, 0) : []
      const run = ids.length === 1 ? tt.run(ids[0], u.time * 1000) : null
      return run ? [...u.stop.subarray(u.from[i], u.from[i + 1])].flatMap((q, k) => (u.at[u.from[i] + k] && q <= run.arr.length ? [u.at[u.from[i] + k] - run.start / 1000 - run.arr[q - 1]] : [])) : []
    })
    console.log(f, { trajets: u.trips.length, annules: u.trips.filter((t) => t.relation === 3).length, arrets: u.stop.length, 'avec heure': part([...u.at], (x) => x > 0), 'retard médian (s)': mediane(ecarts), 'écart de plus d\'une heure': part(ecarts, (x) => Math.abs(x) > 3600) })
  }
  for (const f of reels['/etat']) {
    const json = JSON.parse(readFileSync(f, 'utf8'))
    console.log(f, 'brut :', JSON.stringify(json).slice(0, 700), '\nlu :', JSON.stringify(readStatus(json, Date.now() / 1000)).slice(0, 700))
  }
  process.exit(0)
}

async function servir() {
  const a = process.argv
  const opt = (n, d) => (a.includes(`--${n}`) ? a[a.indexOf(`--${n}`) + 1] : d)
  const port = Number(opt('port', 8787))
  const dossier = opt('dossier')
  const fichiers = (re) => readdirSync(dossier).filter((f) => re.test(f) && statSync(join(dossier, f)).isFile()).sort().map((f) => join(dossier, f))
  const reels = dossier && { '/bus': fichiers(/vehicle|bus|position/i), '/trajets': fichiers(/trip|trajet/i), '/etat': fichiers(/etat|status|service/i) }
  if (reels && a.includes('--bilan')) return bilan(reels)
  const sim = dossier ? null : (await horaire()).sim()
  const proto = dossier && (await modules('/src/engine/transit/live/proto.ts'))[0]
  const essai = { panne: false, fige: false, incident: false }
  const depart = Date.now()
  const copies = {}
  const duree = { '/bus': 15_000, '/trajets': 60_000, '/etat': 120_000 }
  /** Heure (ms) et contenu d'une réponse. Un échantillon garde l'heure inscrite dans le dernier fichier de positions. */
  const faire = (chemin, t) => {
    if (reels) {
      const tour = (l) => l[Math.floor((t - depart) / 15_000) % l.length]
      const pos = tour(reels['/bus'])
      return { recu: (pos && proto.readVehicles(readFileSync(pos)).time * 1000) || t, corps: reels[chemin].length ? readFileSync(tour(reels[chemin])) : null }
    }
    if (chemin === '/etat') return { recu: t, corps: JSON.stringify(etat(t, essai.incident)) }
    sim.avancer(t)
    return { recu: t, corps: chemin === '/bus' ? sim.positions(t) : sim.trajets(t) }
  }
  createServer((q, r) => {
    const url = new URL(q.url, 'http://x')
    const h = { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'x-recu, x-simulateur', 'cache-control': 'no-store', 'x-simulateur': '1' }
    const json = (code, o) => r.writeHead(code, { ...h, 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(o))
    if (url.pathname === '/essai') {
      for (const k of Object.keys(essai)) if (url.searchParams.has(k) || url.searchParams.has('tout')) essai[k] = url.searchParams.get(k) === '1'
      for (const k of Object.keys(copies)) if (!essai.fige) delete copies[k]
      return json(200, essai)
    }
    if (!(url.pathname in duree)) return json(404, { erreur: 'Adresse inconnue.' })
    if (essai.panne) return json(503, { erreur: 'La STM ne répond pas.' })
    const t = Date.now()
    let c = copies[url.pathname]
    if (!c || (t - c.fait >= duree[url.pathname] && !essai.fige)) c = copies[url.pathname] = { fait: t, ...faire(url.pathname, t) }
    if (!c.corps) return json(503, { erreur: 'Aucun échantillon de ce type.' })
    r.writeHead(200, { ...h, 'content-type': url.pathname === '/etat' ? 'application/json; charset=utf-8' : 'application/x-protobuf', 'x-recu': String(c.recu) }).end(c.corps)
  }).listen(port, '127.0.0.1', () => console.log(`SIMULATEUR du relais : http://127.0.0.1:${port} (${dossier ? `échantillons de ${dossier}` : 'bus fictifs'}). Jamais en production.`))
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await servir()
