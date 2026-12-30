import { useApp, type ViewState } from '../state/store'
import type { Engine } from './Engine'
import { lonLatToLocal, localToLonLat } from './geo'
import type { LightPreset } from './lighting/palette'
import { PRESET_SUN } from './lighting/Lighting'

/**
 * Lien partageable : #lat,lon,distance,cap,inclinaison&lumiere=soir&soleil=azimut,hauteur&t=2027-01-04T08:00&vitesse=0&transport=metro,bus&q=basse
 */
export function applyHash(e: Engine, hash: string) {
  const [pos, ...rest] = hash.replace(/^#/, '').split('&')
  const [lat, lon, distance, heading, pitch] = pos.split(',').map(Number)
  if (Number.isFinite(lat) && Number.isFinite(lon)) {
    const [x, y] = lonLatToLocal(lon, lat)
    e.rig.set({ x, y, ...(distance ? { distance } : {}), ...(Number.isFinite(heading) ? { heading } : {}), ...(Number.isFinite(pitch) ? { pitch } : {}) })
  }
  const p = new URLSearchParams(rest.join('&'))
  const s = useApp.getState()
  const v: Partial<ViewState> = {}
  const l = p.get('lumiere')
  if (l === 'reel') v.lightMode = 'reel'
  else if (l && l in PRESET_SUN) {
    const sun = PRESET_SUN[l as LightPreset]
    Object.assign(v, { lightMode: 'ambiance', lightPreset: l, sunAzimuth: sun.azimuth, sunAltitude: sun.altitude })
  }
  const soleil = p.get('soleil')?.split(',').map(Number)
  if (soleil?.length === 2 && soleil.every(Number.isFinite)) Object.assign(v, { sunAzimuth: soleil[0], sunAltitude: soleil[1] })
  const q = p.get('q')
  if (q === 'basse' || q === 'moyenne' || q === 'elevee') v.quality = q
  s.setView(v)
  const m = p.get('transport')
  if (m !== null) s.setTransit({ modes: { metro: m.includes('metro'), bus: m.includes('bus'), rem: m.includes('rem'), train: m.includes('train') } })
  const speed = p.get('vitesse')
  if (speed !== null) s.setClock({ speed: Number(speed), playing: Number(speed) > 0 })
  const t = p.get('t')
  if (t) s.setTime(montrealTime(t))
}

/** 'AAAA-MM-JJTHH:MM' à l'heure de Montréal vers ms epoch. */
export function montrealTime(s: string) {
  const utc = Date.parse(`${s}Z`)
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
  const offset = (ms: number) => {
    const o = Object.fromEntries(parts.formatToParts(ms).map((x) => [x.type, x.value]))
    return Date.parse(`${o.year}-${o.month}-${o.day}T${o.hour}:${o.minute}:${o.second}Z`) - ms
  }
  const guess = utc - offset(utc)
  return utc - offset(guess)
}

export function currentHash(e: Engine) {
  const n = e.rig.now
  const [lon, lat] = localToLonLat(n.x, n.y)
  return `#${lat.toFixed(5)},${lon.toFixed(5)},${Math.round(n.distance)},${Math.round(((n.heading % 360) + 360) % 360)},${Math.round(n.pitch)}`
}
